import type { NoteDoc, NoteSummary, NotesChangedEvent, RestoredNote, SaveResult, SearchHit, TrashEntry } from './api';
import { FileExistsError, type FsPort, type LinkKind } from './fs-port';
import { VersionStore, type VersionInfo } from './history';
import {
  PINNED_LINE_RE,
  fileNameFor,
  isNoteId,
  newId,
  parseNote,
  previewFromBody,
  serializeNote,
  titleFromBody,
  untitled,
  type NoteMeta,
} from './note';
import { ancestorsOf } from './folder-tree';
import {
  folderForHash,
  parseTrashName,
  parseTrashSidecar,
  parseTrashSidecarName,
  trashNameFor,
  trashSidecarName,
} from './trash-name';
import { baseName, folderOf, isNotePath, isNoteFolder, joinPath } from './workspace-path';

interface Entry {
  fileName: string;
  meta: NoteMeta;
  extraFrontMatter: string[];
  body: string;
  title: string;
  preview: string;
  modified: number;
  /** The ID exists only in memory and is written to the file on the next save. */
  idPending: boolean;
  /** File content as last read or written by us; used to detect outside changes. */
  text: string;
}

/** Thrown when the kind of a note (plain, link, linked folder) differs from the one the user confirmed. */
export class LinkNotConfirmedError extends Error {
  constructor(
    fileName: string,
    readonly kind: LinkKind,
  ) {
    super(`Not confirmed: ${fileName} (${kind})`);
  }
}

export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_LABEL_LENGTH = 40;

function isExists(err: unknown): boolean {
  return err instanceof FileExistsError || (err as { code?: string }).code === 'EEXIST';
}

/** Trims labels, removes characters that break the front matter list, drops duplicates. */
export function normalizeLabels(labels: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of labels) {
    const label = raw
      .replace(/[,[\]"'#]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_LABEL_LENGTH)
      .trim();
    const key = label.toLocaleLowerCase();
    if (!label || seen.has(key)) continue;
    seen.add(key);
    result.push(label);
  }
  return result;
}

/** Lower case without diacritics, same length as the input (for snippet positions). */
function fold(text: string): string {
  let out = '';
  for (const ch of text) {
    const base = ch.normalize('NFKD')[0] ?? ch;
    out += base.toLowerCase().length === ch.length ? base.toLowerCase() : ch;
  }
  return out;
}

function makeSnippet(body: string, term: string): string {
  const plain = body.replace(/[#>*_`~[\]()!|-]+/g, ' ').replace(/\s+/g, ' ').trim();
  const at = fold(plain).indexOf(term);
  if (at === -1) return previewFromBody(body);
  const start = Math.max(0, at - 40);
  const end = Math.min(plain.length, at + term.length + 80);
  return `${start > 0 ? '…' : ''}${plain.slice(start, end).trim()}${end < plain.length ? '…' : ''}`;
}

/**
 * Manages the notes of a workspace through any `FsPort`.
 *
 * A note's identity is its ID in the front matter. The file name follows the
 * title and is only updated in `finalize()`, so the file is not renamed on
 * every keystroke.
 */
export class NoteStore {
  private entries = new Map<string, Entry>();
  private queue: Promise<unknown> = Promise.resolve();
  readonly versions: VersionStore;

  constructor(private readonly fs: FsPort) {
    this.versions = new VersionStore(fs);
  }

  /** Runs operations one after another so saving and renaming never overlap. */
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  // -------------------------------------------------------------------------
  // Loading
  // -------------------------------------------------------------------------

  private async load(fileName: string, text: string, preferredId?: string): Promise<{ id: string; entry: Entry }> {
    const parsed = parseNote(text);
    let id = parsed.meta.id;
    let idPending = false;
    // Missing ID or a copy of another note: assign a new ID.
    if (!id || (this.entries.has(id) && id !== preferredId)) {
      id = preferredId && !this.entries.has(preferredId) ? preferredId : newId();
      idPending = true;
    }
    const modified = await this.fs.mtime(fileName);
    return {
      id,
      entry: {
        fileName,
        meta: {
          id,
          labels: parsed.meta.labels ?? [],
          created: parsed.meta.created ?? new Date(modified).toISOString(),
          pinned: parsed.meta.pinned === true,
        },
        extraFrontMatter: parsed.extraFrontMatter,
        body: parsed.body,
        title: titleFromBody(parsed.body),
        preview: previewFromBody(parsed.body),
        modified,
        idPending,
        text,
      },
    };
  }

  scan(): Promise<NoteSummary[]> {
    return this.serial(async () => {
      this.entries.clear();
      await this.recoverInterruptedRenames();
      const names = (await this.fs.list()).filter(isNotePath).sort();
      for (const fileName of names) {
        const { id, entry } = await this.load(fileName, await this.fs.read(fileName));
        this.entries.set(id, entry);
      }
      return this.summaries();
    });
  }

  /**
   * Re-reads the workspace after outside changes. Files we wrote ourselves
   * (same content as last written) are not reported.
   */
  refresh(): Promise<NotesChangedEvent> {
    return this.serial(async () => {
      const event: NotesChangedEvent = { changed: [], removed: [], added: [] };
      const byFile = new Map<string, string>();
      for (const [id, e] of this.entries) byFile.set(e.fileName, id);
      const seen = new Set<string>();
      const listed = (await this.fs.list()).filter(isNotePath);
      const present = new Set(listed);

      for (const fileName of listed) {
        const text = await this.fs.read(fileName);
        const knownId = byFile.get(fileName);
        if (knownId) {
          seen.add(knownId);
          const previous = this.entries.get(knownId)!;
          if (previous.text === text) continue;
          // Keep what we had, so an outside change can be undone.
          await this.versions.snapshot(knownId, previous.body);
          this.entries.delete(knownId);
          const { id, entry } = await this.load(fileName, text, knownId);
          this.entries.set(id, entry);
          seen.add(id);
          if (id === knownId) {
            event.changed.push(id);
          } else {
            event.removed.push(knownId);
            event.added.push(id);
          }
        } else {
          // A known note whose old file is gone: it was moved or renamed outside the app, so it
          // stays the same note (same ID) instead of being reported as removed plus added.
          const movedId = parseNote(text).meta.id;
          const previous = movedId ? this.entries.get(movedId) : undefined;
          if (movedId && previous && !present.has(previous.fileName) && !seen.has(movedId)) {
            const unchanged = previous.text === text;
            if (!unchanged) await this.versions.snapshot(movedId, previous.body);
            this.entries.delete(movedId);
            const { id, entry } = await this.load(fileName, text, movedId);
            this.entries.set(id, entry);
            seen.add(id);
            // Only the place changed: the open note needs a new file name, not a reload.
            if (unchanged) (event.moved ??= []).push({ id, from: previous.fileName, fileName });
            else event.changed.push(id);
            continue;
          }
          const { id, entry } = await this.load(fileName, text);
          this.entries.set(id, entry);
          seen.add(id);
          event.added.push(id);
        }
      }

      for (const id of [...this.entries.keys()]) {
        if (!seen.has(id)) {
          this.entries.delete(id);
          event.removed.push(id);
        }
      }
      return event;
    });
  }

  // -------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------

  summaries(): NoteSummary[] {
    return [...this.entries.entries()]
      .map(([id, e]) => this.summary(id, e))
      .sort((a, b) => b.modified - a.modified);
  }

  private summary(id: string, e: Entry): NoteSummary {
    return {
      id,
      fileName: e.fileName,
      title: e.title,
      preview: e.preview,
      labels: e.meta.labels,
      modified: e.modified,
      created: e.meta.created,
      pinned: e.meta.pinned === true,
    };
  }

  private entry(id: string): Entry {
    const e = this.entries.get(id);
    if (!e) throw new Error(`Unknown note: ${id}`);
    return e;
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  read(id: string): NoteDoc {
    const e = this.entry(id);
    return { ...this.summary(id, e), body: e.body };
  }

  /** The complete file content (front matter and body), e.g. for exports. */
  fileText(id: string): string {
    const e = this.entry(id);
    return serializeNote(e.meta, e.body, e.extraFrontMatter);
  }

  search(query: string): SearchHit[] {
    const terms = fold(query).split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];
    const hits: Array<SearchHit & { score: number; modified: number }> = [];
    for (const [id, e] of this.entries) {
      const title = fold(e.title);
      const haystack = `${title}\n${fold(e.body)}`;
      if (!terms.every((t) => haystack.includes(t))) continue;
      const score = terms.filter((t) => title.includes(t)).length;
      hits.push({ id, snippet: makeSnippet(e.body, terms[0]), score, modified: e.modified });
    }
    return hits
      .sort((a, b) => b.score - a.score || b.modified - a.modified)
      .map(({ id, snippet }) => ({ id, snippet }));
  }

  // -------------------------------------------------------------------------
  // Writing
  // -------------------------------------------------------------------------

  /** Finds a free file name: `name.md`, `name-2.md`, `name-3.md`, … */
  private async uniqueName(desired: string): Promise<string> {
    let target = desired;
    for (let n = 2; await this.fs.exists(target); n++) target = desired.replace(/\.md$/i, `-${n}.md`);
    return target;
  }

  private async write(id: string, e: Entry): Promise<void> {
    const text = serializeNote(e.meta, e.body, e.extraFrontMatter);
    await this.fs.writeAtomic(e.fileName, text);
    e.text = text;
    e.idPending = false;
    e.modified = await this.fs.mtime(e.fileName);
    this.entries.set(id, e);
  }

  /** Creates a file that must not exist yet, retrying with a counter on collisions. */
  private async createFile(desired: string, text: string): Promise<string> {
    let target = desired;
    for (let n = 2; n < 1000; n++) {
      try {
        await this.fs.create(target, text);
        return target;
      } catch (err) {
        if (!isExists(err)) throw err;
        target = desired.replace(/\.md$/i, `-${n}.md`);
      }
    }
    throw new Error('Could not find a free file name.');
  }

  /**
   * Creates an empty note. `folder` is workspace-relative (`''` = root). A
   * malformed folder is refused; a well-formed folder that does not exist
   * (e.g. deleted outside the app) puts the note into the root instead, so
   * the caller can tell from `fileName`. Folders are never created here.
   */
  create(now: Date = new Date(), folder = ''): Promise<NoteDoc> {
    return this.serial(async () => {
      if (!isNoteFolder(folder)) throw new Error('Invalid folder.');
      if (folder && !(await this.fs.folderExists(folder))) folder = '';
      const id = newId(now.getTime());
      const meta: NoteMeta = { id, labels: [], created: now.toISOString() };
      const text = serializeNote(meta, '');
      const fileName = await this.createFile(joinPath(folder, fileNameFor(untitled(), id)), text);
      this.entries.set(id, {
        fileName,
        meta,
        extraFrontMatter: [],
        body: '',
        title: untitled(),
        preview: '',
        modified: await this.fs.mtime(fileName),
        idPending: false,
        text,
      });
      return this.read(id);
    });
  }

  /**
   * Copies a note into a new one with its own ID and file. Body, labels and
   * foreign front matter are kept; the copy is not pinned and gets a new
   * creation date. The original and its versions stay untouched.
   */
  duplicate(id: string, now: Date = new Date()): Promise<NoteDoc> {
    return this.serial(async () => {
      const source = this.entry(id);
      const newNoteId = newId(now.getTime());
      const meta: NoteMeta = { id: newNoteId, labels: [...source.meta.labels], created: now.toISOString() };
      const extra = source.extraFrontMatter.filter((line) => !PINNED_LINE_RE.test(line));
      const text = serializeNote(meta, source.body, extra);
      const fileName = await this.createFile(fileNameFor(source.title, newNoteId), text);
      this.entries.set(newNoteId, {
        fileName,
        meta,
        extraFrontMatter: extra,
        body: source.body,
        title: source.title,
        preview: source.preview,
        modified: await this.fs.mtime(fileName),
        idPending: false,
        text,
      });
      return this.read(newNoteId);
    });
  }

  save(id: string, body: string): Promise<SaveResult> {
    return this.serial(async () => {
      const e = this.entry(id);
      e.body = body;
      e.title = titleFromBody(body);
      e.preview = previewFromBody(body);
      await this.write(id, e);
      return this.result(id, e);
    });
  }

  finalize(id: string): Promise<SaveResult> {
    return this.serial(async () => {
      const e = this.entry(id);
      if (e.idPending) await this.write(id, e);
      // The note stays in its folder; only the file name follows the title.
      const desired = joinPath(folderOf(e.fileName), fileNameFor(e.title, id));
      if (desired !== e.fileName) {
        e.fileName = await this.renameTo(e.fileName, desired);
        e.modified = await this.fs.mtime(e.fileName);
      }
      // finalize() runs after an editing pause or when leaving the note,
      // which is the right moment for a version.
      await this.versions.snapshot(id, e.body);
      return this.result(id, e);
    });
  }

  /**
   * Moves a note into another existing folder (`''` = root). The file name stays,
   * so only the folder changes; ID, labels, pin, body and versions are untouched.
   * Like the title rename it never overwrites: a taken name gets a counter.
   * A note in a linked folder is refused, because moving it would move the
   * real file out of that folder. A link moves as a link (see `NodeFs`).
   * Moving to the folder the note is in already changes nothing.
   */
  move(id: string, folder: string): Promise<NoteSummary> {
    return this.serial(async () => {
      if (typeof folder !== 'string' || !isNoteFolder(folder)) throw new Error('Invalid folder.');
      const e = this.entry(id);
      if (folder === folderOf(e.fileName)) return this.summary(id, e);
      if (folder && !(await this.fs.folderExists(folder))) throw new Error('Folder does not exist.');
      // The real file would leave the workspace: no linked folder as target.
      if (await this.fs.folderIsLinked(folder)) throw new Error('A linked folder cannot be a target.');
      // Checked on the folders first: a link inside a linked folder reports `link`, but its relative target
      // would be worked out from the wrong base.
      if ((await this.fs.folderIsLinked(folderOf(e.fileName))) || (await this.fs.linkKind(e.fileName)) === 'linkedFolder') {
        throw new Error('A note in a linked folder cannot be moved.');
      }
      if (e.idPending) await this.write(id, e);
      const target = await this.uniqueName(joinPath(folder, baseName(e.fileName)));
      await this.fs.rename(e.fileName, target);
      e.fileName = target;
      e.modified = await this.fs.mtime(target);
      return this.summary(id, e);
    });
  }

  /**
   * The folders a note can be moved into: those that hold notes (and the ones above them), without
   * folders that are links to somewhere else. Sorted by path; the root (`''`) is not listed.
   */
  moveTargets(): Promise<string[]> {
    return this.serial(async () => {
      const folders = new Set<string>();
      for (const e of this.entries.values()) {
        const folder = folderOf(e.fileName);
        if (folder) for (const f of [...ancestorsOf(folder), folder]) if (f) folders.add(f);
      }
      const targets: string[] = [];
      for (const folder of [...folders].sort()) if (!(await this.fs.folderIsLinked(folder))) targets.push(folder);
      return targets;
    });
  }

  listVersions(id: string): Promise<VersionInfo[]> {
    this.entry(id);
    return this.versions.list(id);
  }

  readVersion(id: string, name: string): Promise<string> {
    this.entry(id);
    return this.versions.read(id, name);
  }

  /**
   * Makes an old version the current content. The current content is kept as
   * a version first, so restoring never loses anything.
   */
  restoreVersion(id: string, name: string, now: Date = new Date()): Promise<NoteDoc> {
    return this.serial(async () => {
      this.entry(id);
      return this.replaceBody(id, await this.versions.read(id, name), now);
    });
  }

  /**
   * Makes a text current that combines the current content with blocks taken
   * from older versions. Like `restoreVersion()`, the current content is kept
   * as a version first.
   */
  restoreBlocks(id: string, body: string, now: Date = new Date()): Promise<NoteDoc> {
    return this.serial(() => this.replaceBody(id, body, now));
  }

  /** Replaces the body, with a version of the content before and after. */
  private async replaceBody(id: string, body: string, now: Date): Promise<NoteDoc> {
    const e = this.entry(id);
    await this.versions.snapshot(id, e.body, now);
    e.body = body;
    e.title = titleFromBody(body);
    e.preview = previewFromBody(body);
    await this.write(id, e);
    await this.versions.snapshot(id, body, new Date(now.getTime() + 1));
    return this.read(id);
  }

  setLabels(id: string, labels: string[]): Promise<NoteSummary> {
    return this.serial(async () => {
      const e = this.entry(id);
      e.meta = { ...e.meta, labels: normalizeLabels(labels) };
      await this.write(id, e);
      return this.summary(id, e);
    });
  }

  /**
   * Pins or unpins a note. Only the front matter changes, the body and its
   * versions stay as they are. Like a label change this is a real write, so
   * the file's modification time moves on (sync tools must see the change).
   * Pinning replaces a hand-written `pinned:` line the parser could not read.
   */
  setPinned(id: string, pinned: boolean): Promise<NoteSummary> {
    return this.serial(async () => {
      const e = this.entry(id);
      if ((e.meta.pinned === true) === pinned) return this.summary(id, e);
      e.meta = { ...e.meta, pinned };
      if (pinned) e.extraFrontMatter = e.extraFrontMatter.filter((line) => !PINNED_LINE_RE.test(line));
      await this.write(id, e);
      return this.summary(id, e);
    });
  }

  /**
   * Renames a label in every note. If a note already has the new label, the
   * two are merged. Returns the changed notes.
   */
  renameLabel(from: string, to: string): Promise<NoteSummary[]> {
    return this.serial(async () => {
      const [target] = normalizeLabels([to]);
      if (!target) throw new Error('Invalid label.');
      const key = from.toLocaleLowerCase();
      const changed: NoteSummary[] = [];
      for (const [id, e] of this.entries) {
        if (!e.meta.labels.some((l) => l.toLocaleLowerCase() === key)) continue;
        const labels = normalizeLabels(e.meta.labels.map((l) => (l.toLocaleLowerCase() === key ? target : l)));
        e.meta = { ...e.meta, labels };
        await this.write(id, e);
        changed.push(this.summary(id, e));
      }
      return changed;
    });
  }

  /** All labels with the number of notes using them, sorted by name. */
  labels(): Array<{ label: string; count: number }> {
    const counts = new Map<string, { label: string; count: number }>();
    for (const e of this.entries.values()) {
      for (const label of e.meta.labels) {
        const key = label.toLocaleLowerCase();
        const item = counts.get(key) ?? { label, count: 0 };
        item.count++;
        counts.set(key, item);
      }
    }
    return [...counts.values()].sort((a, b) => a.label.localeCompare(b.label));
  }

  /**
   * Imports a Markdown file as a new note. Returns `null` if a note with the
   * same content already exists. Foreign front matter is kept, the original
   * file name is recorded as `source`.
   */
  importNote(text: string, sourceName: string, now: Date = new Date()): Promise<NoteSummary | null> {
    return this.serial(async () => {
      const parsed = parseNote(text);
      const body = parsed.body;
      for (const e of this.entries.values()) {
        if (e.body.trim() === body.trim()) return null;
      }
      const id = parsed.meta.id && isNoteId(parsed.meta.id) && !this.entries.has(parsed.meta.id) ? parsed.meta.id : newId(now.getTime());
      const extra = [...parsed.extraFrontMatter];
      if (!extra.some((l) => /^source:/.test(l))) extra.push(`source: ${JSON.stringify(sourceName)}`);
      const meta: NoteMeta = {
        id,
        labels: normalizeLabels(parsed.meta.labels ?? []),
        created: parsed.meta.created ?? now.toISOString(),
        pinned: parsed.meta.pinned === true,
      };
      const fileText = serializeNote(meta, body, extra);
      const title = titleFromBody(body);
      const fileName = await this.createFile(fileNameFor(title, id), fileText);
      const entry: Entry = {
        fileName,
        meta,
        extraFrontMatter: extra,
        body,
        title,
        preview: previewFromBody(body),
        modified: await this.fs.mtime(fileName),
        idPending: false,
        text: fileText,
      };
      this.entries.set(id, entry);
      return this.summary(id, entry);
    });
  }

  // -------------------------------------------------------------------------
  // Trash
  // -------------------------------------------------------------------------

  /** Whether a note is a link or lies in a linked folder; the UI asks before moving such a note to the trash. */
  linkKind(id: string): Promise<LinkKind> {
    return this.serial(() => this.fs.linkKind(this.entry(id).fileName));
  }

  /**
   * Moves a note to the trash and returns the name of its trash entry (for "Undo").
   * `confirmed` must name exactly what the file system reports right now
   * (`none` for a plain note), so a change after the user confirmed, in
   * either direction, never moves something else than what the dialog
   * described.
   */
  trash(id: string, now: Date = new Date(), confirmed: LinkKind = 'none'): Promise<string> {
    return this.serial(async () => {
      const e = this.entry(id);
      const kind = await this.fs.linkKind(e.fileName);
      if (kind !== confirmed) throw new LinkNotConfirmedError(e.fileName, kind);
      // The folder is part of the trash name, so restore can put the note back. A real file from
      // a linked folder leaves that folder, so it is not remembered (it restores as a plain file in the root).
      const folder = kind === 'linkedFolder' ? '' : folderOf(e.fileName);
      // `linkKind()` reports `link` before it looks at the folders, so a note link may lie below a
      // linked folder: its long folder goes into a sidecar, never a hash (found among real folders only).
      const trashName = await trashNameFor(now.getTime(), baseName(e.fileName), folder, kind !== 'link');
      if (!parseTrashName(trashName)?.folderInSidecar) {
        await this.fs.moveToTrash(e.fileName, trashName);
      } else {
        // The file name left no room for the folder: it goes into a sidecar, written first, so an
        // entry never exists without it. A sidecar left behind by a failed move is removed again.
        const sidecar = await trashSidecarName(trashName);
        await this.fs.createInTrash(sidecar, folder);
        try {
          await this.fs.moveToTrash(e.fileName, trashName);
        } catch (err) {
          await this.fs.deleteFromTrash(sidecar).catch(() => {});
          throw err;
        }
      }
      this.entries.delete(id);
      return trashName;
    });
  }

  listTrash(): Promise<TrashEntry[]> {
    return this.serial(async () => {
      const result: TrashEntry[] = [];
      for (const trashName of await this.fs.listTrash()) {
        const info = parseTrashName(trashName);
        if (!info) continue;
        const { body, meta } = parseNote(await this.fs.readTrash(trashName));
        result.push({
          trashName,
          title: titleFromBody(body),
          preview: previewFromBody(body),
          trashedAt: info.trashedAt,
          pinned: meta.pinned === true,
        });
      }
      return result.sort((a, b) => b.trashedAt - a.trashedAt);
    });
  }

  readTrash(trashName: string): Promise<string> {
    return this.serial(async () => parseNote(await this.fs.readTrash(trashName)).body);
  }

  /**
   * Puts a note back into the folder it was trashed from. If that folder is
   * gone it goes into the root; the folder is never recreated and an existing
   * file is never replaced (a counter is appended instead).
   */
  restore(trashName: string): Promise<RestoredNote> {
    return this.serial(async () => {
      const info = parseTrashName(trashName);
      if (!info) throw new Error(`Not a trash entry: ${trashName}`);
      let folder = info.folder;
      let fallback: RestoredNote['folderFallback'];
      const sidecar = info.folderInSidecar ? await trashSidecarName(trashName) : '';
      if (info.folderHash) {
        // A folder that was too long for the name is found again by its hash among the folders that exist now.
        folder = await folderForHash(info.folderHash, await this.fs.listFolders());
        if (!folder) fallback = { reason: 'gone', folder: '' };
      } else if (sidecar) {
        folder = parseTrashSidecar(await this.fs.readTrash(sidecar).catch(() => ''));
        if (!folder) fallback = { reason: 'unknown', folder: '' };
      }
      if (folder && !(await this.fs.folderExists(folder))) {
        fallback = { reason: 'gone', folder };
        folder = '';
      }
      const target = await this.uniqueName(joinPath(folder, info.fileName));
      await this.fs.restoreFromTrash(trashName, target);
      if (sidecar) await this.fs.deleteFromTrash(sidecar).catch(() => {});
      const { id, entry } = await this.load(target, await this.fs.read(target));
      if (entry.idPending) await this.write(id, entry);
      this.entries.set(id, entry);
      return { ...this.summary(id, entry), ...(fallback ? { folderFallback: fallback } : {}) };
    });
  }

  /** Deletes a trashed note for good, including its versions. */
  deleteFromTrash(trashName: string): Promise<void> {
    return this.serial(() => this.deleteTrashEntry(trashName));
  }

  private async deleteTrashEntry(trashName: string): Promise<void> {
    const { meta } = parseNote(await this.fs.readTrash(trashName));
    await this.fs.deleteFromTrash(trashName);
    if (parseTrashName(trashName)?.folderInSidecar) await this.fs.deleteFromTrash(await trashSidecarName(trashName)).catch(() => {});
    // Only drop the history if no live note uses the same ID (e.g. a restored copy).
    if (meta.id && isNoteId(meta.id) && !this.entries.has(meta.id)) await this.versions.deleteAll(meta.id);
  }

  /** Permanently deletes trash entries older than `maxAgeMs`. Returns how many. */
  purgeTrash(maxAgeMs = TRASH_RETENTION_MS, now: Date = new Date()): Promise<number> {
    return this.serial(async () => {
      let count = 0;
      for (const trashName of await this.fs.listTrash()) {
        const info = parseTrashName(trashName);
        if (info && now.getTime() - info.trashedAt > maxAgeMs) {
          await this.deleteTrashEntry(trashName);
          count++;
        }
      }
      // Sidecars only after their entries: a sidecar whose entry is still there (its deletion
      // failed, or it is young) stays, so that note can still go back into its folder.
      // Orphaned sidecars (entry removed by hand) are dropped with the same age rule, not counted.
      const keep = new Set<string>();
      const names = await this.fs.listTrash();
      for (const name of names) {
        if (parseTrashName(name)?.folderInSidecar) keep.add(await trashSidecarName(name));
      }
      for (const name of names) {
        const sidecarTime = parseTrashSidecarName(name);
        if (sidecarTime !== null && !keep.has(name) && now.getTime() - sidecarTime > maxAgeMs) {
          await this.fs.deleteFromTrash(name).catch(() => {});
        }
      }
      return count;
    });
  }

  // -------------------------------------------------------------------------
  // Renaming
  // -------------------------------------------------------------------------

  /** If a two-step rename was interrupted, make the file visible again. */
  private async recoverInterruptedRenames(): Promise<void> {
    for (const path of await this.fs.list()) {
      const name = baseName(path);
      if (!/^\.rename-[a-z0-9]+\.tmp$/.test(name)) continue;
      const target = await this.uniqueName(joinPath(folderOf(path), `wiederhergestellt-${name.slice(8, -4)}.md`));
      await this.fs.rename(path, target);
    }
  }

  private async renameTo(current: string, desired: string): Promise<string> {
    // Only the case changed: go through a temporary name, because a direct
    // rename is not reliable on macOS and Windows.
    if (current.toLowerCase() === desired.toLowerCase()) {
      const temp = joinPath(folderOf(current), `.rename-${Date.now().toString(36)}.tmp`);
      await this.fs.rename(current, temp);
      await this.fs.rename(temp, desired);
      return desired;
    }
    // Target taken (e.g. by a foreign file): append a counter, never overwrite.
    const target = await this.uniqueName(desired);
    await this.fs.rename(current, target);
    return target;
  }

  private result(id: string, e: Entry): SaveResult {
    return { id, fileName: e.fileName, title: e.title, preview: e.preview, modified: e.modified };
  }
}
