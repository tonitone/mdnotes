import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NodeFs } from '../../src/main/node-fs';
import { MemoryFs, type FsPort } from '../../src/shared/fs-port';
import { parseNote } from '../../src/shared/note';
import { NoteStore, normalizeLabels } from '../../src/shared/note-store';

/** The same tests run against memory and against the real file system. */
const backends: Array<{ name: string; setup: () => Promise<{ fs: FsPort; cleanup: () => Promise<void>; dir?: string }> }> = [
  {
    name: 'MemoryFs (case-insensitive, like macOS/Windows)',
    setup: async () => ({ fs: new MemoryFs(true), cleanup: async () => {} }),
  },
  {
    name: 'MemoryFs (case-sensitive, like Linux)',
    setup: async () => ({ fs: new MemoryFs(false), cleanup: async () => {} }),
  },
  {
    name: 'NodeFs (real file system)',
    setup: async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'mdnotes-'));
      return { fs: new NodeFs(dir), dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
    },
  },
];

for (const backend of backends) {
  describe(`NoteStore with ${backend.name}`, () => {
    let fs: FsPort;
    let store: NoteStore;
    let cleanup: () => Promise<void>;

    beforeEach(async () => {
      ({ fs, cleanup } = await backend.setup());
      store = new NoteStore(fs);
      await store.scan();
    });
    afterEach(() => cleanup());

    it('creates new notes with a unique name and front matter', async () => {
      const a = await store.create();
      const b = await store.create();
      assert.notEqual(a.fileName, b.fileName);
      assert.match(a.fileName, /^neue-notiz--[0-9a-z]{6}\.md$/);
      const parsed = parseNote(await fs.read(a.fileName));
      assert.equal(parsed.meta.id, a.id);
      assert.deepEqual(parsed.meta.labels, []);
    });

    it('saves without renaming and renames only on finalize', async () => {
      const note = await store.create();
      const saved = await store.save(note.id, '# Einkauf Samstag\n\nMilch');
      assert.equal(saved.fileName, note.fileName, 'saving does not rename');
      assert.equal(saved.title, 'Einkauf Samstag');

      const final = await store.finalize(note.id);
      assert.match(final.fileName, /^einkauf-samstag--[0-9a-z]{6}\.md$/);
      assert.ok(!(await fs.exists(note.fileName)), 'old file is gone');
      assert.equal(parseNote(await fs.read(final.fileName)).body, '# Einkauf Samstag\n\nMilch');
    });

    it('never overwrites another note with the same title', async () => {
      const a = await store.create();
      const b = await store.create();
      await store.save(a.id, '# Gleich');
      await store.save(b.id, '# Gleich');
      const fa = await store.finalize(a.id);
      const fb = await store.finalize(b.id);
      assert.notEqual(fa.fileName, fb.fileName);
      assert.equal(parseNote(await fs.read(fa.fileName)).meta.id, a.id);
      assert.equal(parseNote(await fs.read(fb.fileName)).meta.id, b.id);
    });

    it('renames correctly when only the case changes', async () => {
      const note = await store.create();
      await store.save(note.id, '# abc');
      const first = await store.finalize(note.id);
      // The slug stays the same, but we simulate an upper-case name set from outside.
      const upper = first.fileName.toUpperCase().replace('.MD', '.md');
      await fs.rename(first.fileName, upper);
      await store.scan();
      const final = await store.finalize(note.id);
      assert.equal(final.fileName, first.fileName);
      const names = (await fs.list()).filter((n) => n.endsWith('.md'));
      assert.deepEqual(names, [first.fileName]);
    });

    it('avoids a foreign file with the desired name', async () => {
      const note = await store.create();
      await store.save(note.id, '# Konflikt');
      const desired = `konflikt--${note.id.slice(-6).toLowerCase()}.md`;
      await fs.create(desired, 'fremder Inhalt');
      const final = await store.finalize(note.id);
      assert.equal(final.fileName, desired.replace('.md', '-2.md'));
      assert.equal(await fs.read(desired), 'fremder Inhalt');
    });

    it('assigns missing IDs and writes them on save', async () => {
      await fs.create('importiert.md', '# Von außen\nText');
      const [summary] = await store.scan();
      assert.equal(summary.fileName, 'importiert.md');
      assert.equal(parseNote(await fs.read('importiert.md')).meta.id, undefined, 'scan does not write');
      const final = await store.finalize(summary.id);
      assert.equal(parseNote(await fs.read(final.fileName)).meta.id, summary.id);
      assert.equal(parseNote(await fs.read(final.fileName)).body, '# Von außen\nText');
    });

    it('separates copied files with the same ID', async () => {
      const note = await store.create();
      await store.save(note.id, '# Original');
      await fs.create('kopie.md', await fs.read(note.fileName));
      const list = await store.scan();
      assert.equal(list.length, 2);
      assert.equal(new Set(list.map((n) => n.id)).size, 2);
    });

    it('keeps foreign front matter lines on save', async () => {
      await fs.create('fremd.md', '---\nauthor: Toni\ntags: [x]\n---\n# Fremd');
      const [summary] = await store.scan();
      await store.save(summary.id, '# Fremd geändert');
      const text = await fs.read(summary.fileName);
      assert.match(text, /author: Toni/);
      assert.match(text, /tags: \[x\]/);
    });

    it('pins and unpins a note through its front matter, body untouched', async () => {
      const note = await store.create();
      await store.save(note.id, '# Wichtig\n\nText');
      const pinned = await store.setPinned(note.id, true);
      assert.equal(pinned.pinned, true);
      const text = await fs.read(note.fileName);
      assert.match(text, /\npinned: true\n/);
      assert.equal(parseNote(text).body, '# Wichtig\n\nText');
      assert.equal(store.summaries()[0].pinned, true);
      assert.equal(store.read(note.id).pinned, true);

      const unpinned = await store.setPinned(note.id, false);
      assert.equal(unpinned.pinned, false);
      assert.doesNotMatch(await fs.read(note.fileName), /pinned/);
    });

    it('duplicates a note with body and labels, as a new unpinned note', async () => {
      await fs.create('fremd.md', '---\nauthor: Toni\npinned: true\n---\n# Protokoll\n\nPunkt 1');
      const [source] = await store.scan();
      await store.setLabels(source.id, ['meeting']);
      const copy = await store.duplicate(source.id);
      assert.notEqual(copy.id, source.id);
      assert.notEqual(copy.fileName, source.fileName);
      assert.equal(copy.title, 'Protokoll');
      assert.equal(copy.body, '# Protokoll\n\nPunkt 1');
      assert.deepEqual(copy.labels, ['meeting']);
      assert.equal(copy.pinned, false);
      const text = await fs.read(copy.fileName);
      assert.match(text, /author: Toni/);
      assert.doesNotMatch(text, /pinned/);
      assert.equal(parseNote(text).meta.id, copy.id);
      assert.equal(store.summaries().length, 2);
      // The original stays as it was.
      assert.equal(store.read(source.id).body, '# Protokoll\n\nPunkt 1');
    });

    it('a duplicate is independent of the original', async () => {
      const note = await store.create();
      await store.save(note.id, '# Vorlage');
      const copy = await store.duplicate(note.id);
      await store.save(copy.id, '# Vorlage\n\nneu');
      assert.equal(store.read(note.id).body, '# Vorlage');
    });

    it('does not write when the pin state does not change', async () => {
      const note = await store.create();
      const before = await fs.read(note.fileName);
      const mtime = await fs.mtime(note.fileName);
      await store.setPinned(note.id, false);
      assert.equal(await fs.read(note.fileName), before);
      assert.equal(await fs.mtime(note.fileName), mtime);
    });

    it('keeps the pin across save, rename, labels, rescan and versions', async () => {
      const note = await store.create();
      await store.setPinned(note.id, true);
      await store.save(note.id, '# Neuer Titel');
      const final = await store.finalize(note.id);
      assert.match(final.fileName, /^neuer-titel--/);
      await store.setLabels(note.id, ['arbeit']);
      assert.match(await fs.read(final.fileName), /\npinned: true\n/);
      const [rescanned] = await store.scan();
      assert.equal(rescanned.pinned, true);

      await store.save(note.id, '# Neuer Titel\n\nmehr');
      await store.finalize(note.id);
      const versions = await store.listVersions(note.id);
      const restored = await store.restoreVersion(note.id, versions[versions.length - 1].name);
      assert.equal(restored.pinned, true);
      // Versions hold the body only, never the front matter.
      for (const v of versions) assert.doesNotMatch(await store.readVersion(note.id, v.name), /pinned/);
    });

    it('keeps foreign lines when pinning and replaces an unreadable pinned line', async () => {
      await fs.create('hand.md', '---\nauthor: Toni\npinned: vielleicht\n---\n# Hand');
      const [summary] = await store.scan();
      assert.equal(summary.pinned, false);
      await store.setLabels(summary.id, ['x']);
      assert.match(await fs.read('hand.md'), /pinned: vielleicht/, 'kept while the user does not pin');

      await store.setPinned(summary.id, true);
      const text = await fs.read('hand.md');
      assert.match(text, /author: Toni/);
      assert.doesNotMatch(text, /vielleicht/);
      assert.equal(text.match(/^pinned:/gm)?.length, 1);
    });

    it('reads a hand-written `pinned: yes` as pinned', async () => {
      await fs.create('ja.md', '---\npinned: yes\n---\n# Ja');
      const [summary] = await store.scan();
      assert.equal(summary.pinned, true);
    });

    it('shows the pin in the trash and keeps it on restore and import', async () => {
      const note = await store.create();
      await store.save(note.id, '# Angeheftet');
      await store.setPinned(note.id, true);
      const fileText = store.fileText(note.id);
      assert.match(fileText, /\npinned: true\n/, 'exports and backups carry the pin');
      await store.trash(note.id);
      const [entry] = await store.listTrash();
      assert.equal(entry.pinned, true);
      const restored = await store.restore(entry.trashName);
      assert.equal(restored.pinned, true);

      await store.trash(restored.id);
      const imported = await store.importNote(fileText, 'backup.zip');
      assert.equal(imported?.pinned, true);
    });

    it('returns the trash entry name, so a deletion can be undone', async () => {
      const note = await store.create();
      await store.save(note.id, '# Zurück');
      const trashName = await store.trash(note.id);
      const [entry] = await store.listTrash();
      assert.equal(entry.trashName, trashName);
      const restored = await store.restore(trashName);
      assert.equal(restored.title, 'Zurück');
    });

    it('reports the created date in the summary', async () => {
      const note = await store.create(new Date(Date.UTC(2026, 0, 2, 3, 4, 5)));
      assert.equal(store.summaries().find((n) => n.id === note.id)?.created, '2026-01-02T03:04:05.000Z');
    });

    it('ignores hidden and temp files', async () => {
      await fs.create('.versteckt.md', 'x');
      await fs.create('notiz.txt', 'x');
      const list = await store.scan();
      assert.equal(list.length, 0);
    });

    it('recovers an interrupted rename', async () => {
      await fs.create('.rename-abc123.tmp', '# Gerettet');
      const list = await store.scan();
      assert.equal(list.length, 1);
      assert.equal(list[0].title, 'Gerettet');
    });

    it('serializes concurrent calls', async () => {
      const note = await store.create();
      const results = await Promise.all([
        store.save(note.id, '# Eins'),
        store.finalize(note.id),
        store.save(note.id, '# Zwei'),
        store.finalize(note.id),
      ]);
      assert.equal(results[3].title, 'Zwei');
      assert.match(results[3].fileName, /^zwei--/);
      assert.equal(parseNote(await fs.read(results[3].fileName)).body, '# Zwei');
    });

    it('sets normalized labels and counts them', async () => {
      const a = await store.create();
      const b = await store.create();
      const summary = await store.setLabels(a.id, [' Arbeit ', 'arbeit', 'a,b', 'Idee']);
      assert.deepEqual(summary.labels, ['Arbeit', 'a b', 'Idee']);
      await store.setLabels(b.id, ['idee']);
      assert.deepEqual(parseNote(await fs.read(a.fileName)).meta.labels, ['Arbeit', 'a b', 'Idee']);
      assert.deepEqual(store.labels(), [
        { label: 'a b', count: 1 },
        { label: 'Arbeit', count: 1 },
        { label: 'Idee', count: 2 },
      ]);
    });

    it('stores a renamed label shortened to the maximum length', async () => {
      const a = await store.create();
      await store.setLabels(a.id, ['alt']);
      const changed = await store.renameLabel('alt', 'n'.repeat(45));
      assert.deepEqual(changed[0].labels, ['n'.repeat(40)]);
      assert.deepEqual(store.labels(), [{ label: 'n'.repeat(40), count: 1 }]);
    });

    it('searches title and body, ignoring case and diacritics', async () => {
      const a = await store.create();
      const b = await store.create();
      await store.save(a.id, '# Einkauf\n\nMilch und Käse vom Markt');
      await store.save(b.id, '# Kase-Rezept\n\nNichts zu sehen');
      assert.deepEqual(store.search('kase').map((h) => h.id), [b.id, a.id]);
      assert.deepEqual(store.search('MILCH markt').map((h) => h.id), [a.id]);
      assert.match(store.search('markt')[0].snippet, /Käse vom Markt/);
      assert.deepEqual(store.search('   '), []);
    });

    it('moves notes to the trash and restores them', async () => {
      const note = await store.create();
      await store.save(note.id, '# Weg');
      await store.finalize(note.id);
      await store.trash(note.id, new Date(Date.UTC(2026, 9, 1)));
      assert.equal(store.summaries().length, 0);

      const [entry] = await store.listTrash();
      assert.equal(entry.title, 'Weg');
      assert.equal(entry.trashedAt, Date.UTC(2026, 9, 1));
      assert.equal(await store.readTrash(entry.trashName), '# Weg');

      const restored = await store.restore(entry.trashName);
      assert.equal(restored.id, note.id);
      assert.equal(restored.title, 'Weg');
      assert.deepEqual(await store.listTrash(), []);
    });

    it('restores next to a file with the same name without overwriting it', async () => {
      const note = await store.create();
      await store.trash(note.id);
      await fs.create(note.fileName, 'fremd');
      const [entry] = await store.listTrash();
      const restored = await store.restore(entry.trashName);
      assert.notEqual(restored.fileName, note.fileName);
      assert.equal(await fs.read(note.fileName), 'fremd');
    });

    it('purges only trash entries older than the retention period', async () => {
      const old = await store.create();
      const recent = await store.create();
      await store.trash(old.id, new Date(Date.UTC(2026, 0, 1)));
      await store.trash(recent.id, new Date(Date.UTC(2026, 9, 15)));
      assert.equal(await store.purgeTrash(undefined, new Date(Date.UTC(2026, 9, 20))), 1);
      assert.equal((await store.listTrash()).length, 1);
    });

    it('deletes trash entries permanently', async () => {
      const note = await store.create();
      await store.trash(note.id);
      const [entry] = await store.listTrash();
      await store.deleteFromTrash(entry.trashName);
      assert.deepEqual(await store.listTrash(), []);
    });

    it('imports notes, records the source and skips duplicates', async () => {
      const first = await store.importNote('---\nauthor: x\n---\n# Import\n\nText', 'alt.md');
      assert.ok(first);
      assert.match(first!.fileName, /^import--[0-9a-z]{6}\.md$/);
      const text = await fs.read(first!.fileName);
      assert.match(text, /author: x/);
      assert.match(text, /source: "alt.md"/);
      assert.equal(await store.importNote('# Import\n\nText\n', 'kopie.md'), null);
    });

    it('gives an imported note a new ID if its ID is already used', async () => {
      const note = await store.create();
      const imported = await store.importNote(await fs.read(note.fileName) + 'anders', 'x.md');
      assert.ok(imported);
      assert.notEqual(imported!.id, note.id);
    });

    it('stores assets once per content', async () => {
      const bytes = new Uint8Array([1, 2, 3]);
      assert.equal(await fs.writeAsset('0123456789abcdef.png', bytes), true);
      assert.equal(await fs.writeAsset('0123456789abcdef.png', bytes), false);
      assert.deepEqual([...(await fs.readAsset('0123456789abcdef.png'))], [1, 2, 3]);
    });

    it('refresh reports outside changes but not our own writes', async () => {
      const a = await store.create();
      await store.save(a.id, '# A');
      await store.finalize(a.id);
      assert.deepEqual(await store.refresh(), { changed: [], removed: [], added: [] });

      const fileName = store.read(a.id).fileName;
      await fs.writeAtomic(fileName, (await fs.read(fileName)).replace('# A', '# A geändert'));
      await fs.create('neu.md', '# Neu');
      const event = await store.refresh();
      assert.deepEqual(event.changed, [a.id]);
      assert.equal(event.added.length, 1);
      assert.equal(store.read(a.id).title, 'A geändert');
      assert.deepEqual(await store.refresh(), { changed: [], removed: [], added: [] });
    });

    it('refresh reports files deleted outside the app', async () => {
      const a = await store.create();
      await fs.moveToTrash(a.fileName, '1--x.md');
      assert.deepEqual(await store.refresh(), { changed: [], removed: [a.id], added: [] });
    });

    it('keeps the ID of a file without front matter across refreshes', async () => {
      await fs.create('ohne.md', '# Ohne');
      const [summary] = await store.scan();
      await fs.writeAtomic('ohne.md', '# Ohne geändert');
      const event = await store.refresh();
      assert.deepEqual(event.changed, [summary.id]);
    });
  });
}

describe('NoteStore with links in browser mode (MemoryFs)', () => {
  const text = (id: string, title: string) => `---\nid: ${id}\nlabels: []\ncreated: 2026-01-01T00:00:00.000Z\n---\n# ${title}`;
  const LINK = '01JAB3K9ZZ4QWERTYVPASD0011';
  const IN_LINKED = '01JAB3K9ZZ4QWERTYVPASD0012';

  it('asks for the matching confirmation and keeps a link a link after restoring', async () => {
    const fs = new MemoryFs();
    fs.putExternal('link.md', text(LINK, 'Link'), undefined, 'link');
    fs.putExternal('verlinkt/drin.md', text(IN_LINKED, 'Drin'), undefined, 'linkedFolder');
    const store = new NoteStore(fs);
    await store.scan();
    assert.equal(await store.linkKind(LINK), 'link');
    assert.equal(await store.linkKind(IN_LINKED), 'linkedFolder');

    await assert.rejects(store.trash(LINK), /Not confirmed/);
    await assert.rejects(store.trash(IN_LINKED, new Date(), 'link'), /Not confirmed/);
    assert.equal(store.summaries().length, 2, 'nothing moved without confirmation');

    const link = await store.restore(await store.trash(LINK, new Date(), 'link'));
    assert.equal(await store.linkKind(link.id), 'link');
    // The trash is flat: the file from the linked folder comes back into the root as a plain file.
    const plain = await store.restore(await store.trash(IN_LINKED, new Date(), 'linkedFolder'));
    assert.equal(plain.fileName, 'drin.md');
    assert.equal(await store.linkKind(plain.id), 'none');
  });

  it('refuses every mismatch between the confirmed and the current kind', async () => {
    const fs = new MemoryFs();
    fs.putExternal('link.md', text(LINK, 'Link'), undefined, 'link');
    const store = new NoteStore(fs);
    await store.scan();
    // The link was replaced by a regular file after the dialog was answered.
    fs.putExternal('link.md', text(LINK, 'Ersatz'), undefined, 'none');
    await assert.rejects(store.trash(LINK, new Date(), 'link'), /Not confirmed/);
    await assert.rejects(store.trash(LINK, new Date(), 'linkedFolder'), /Not confirmed/);
    assert.equal(await fs.read('link.md'), text(LINK, 'Ersatz'), 'the replacement stays in place');
    assert.deepEqual(await fs.listTrash(), []);
    await store.trash(LINK, new Date(), 'none');
    assert.equal((await fs.listTrash()).length, 1);
  });
});

describe('normalizeLabels', () => {
  it('shortens labels to 40 characters and trims the result', () => {
    assert.deepEqual(normalizeLabels(['a'.repeat(45)]), ['a'.repeat(40)]);
    assert.deepEqual(normalizeLabels([`${'a'.repeat(39)} bbbb`]), ['a'.repeat(39)]);
  });
});

describe('NodeFs safety', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'mdnotes-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('rejects paths outside the workspace', async () => {
    const fs = new NodeFs(dir);
    await assert.rejects(fs.read('../etc/passwd'), /Invalid file name/);
    await assert.rejects(fs.create('sub/../../x.md', ''), /Invalid file name/);
    await assert.rejects(fs.create('/tmp/x.md', ''), /Invalid file name/);
  });

  it('leaves no temp files after an atomic write', async () => {
    const fs = new NodeFs(dir);
    await writeFile(path.join(dir, 'a.md'), 'alt');
    await fs.writeAtomic('a.md', 'neu');
    assert.equal(await readFile(path.join(dir, 'a.md'), 'utf8'), 'neu');
    assert.deepEqual(await readdir(dir), ['a.md']);
  });

  it('create never overwrites', async () => {
    const fs = new NodeFs(dir);
    await fs.create('a.md', 'eins');
    await assert.rejects(fs.create('a.md', 'zwei'), { code: 'EEXIST' });
    assert.equal(await fs.read('a.md'), 'eins');
  });
});
