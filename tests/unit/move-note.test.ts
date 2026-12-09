import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NodeFs } from '../../src/main/node-fs';
import { referencedAssets } from '../../src/shared/assets';
import { MemoryFs, type FsPort } from '../../src/shared/fs-port';
import { parseNote } from '../../src/shared/note';
import { NoteStore } from '../../src/shared/note-store';

const ID_A = '01JAB3K9ZZ4QWERTYVPASD0001';
const ID_B = '01JAB3K9ZZ4QWERTYVPASD0002';
const IMAGE = 'assets/0123456789abcdef.png';
const noteText = (id: string, title: string, extra = '') =>
  `---\nid: ${id}\nlabels: [a, b]\ncreated: 2026-01-01T00:00:00.000Z\npinned: true\n---\n# ${title}\n\n![Bild](${IMAGE})${extra}`;

interface Backend {
  fs: FsPort;
  /** Puts a file into the workspace as if it came from outside the app. */
  put: (rel: string, text: string) => Promise<void>;
  /** Creates an empty folder. */
  mkdir: (rel: string) => Promise<void>;
  /** Removes a file as another program would. */
  remove: (rel: string) => Promise<void>;
  /** Makes `rel` a link to a folder elsewhere (a symbolic link on the real file system). */
  link: (rel: string) => Promise<void>;
  /** Names in the folder elsewhere that `link` points to. */
  outsideFiles: () => Promise<string[]>;
  cleanup: () => Promise<void>;
}

/** The same tests run against memory and against the real file system. */
const backends: Array<{ name: string; setup: () => Promise<Backend> }> = [
  {
    name: 'MemoryFs',
    setup: async () => {
      const fs = new MemoryFs(true);
      return {
        fs,
        put: async (rel, text) => fs.putExternal(rel, text),
        mkdir: async (rel) => {
          fs.putExternal(`${rel}/.keep`, '');
          fs.removeExternal(`${rel}/.keep`);
        },
        remove: async (rel) => fs.removeExternal(rel),
        link: async (rel) => fs.putLinkedFolder(rel),
        outsideFiles: async () => [],
        cleanup: async () => {},
      };
    },
  },
  {
    name: 'NodeFs',
    setup: async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'mdnotes-move-'));
      const fs = new NodeFs(dir);
      const outside = await mkdtemp(path.join(tmpdir(), 'mdnotes-move-linked-'));
      return {
        fs,
        put: async (rel, text) => {
          const file = path.join(dir, ...rel.split('/'));
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, text);
        },
        mkdir: async (rel) => {
          await mkdir(path.join(dir, ...rel.split('/')), { recursive: true });
        },
        remove: (rel) => rm(path.join(dir, ...rel.split('/')), { force: true }),
        link: async (rel) => {
          await mkdir(path.dirname(path.join(dir, ...rel.split('/'))), { recursive: true });
          await symlink(outside, path.join(dir, ...rel.split('/')), 'dir');
        },
        outsideFiles: () => readdir(outside),
        cleanup: async () => {
          await rm(dir, { recursive: true, force: true });
          await rm(outside, { recursive: true, force: true });
        },
      };
    },
  },
];

for (const backend of backends) {
  describe(`Moving a note with ${backend.name}`, () => {
    let b: Backend;
    let store: NoteStore;

    beforeEach(async () => {
      b = await backend.setup();
      store = new NoteStore(b.fs);
    });
    afterEach(() => b.cleanup());

    it('moves a note into an existing folder and keeps everything but the folder', async () => {
      await b.put('alt.md', noteText(ID_A, 'Alt'));
      await b.mkdir('projekte');
      await store.scan();
      await store.save(ID_A, '# Alt\n\nText');
      await store.finalize(ID_A);
      const versions = await store.listVersions(ID_A);
      const before = store.read(ID_A);

      const moved = await store.move(ID_A, 'projekte');
      assert.equal(moved.fileName, `projekte/${before.fileName}`, 'the file name stays');
      assert.equal(moved.id, ID_A);
      assert.deepEqual(moved.labels, ['a', 'b']);
      assert.equal(moved.pinned, true);
      assert.equal(moved.created, before.created);
      assert.equal(await b.fs.exists(before.fileName), false);
      assert.equal(parseNote(await b.fs.read(moved.fileName)).meta.id, ID_A);
      assert.equal(store.read(ID_A).body, before.body);
      assert.deepEqual(await store.listVersions(ID_A), versions, 'versions stay with the ID');
      assert.deepEqual((await store.scan()).map((n) => n.fileName), [moved.fileName]);
    });

    it('writes the ID of a note that has none yet, into the new file only', async () => {
      await b.put('plain.md', '# Ohne ID\n\n![Bild](' + IMAGE + ')');
      await b.mkdir('ziel');
      const [summary] = await store.scan();
      const moved = await store.move(summary.id, 'ziel');
      assert.equal(moved.fileName, 'ziel/plain.md');
      assert.equal(await b.fs.exists('plain.md'), false);
      const parsed = parseNote(await b.fs.read('ziel/plain.md'));
      assert.equal(parsed.meta.id, summary.id);
      assert.equal(parsed.body.trimEnd(), '# Ohne ID\n\n![Bild](' + IMAGE + ')');
    });

    it('keeps saving and renaming in the new folder', async () => {
      await b.put('a.md', noteText(ID_A, 'A'));
      await b.mkdir('ziel');
      await store.scan();
      await store.move(ID_A, 'ziel');
      await store.save(ID_A, '# Neuer Titel');
      assert.match(await b.fs.read('ziel/a.md'), /# Neuer Titel/);
      assert.match((await store.finalize(ID_A)).fileName, /^ziel\/neuer-titel--[0-9a-z]{6}\.md$/);
    });

    it('moves into a nested folder and back to the root', async () => {
      await b.put('a.md', noteText(ID_A, 'A'));
      await b.mkdir('x/y');
      await store.scan();
      assert.equal((await store.move(ID_A, 'x/y')).fileName, 'x/y/a.md');
      assert.equal((await store.move(ID_A, '')).fileName, 'a.md');
      assert.equal(await b.fs.exists('x/y/a.md'), false);
    });

    it('moves into an empty folder', async () => {
      await b.put('a.md', noteText(ID_A, 'A'));
      await b.mkdir('leer');
      await store.scan();
      assert.equal((await store.move(ID_A, 'leer')).fileName, 'leer/a.md');
    });

    it('does nothing for the folder the note is in', async () => {
      await b.put('p/a.md', noteText(ID_A, 'A'));
      await store.scan();
      const before = await b.fs.read('p/a.md');
      assert.equal((await store.move(ID_A, 'p')).fileName, 'p/a.md');
      assert.equal(await b.fs.read('p/a.md'), before);
    });

    it('never overwrites: a taken name in the target gets a counter', async () => {
      await b.put('a.md', noteText(ID_A, 'A'));
      await b.put('ziel/a.md', noteText(ID_B, 'B'));
      await store.scan();
      const taken = await b.fs.read('ziel/a.md');
      const moved = await store.move(ID_A, 'ziel');
      assert.equal(moved.fileName, 'ziel/a-2.md');
      assert.equal(await b.fs.read('ziel/a.md'), taken, 'the other note is untouched');
      assert.equal(store.read(ID_B).fileName, 'ziel/a.md');
      assert.deepEqual((await store.scan()).map((n) => n.fileName).sort(), ['ziel/a-2.md', 'ziel/a.md']);
    });

    it('never overwrites a name that differs only in case when the file system ignores case', async () => {
      if (backend.name === 'NodeFs' && process.platform === 'linux') return;
      await b.put('a.md', noteText(ID_A, 'A'));
      await b.put('ziel/A.md', noteText(ID_B, 'B'));
      await store.scan();
      assert.equal((await store.move(ID_A, 'ziel')).fileName, 'ziel/a-2.md');
    });

    it('refuses folders that do not exist, without creating them', async () => {
      await b.put('a.md', noteText(ID_A, 'A'));
      await store.scan();
      await assert.rejects(store.move(ID_A, 'nirgends'), /does not exist/);
      await assert.rejects(store.move(ID_A, 'a/b/c'), /does not exist/);
      assert.equal(await b.fs.folderExists('nirgends'), false);
      assert.equal(store.read(ID_A).fileName, 'a.md');
    });

    it('refuses a folder that was deleted after the dialog showed it', async () => {
      await b.put('a.md', noteText(ID_A, 'A'));
      await b.put('weg/n.md', noteText(ID_B, 'N'));
      await store.scan();
      if (backend.name === 'NodeFs') await rm(path.join((b.fs as NodeFs).root, 'weg'), { recursive: true });
      else (b.fs as MemoryFs).removeExternalFolder('weg');
      await assert.rejects(store.move(ID_A, 'weg'), /does not exist/);
      assert.equal(await b.fs.exists('a.md'), true);
    });

    it('refuses malformed folders and folders outside the scanned workspace', async () => {
      await b.put('a.md', noteText(ID_A, 'A'));
      await b.mkdir('assets/sub');
      await b.mkdir('.trash');
      await b.mkdir('.history');
      await store.scan();
      const refused = ['..', '../x', 'a/../..', '/x', 'x/', 'x//y', './x', 'x\\y', 'C:/x', '.trash', '.history/x', 'assets/sub', 'node_modules/x', 'a\0b'];
      for (const folder of refused) {
        await assert.rejects(store.move(ID_A, folder), /Invalid folder/, JSON.stringify(folder));
      }
      await assert.rejects(store.move(ID_A, undefined as unknown as string), /Invalid folder/);
      assert.equal(store.read(ID_A).fileName, 'a.md');
      assert.equal(await b.fs.exists('a.md'), true);
    });

    it('rejects an unknown note', async () => {
      await store.scan();
      await assert.rejects(store.move(ID_A, ''), /Unknown note/);
    });

    it('keeps the body and its image paths, which resolve from the workspace root', async () => {
      await b.put('a.md', noteText(ID_A, 'A'));
      await b.mkdir('tief/er');
      await store.scan();
      const before = store.read(ID_A).body;
      await store.move(ID_A, 'tief/er');
      assert.equal(store.read(ID_A).body, before);
      assert.equal(parseNote(await b.fs.read('tief/er/a.md')).body, before);
      assert.deepEqual(referencedAssets(store.read(ID_A).body), ['0123456789abcdef.png']);
    });

    it('is not reported as removed plus added after the move', async () => {
      await b.put('a.md', noteText(ID_A, 'A'));
      await b.mkdir('ziel');
      await store.scan();
      await store.move(ID_A, 'ziel');
      assert.deepEqual(await store.refresh(), { changed: [], removed: [], added: [] });
    });

    it('refuses a folder that is a link, or lies below one, and writes nothing there', async (t) => {
      if (backend.name === 'NodeFs' && process.platform === 'win32') return t.skip('links need extra rights on Windows');
      await b.put('a.md', noteText(ID_A, 'A'));
      await b.link('verlinkt');
      await b.fs.folderExists('verlinkt');
      await store.scan();
      await assert.rejects(store.move(ID_A, 'verlinkt'), /linked folder/);
      assert.equal(await b.fs.folderIsLinked('verlinkt'), true);
      assert.equal(await b.fs.folderIsLinked('verlinkt/tief'), true);
      assert.equal(await b.fs.folderIsLinked(''), false);
      assert.equal(await b.fs.folderIsLinked('anders'), false);
      assert.equal(store.read(ID_A).fileName, 'a.md');
      assert.equal(await b.fs.exists('a.md'), true);
      assert.deepEqual(await b.outsideFiles(), []);
    });

    it('refuses a folder below a link', async (t) => {
      if (backend.name === 'NodeFs' && process.platform === 'win32') return t.skip('links need extra rights on Windows');
      await b.put('a.md', noteText(ID_A, 'A'));
      await b.link('verlinkt');
      await b.put('verlinkt/tief/n.md', noteText(ID_B, 'N'));
      await store.scan();
      await assert.rejects(store.move(ID_A, 'verlinkt/tief'), /linked folder/);
      assert.equal(store.read(ID_A).fileName, 'a.md');
    });

    it('offers only folders that are not links as targets', async (t) => {
      if (backend.name === 'NodeFs' && process.platform === 'win32') return t.skip('links need extra rights on Windows');
      await b.put('a.md', noteText(ID_A, 'A'));
      await b.put('projekte/2026/n.md', noteText(ID_B, 'N'));
      await b.link('verlinkt');
      await b.put('verlinkt/drin.md', '# Drin');
      await store.scan();
      assert.deepEqual(await store.moveTargets(), ['projekte', 'projekte/2026']);
    });

    it('refuses a note that lies in a linked folder', async (t) => {
      if (backend.name === 'NodeFs' && process.platform === 'win32') return t.skip('links need extra rights on Windows');
      await b.link('verlinkt');
      await b.put('verlinkt/n.md', noteText(ID_A, 'N'));
      await b.mkdir('ziel');
      await store.scan();
      await assert.rejects(store.move(ID_A, 'ziel'), /linked folder/);
      assert.equal(store.read(ID_A).fileName, 'verlinkt/n.md');
      assert.equal(await b.fs.exists('verlinkt/n.md'), true);
    });

    it('treats a move made outside the app as the same note', async () => {
      await b.put('a.md', noteText(ID_A, 'A'));
      await store.scan();
      const text = await b.fs.read('a.md');
      await b.put('ziel/a.md', text);
      await b.remove('a.md');
      // Only the place changed: not a content change, so the open note is neither reloaded nor in conflict.
      assert.deepEqual(await store.refresh(), {
        changed: [],
        removed: [],
        added: [],
        moved: [{ id: ID_A, from: 'a.md', fileName: 'ziel/a.md' }],
      });
      assert.equal(store.read(ID_A).fileName, 'ziel/a.md');
      assert.deepEqual(store.summaries().map((n) => n.id), [ID_A]);
    });

    it('still treats a copy of a note as a new note', async () => {
      await b.put('a.md', noteText(ID_A, 'A'));
      await store.scan();
      await b.put('kopie/a.md', await b.fs.read('a.md'));
      const event = await store.refresh();
      assert.deepEqual(event.removed, []);
      assert.equal(event.added.length, 1);
      assert.notEqual(event.added[0], ID_A);
      assert.equal(store.read(ID_A).fileName, 'a.md');
    });

    it('keeps the old content as a version when the note was moved and changed outside', async () => {
      await b.put('a.md', noteText(ID_A, 'A'));
      await store.scan();
      await b.put('ziel/a.md', noteText(ID_A, 'A', ' geändert'));
      await b.remove('a.md');
      assert.deepEqual(await store.refresh(), { changed: [ID_A], removed: [], added: [] });
      assert.equal((await store.listVersions(ID_A)).length, 1);
    });
  });
}

describe('Moving a note that is a symbolic link', () => {
  let root: string;
  let outside: string;
  let fs: NodeFs;
  const linksWork = process.platform !== 'win32';

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'mdnotes-move-ws-'));
    outside = await mkdtemp(path.join(tmpdir(), 'mdnotes-move-out-'));
    fs = new NodeFs(root);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  it('moves the link and keeps pointing at the same target', { skip: !linksWork }, async () => {
    const target = path.join(outside, 'ziel.md');
    await writeFile(target, noteText(ID_A, 'Ziel'));
    await mkdir(path.join(root, 'sub'));
    await mkdir(path.join(root, 'ziel'));
    await symlink(path.relative(path.join(root, 'sub'), target), path.join(root, 'sub', 'ziel.md'));
    const store = new NoteStore(fs);
    await store.scan();

    const moved = await store.move(ID_A, 'ziel');
    assert.equal(moved.fileName, 'ziel/ziel.md');
    const link = path.join(root, 'ziel', 'ziel.md');
    assert.ok((await lstat(link)).isSymbolicLink());
    assert.equal(path.resolve(path.dirname(link), await readlink(link)), target);
    assert.deepEqual(await readdir(path.join(root, 'sub')), []);
    assert.deepEqual(await readdir(outside), ['ziel.md']);
    assert.equal(await readFile(target, 'utf8'), noteText(ID_A, 'Ziel'), 'target unchanged');

    // Saving afterwards still writes through the link.
    await store.save(ID_A, '# Ziel\n\nneu');
    assert.ok((await lstat(link)).isSymbolicLink());
    assert.match(await readFile(target, 'utf8'), /neu/);
  });

  it('refuses a link that lies in a linked folder, so its relative target is never worked out from the wrong base', { skip: !linksWork }, async () => {
    await mkdir(path.join(outside, 'x'));
    await writeFile(path.join(outside, 'b.md'), noteText(ID_A, 'B'));
    await symlink(path.join(outside, 'x'), path.join(root, 'ext'), 'dir');
    // Relative to the real folder `outside/x`, not to `root/ext`.
    await symlink('../b.md', path.join(outside, 'x', 'a.md'));
    await mkdir(path.join(root, 'ziel'));
    const store = new NoteStore(fs);
    await store.scan();
    assert.equal(await fs.linkKind('ext/a.md'), 'link');
    await assert.rejects(store.move(ID_A, 'ziel'), /linked folder/);
    assert.ok((await lstat(path.join(outside, 'x', 'a.md'))).isSymbolicLink(), 'the link is still there');
    assert.equal(await readlink(path.join(outside, 'x', 'a.md')), '../b.md');
    assert.deepEqual(await readdir(path.join(root, 'ziel')), []);
  });

  it('refuses a note that lies in a linked folder, so the real file stays where it is', { skip: !linksWork }, async () => {
    await mkdir(path.join(outside, 'ordner'));
    await writeFile(path.join(outside, 'ordner', 'drin.md'), noteText(ID_A, 'Drin'));
    await symlink(path.join(outside, 'ordner'), path.join(root, 'verlinkt'));
    await mkdir(path.join(root, 'ziel'));
    const store = new NoteStore(fs);
    await store.scan();
    await assert.rejects(store.move(ID_A, 'ziel'), /linked folder/);
    assert.deepEqual(await readdir(path.join(outside, 'ordner')), ['drin.md']);
    assert.deepEqual(await readdir(path.join(root, 'ziel')), []);
    assert.equal(store.read(ID_A).fileName, 'verlinkt/drin.md');
  });
});
