import { folderOf, isScannedPath, isValidRelativePath } from './workspace-path';

/**
 * How a note is reached in the workspace: as a plain file, as a symbolic link
 * (`link`, moving it moves only the link), or as a real file inside a folder
 * that is a link (`linkedFolder`, moving it moves the real file out of the
 * linked folder).
 */
export type LinkKind = 'none' | 'link' | 'linkedFolder';

export const LINK_KINDS: readonly LinkKind[] = ['none', 'link', 'linkedFolder'];

/**
 * Minimal file system interface for a workspace folder.
 *
 * Notes are files anywhere in the workspace. Their names are paths relative
 * to the workspace root with `/` as separator on every platform (see
 * `workspace-path.ts`). Three folders are managed by the app and never
 * scanned for notes: `.trash/` for deleted notes, `assets/` for images and
 * `.history/<id>/` for versions. Names inside those are plain file names.
 */
export interface FsPort {
  /**
   * Relative paths of all files in the workspace and its subfolders, without
   * skipped folders (hidden folders, root `assets/`, `node_modules/`) and
   * without folders nested deeper than `MAX_FOLDER_DEPTH`.
   */
  list(): Promise<string[]>;
  read(name: string): Promise<string>;
  /** Last modification in milliseconds. */
  mtime(name: string): Promise<number>;
  exists(name: string): Promise<boolean>;
  /**
   * Whether a folder exists in the workspace (`folder` is a relative path,
   * never the root). Empty folders count, like on a real file system.
   */
  folderExists(folder: string): Promise<boolean>;
  /**
   * Relative paths of all existing real folders in the scanned part of the
   * workspace, empty folders included, without the root. Links to folders are
   * not followed (used to find a trash entry's folder by its hash).
   */
  listFolders(): Promise<string[]>;
  /**
   * Whether `folder` or any folder above it (below the workspace root) is a symbolic link. A note is never
   * moved into such a folder: the real file would leave the workspace (see `LinkKind`). `''` is never linked.
   */
  folderIsLinked(folder: string): Promise<boolean>;
  /** Creates a new file and fails if it exists (error code EEXIST). */
  create(name: string, text: string): Promise<void>;
  /** Replaces the content atomically: write a temp file, then rename. */
  writeAtomic(name: string, text: string): Promise<void>;
  /** Renames. The target must not exist unless it is the same file. */
  rename(from: string, to: string): Promise<void>;
  /** Whether the note is a link or lies in a linked folder (see `LinkKind`). */
  linkKind(name: string): Promise<LinkKind>;

  /** File names in `.trash/`. */
  listTrash(): Promise<string[]>;
  readTrash(trashName: string): Promise<string>;
  /** Creates a small file in `.trash/` that is not a note (a sidecar). Fails if it exists; never overwrites. */
  createInTrash(trashName: string, text: string): Promise<void>;
  /** Moves a note into `.trash/` under a new name. Fails if that name exists. */
  moveToTrash(name: string, trashName: string): Promise<void>;
  /** Moves a file out of `.trash/` back into the workspace. Fails if `name` exists. */
  restoreFromTrash(trashName: string, name: string): Promise<void>;
  deleteFromTrash(trashName: string): Promise<void>;

  /** Writes an image into `assets/`. Returns false if it already existed (same name = same content). */
  writeAsset(name: string, bytes: Uint8Array): Promise<boolean>;
  readAsset(name: string): Promise<Uint8Array>;

  /** Version file names of a note in `.history/<id>/`. Empty if there are none. */
  listHistory(id: string): Promise<string[]>;
  readHistory(id: string, name: string): Promise<string>;
  /** Creates a version file. Does nothing if it already exists (same name = same content). */
  writeHistory(id: string, name: string, text: string): Promise<void>;
  deleteHistory(id: string, name: string): Promise<void>;
  /** Removes all versions of a note. */
  deleteAllHistory(id: string): Promise<void>;
}

export class FileExistsError extends Error {
  readonly code = 'EEXIST';
  constructor(name: string) {
    super(`File already exists: ${name}`);
  }
}

interface MemoryFile {
  name: string;
  text: string;
  mtime: number;
  /** Tests only: simulates a link or a file in a linked folder. */
  link?: LinkKind;
}

/**
 * In-memory file system for browser mode and tests.
 * `caseInsensitive` mimics the behavior of macOS and Windows.
 */
export class MemoryFs implements FsPort {
  private files = new Map<string, MemoryFile>();
  /** Folders ever created. Like on a real file system they stay when their last note leaves. */
  private dirs = new Map<string, string>();
  /** Tests only: folders that simulate a symbolic link to a folder elsewhere. */
  private linkedDirs = new Set<string>();
  private trash = new Map<string, MemoryFile>();
  private assets = new Map<string, Uint8Array>();
  private history = new Map<string, Map<string, string>>();
  private clock = 0;

  constructor(private readonly caseInsensitive = false) {}

  private key(name: string): string {
    return this.caseInsensitive ? name.toLowerCase() : name;
  }

  /** Same rule as `NodeFs`: workspace-relative paths only. */
  private check(name: string): string {
    if (!isValidRelativePath(name)) throw new Error(`Invalid file name: ${name}`);
    return name;
  }

  /** Like a real file system: writing into a folder that does not exist fails with ENOENT, nothing creates the folder. */
  private requireFolder(name: string): void {
    const folder = folderOf(name);
    if (folder && !this.dirs.has(this.key(folder))) {
      throw Object.assign(new Error(`ENOENT: no such folder: ${folder}`), { code: 'ENOENT' });
    }
  }

  /** Remembers the folders above a file, as a real file system would have them. */
  private addDirs(name: string): void {
    const parts = name.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) this.dirs.set(this.key(parts.slice(0, i).join('/')), parts.slice(0, i).join('/'));
  }

  private tick(): number {
    this.clock = Math.max(this.clock + 1, Date.now());
    return this.clock;
  }

  private get(map: Map<string, MemoryFile>, name: string): MemoryFile {
    const f = map.get(this.key(name));
    if (!f) throw new Error(`File not found: ${name}`);
    return f;
  }

  async list(): Promise<string[]> {
    return [...this.files.values()].map((f) => f.name).filter(isScannedPath);
  }

  async read(name: string): Promise<string> {
    return this.get(this.files, name).text;
  }

  async mtime(name: string): Promise<number> {
    return this.get(this.files, name).mtime;
  }

  async exists(name: string): Promise<boolean> {
    return this.files.has(this.key(name));
  }

  async folderExists(folder: string): Promise<boolean> {
    this.check(folder);
    return this.dirs.has(this.key(folder));
  }

  async listFolders(): Promise<string[]> {
    return [...this.dirs.values()].filter((folder) => isScannedPath(`${folder}/x.md`));
  }

  async folderIsLinked(folder: string): Promise<boolean> {
    if (folder === '') return false;
    this.check(folder);
    const parts = folder.split('/');
    return parts.some((_, i) => this.linkedDirs.has(this.key(parts.slice(0, i + 1).join('/'))));
  }

  async create(name: string, text: string): Promise<void> {
    this.check(name);
    this.requireFolder(name);
    if (this.files.has(this.key(name))) throw new FileExistsError(name);
    this.files.set(this.key(name), { name, text, mtime: this.tick() });
  }

  async writeAtomic(name: string, text: string): Promise<void> {
    this.check(name);
    this.requireFolder(name);
    const existing = this.files.get(this.key(name));
    this.files.set(this.key(name), { name: existing?.name ?? name, text, mtime: this.tick() });
  }

  async rename(from: string, to: string): Promise<void> {
    this.check(to);
    const f = this.get(this.files, from);
    const sameFile = this.key(from) === this.key(to);
    if (!sameFile && this.files.has(this.key(to))) throw new FileExistsError(to);
    this.requireFolder(to);
    this.files.delete(this.key(from));
    this.files.set(this.key(to), { ...f, name: to });
  }

  async linkKind(name: string): Promise<LinkKind> {
    return this.get(this.files, name).link ?? 'none';
  }

  async listTrash(): Promise<string[]> {
    return [...this.trash.values()].map((f) => f.name);
  }

  async readTrash(trashName: string): Promise<string> {
    return this.get(this.trash, trashName).text;
  }

  async createInTrash(trashName: string, text: string): Promise<void> {
    if (this.trash.has(this.key(trashName))) throw new FileExistsError(trashName);
    this.trash.set(this.key(trashName), { name: trashName, text, mtime: this.tick() });
  }

  async moveToTrash(name: string, trashName: string): Promise<void> {
    const f = this.get(this.files, name);
    if (this.trash.has(this.key(trashName))) throw new FileExistsError(trashName);
    this.files.delete(this.key(name));
    this.trash.set(this.key(trashName), { ...f, name: trashName });
  }

  async restoreFromTrash(trashName: string, name: string): Promise<void> {
    this.check(name);
    const f = this.get(this.trash, trashName);
    this.requireFolder(name);
    if (this.files.has(this.key(name))) throw new FileExistsError(name);
    this.trash.delete(this.key(trashName));
    // The trash is flat: a link stays a link, a file from a linked folder comes back as a plain file.
    this.files.set(this.key(name), { ...f, name, mtime: this.tick(), link: f.link === 'link' ? 'link' : undefined });
  }

  async deleteFromTrash(trashName: string): Promise<void> {
    this.get(this.trash, trashName);
    this.trash.delete(this.key(trashName));
  }

  async writeAsset(name: string, bytes: Uint8Array): Promise<boolean> {
    if (this.assets.has(this.key(name))) return false;
    this.assets.set(this.key(name), bytes.slice());
    return true;
  }

  async readAsset(name: string): Promise<Uint8Array> {
    const bytes = this.assets.get(this.key(name));
    if (!bytes) throw new Error(`File not found: assets/${name}`);
    return bytes;
  }

  async listHistory(id: string): Promise<string[]> {
    return [...(this.history.get(id)?.keys() ?? [])];
  }

  async readHistory(id: string, name: string): Promise<string> {
    const text = this.history.get(id)?.get(name);
    if (text === undefined) throw new Error(`File not found: .history/${id}/${name}`);
    return text;
  }

  async writeHistory(id: string, name: string, text: string): Promise<void> {
    const versions = this.history.get(id) ?? new Map<string, string>();
    if (!versions.has(name)) versions.set(name, text);
    this.history.set(id, versions);
  }

  async deleteHistory(id: string, name: string): Promise<void> {
    this.history.get(id)?.delete(name);
  }

  async deleteAllHistory(id: string): Promise<void> {
    this.history.delete(id);
  }

  /** Tests and demo data only: store a file as if it came from outside the app. */
  putExternal(name: string, text: string, mtime = this.tick(), link?: LinkKind): void {
    // Without `link`, an existing file keeps its kind (an outside edit does not change it).
    const kind = link ?? this.files.get(this.key(name))?.link;
    this.addDirs(name);
    this.files.set(this.key(name), { name, text, mtime, ...(kind && kind !== 'none' ? { link: kind } : {}) });
  }

  /** Tests only: make an existing or new folder behave like a link to a folder elsewhere. */
  putLinkedFolder(folder: string): void {
    this.check(folder);
    this.addDirs(`${folder}/x`);
    this.linkedDirs.add(this.key(folder));
  }

  /** Tests only: remove a file as if it was deleted outside the app. */
  removeExternal(name: string): void {
    this.files.delete(this.key(name));
  }

  /** Tests only: remove a folder with everything in it as if it was deleted outside the app. */
  removeExternalFolder(folder: string): void {
    const prefix = this.key(folder);
    for (const key of [...this.files.keys()]) if (key.startsWith(`${prefix}/`)) this.files.delete(key);
    for (const key of [...this.dirs.keys()]) if (key === prefix || key.startsWith(`${prefix}/`)) this.dirs.delete(key);
  }
}
