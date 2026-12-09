import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NodeFs } from '../../src/main/node-fs';
import { MemoryFs, type FsPort } from '../../src/shared/fs-port';
import { parseNote } from '../../src/shared/note';
import { NoteStore } from '../../src/shared/note-store';
import { FILE_NAME_LIMIT_BYTES, TRASH_NAME_MAX_BYTES, TRASH_NAME_PATTERN, folderForHash, folderHash, parseTrashName, trashNameFor } from '../../src/shared/trash-name';
import { isNoteFolder } from '../../src/shared/workspace-path';

const ID_A = '01JAB3K9ZZ4QWERTYVPASD0001';
/** 25 CJK characters: 75 bytes on disk, but 225 bytes percent-encoded, so too long for a trash entry name. */
const LONG = '日'.repeat(25);
const noteText = (id: string, title: string) => `---\nid: ${id}\nlabels: []\ncreated: 2026-01-01T00:00:00.000Z\n---\n# ${title}`;

interface Backend {
  fs: FsPort;
  /** Puts a file into the workspace as if it came from outside the app. */
  put: (rel: string, text: string) => Promise<void>;
  /** Creates an empty folder. */
  mkdir: (rel: string) => Promise<void>;
  /** Deletes a folder with everything in it, as another program would. */
  removeFolder: (rel: string) => Promise<void>;
  /** Names of all files in the workspace, recursively, without the trash. */
  listAll: () => Promise<string[]>;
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
        removeFolder: async (rel) => fs.removeExternalFolder(rel),
        listAll: () => fs.list(),
        cleanup: async () => {},
      };
    },
  },
  {
    name: 'NodeFs',
    setup: async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'mdnotes-folder-'));
      const fs = new NodeFs(dir);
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
        removeFolder: (rel) => rm(path.join(dir, ...rel.split('/')), { recursive: true, force: true }),
        listAll: () => fs.list(),
        cleanup: () => rm(dir, { recursive: true, force: true }),
      };
    },
  },
];

for (const backend of backends) {
  describe(`Creating and restoring notes in folders with ${backend.name}`, () => {
    let b: Backend;
    let store: NoteStore;

    beforeEach(async () => {
      b = await backend.setup();
      store = new NoteStore(b.fs);
    });
    afterEach(() => b.cleanup());

    it('creates a note in an existing folder', async () => {
      await b.put('projekte/2026/plan.md', '# Plan');
      await store.scan();
      const note = await store.create(new Date(), 'projekte/2026');
      assert.match(note.fileName, /^projekte\/2026\/neue-notiz--[0-9a-z]{6}\.md$/);
      assert.equal(parseNote(await b.fs.read(note.fileName)).meta.id, note.id);
      assert.equal(store.read(note.id).fileName, note.fileName);
      // The note stays in its folder when it is renamed after its title.
      await store.save(note.id, '# Ziele');
      assert.match((await store.finalize(note.id)).fileName, /^projekte\/2026\/ziele--[0-9a-z]{6}\.md$/);
    });

    it('creates a note in an empty folder', async () => {
      await b.mkdir('leer');
      await store.scan();
      const note = await store.create(new Date(), 'leer');
      assert.match(note.fileName, /^leer\/neue-notiz--[0-9a-z]{6}\.md$/);
    });

    it('creates in the root for no folder and for the empty folder', async () => {
      await b.put('projekte/plan.md', '# Plan');
      await store.scan();
      assert.ok(!(await store.create()).fileName.includes('/'));
      assert.ok(!(await store.create(new Date(), '')).fileName.includes('/'));
    });

    it('creates in the root when the folder is gone, and does not create the folder', async () => {
      await b.put('projekte/plan.md', '# Plan');
      await store.scan();
      await b.removeFolder('projekte');
      const note = await store.create(new Date(), 'projekte');
      assert.match(note.fileName, /^neue-notiz--[0-9a-z]{6}\.md$/);
      assert.equal(await b.fs.folderExists('projekte'), false);
      assert.deepEqual(await b.listAll(), [note.fileName]);
    });

    it('creates in the root for a folder that never existed, also a nested one', async () => {
      await store.scan();
      for (const folder of ['nirgends', 'a/b/c']) {
        const note = await store.create(new Date(), folder);
        assert.ok(!note.fileName.includes('/'), folder);
        assert.equal(await b.fs.folderExists(folder.split('/')[0]), false);
      }
    });

    it('refuses folders that are malformed or outside the scanned workspace', async () => {
      await b.put('projekte/plan.md', '# Plan');
      await store.scan();
      const deep = Array.from({ length: 11 }, (_, i) => `f${i}`).join('/');
      const refused = [
        '..',
        '../projekte',
        'projekte/../..',
        'projekte/..',
        '/projekte',
        'projekte/',
        'projekte//2026',
        './projekte',
        'projekte\\2026',
        'C:/projekte',
        'projekte\0x',
        '.git',
        'projekte/.hidden',
        'node_modules',
        'projekte/node_modules',
        'assets',
        deep,
      ];
      for (const folder of refused) {
        await assert.rejects(store.create(new Date(), folder), /Invalid folder/, JSON.stringify(folder));
      }
      assert.deepEqual(await b.listAll(), ['projekte/plan.md'], 'nothing was written');
      assert.equal(store.summaries().length, 1);
    });

    it('does not create a missing folder when writing, and fails with ENOENT', async () => {
      await b.put('a.md', noteText(ID_A, 'A'));
      await b.fs.moveToTrash('a.md', '1700000000000--a.md');
      await b.put('b.md', '# B');
      await assert.rejects(b.fs.create('nirgends/x.md', 'x'), { code: 'ENOENT' });
      await assert.rejects(b.fs.writeAtomic('nirgends/x.md', 'x'), { code: 'ENOENT' });
      await assert.rejects(b.fs.rename('b.md', 'nirgends/b.md'), { code: 'ENOENT' });
      await assert.rejects(b.fs.restoreFromTrash('1700000000000--a.md', 'nirgends/a.md'), { code: 'ENOENT' });
      assert.equal(await b.fs.folderExists('nirgends'), false);
      assert.deepEqual(await b.listAll(), ['b.md']);
      assert.deepEqual(await b.fs.listTrash(), ['1700000000000--a.md']);
    });

    it('allows a folder named assets below the root', async () => {
      await b.put('projekte/assets/bild-notiz.md', '# Bild');
      await store.scan();
      const note = await store.create(new Date(), 'projekte/assets');
      assert.match(note.fileName, /^projekte\/assets\/neue-notiz--/);
    });

    it('remembers the folder in the trash and restores the note there', async () => {
      await b.put('projekte/2026/plan.md', noteText(ID_A, 'Plan'));
      await store.scan();
      const trashName = await store.trash(ID_A, new Date(1_700_000_000_000));
      assert.equal(trashName, '1700000000000@projekte%2F2026--plan.md');
      assert.deepEqual(await b.fs.listTrash(), [trashName]);
      assert.deepEqual((await store.listTrash()).map((e) => e.title), ['Plan']);

      const restored = await store.restore(trashName);
      assert.equal(restored.fileName, 'projekte/2026/plan.md');
      assert.equal(restored.id, ID_A);
      assert.equal(parseNote(await b.fs.read(restored.fileName)).meta.id, ID_A);
      assert.deepEqual(await b.fs.listTrash(), []);
    });

    it('still finds the folder after a restart, because the folder is part of the trash entry', async () => {
      await b.put('projekte/plan.md', noteText(ID_A, 'Plan'));
      await store.scan();
      await store.trash(ID_A);
      const fresh = new NoteStore(b.fs);
      await fresh.scan();
      const [entry] = await fresh.listTrash();
      assert.equal((await fresh.restore(entry.trashName)).fileName, 'projekte/plan.md');
    });

    it('restores a note from the root into the root', async () => {
      await b.put('plan.md', noteText(ID_A, 'Plan'));
      await store.scan();
      const trashName = await store.trash(ID_A, new Date(1_700_000_000_000));
      assert.equal(trashName, '1700000000000--plan.md');
      assert.equal((await store.restore(trashName)).fileName, 'plan.md');
    });

    it('restores an emptied folder\'s note into that folder, which still exists', async () => {
      await b.put('projekte/plan.md', noteText(ID_A, 'Plan'));
      await store.scan();
      const trashName = await store.trash(ID_A);
      assert.deepEqual(await b.listAll(), [], 'the folder holds no notes now');
      assert.equal((await store.restore(trashName)).fileName, 'projekte/plan.md');
    });

    it('restores into the root when the folder is gone, and does not recreate it', async () => {
      await b.put('projekte/2026/plan.md', noteText(ID_A, 'Plan'));
      await store.scan();
      const trashName = await store.trash(ID_A);
      await b.removeFolder('projekte');
      const restored = await store.restore(trashName);
      assert.equal(restored.fileName, 'plan.md');
      assert.equal(await b.fs.folderExists('projekte'), false);
      assert.deepEqual(await b.listAll(), ['plan.md']);
    });

    it('restores into the root when only a deeper folder is gone', async () => {
      await b.put('projekte/2026/plan.md', noteText(ID_A, 'Plan'));
      await store.scan();
      const trashName = await store.trash(ID_A);
      await b.removeFolder('projekte/2026');
      assert.equal((await store.restore(trashName)).fileName, 'plan.md');
      assert.equal(await b.fs.folderExists('projekte/2026'), false);
    });

    it('never overwrites a file that took the place of the trashed note', async () => {
      await b.put('projekte/plan.md', noteText(ID_A, 'Plan'));
      await store.scan();
      const trashName = await store.trash(ID_A);
      await b.put('projekte/plan.md', '# Anderer Inhalt');
      const restored = await store.restore(trashName);
      assert.equal(restored.fileName, 'projekte/plan-2.md');
      assert.equal(await b.fs.read('projekte/plan.md'), '# Anderer Inhalt');
    });

    it('keeps folder names with spaces, dashes, umlauts and brackets', async () => {
      const folder = 'Büro - 2026/Q1 (neu) @home';
      await b.put(`${folder}/plan.md`, noteText(ID_A, 'Plan'));
      await store.scan();
      const trashName = await store.trash(ID_A, new Date(1_700_000_000_000));
      assert.match(trashName, TRASH_NAME_PATTERN);
      assert.equal(parseTrashName(trashName)?.folder, folder);
      assert.deepEqual(await b.fs.listTrash(), [trashName]);
      assert.equal((await store.restore(trashName)).fileName, `${folder}/plan.md`);
    });

    it('remembers a folder too long for the entry name by its hash and restores the note there', async () => {
      await b.put(`${LONG}/plan.md`, noteText(ID_A, 'Plan'));
      await store.scan();
      const trashName = await store.trash(ID_A, new Date(1_700_000_000_000));
      assert.equal(trashName, `1700000000000#${await folderHash(LONG)}--plan.md`);
      assert.match(trashName, /^\d{13}#[0-9a-f]{12}--plan\.md$/);
      assert.match(trashName, TRASH_NAME_PATTERN);
      assert.deepEqual(await b.listAll(), [], 'the folder is empty now and still counts');
      // A fresh store finds it again, as after a restart.
      const fresh = new NoteStore(b.fs);
      await fresh.scan();
      const [entry] = await fresh.listTrash();
      assert.equal(entry.trashName, trashName);
      const restored = await fresh.restore(trashName);
      assert.equal(restored.fileName, `${LONG}/plan.md`);
      assert.equal(restored.id, ID_A);
    });

    it('restores a note from a long folder into the root when that folder is gone', async () => {
      await b.put(`${LONG}/plan.md`, noteText(ID_A, 'Plan'));
      await store.scan();
      const trashName = await store.trash(ID_A);
      await b.removeFolder(LONG);
      assert.equal((await store.restore(trashName)).fileName, 'plan.md');
      assert.equal(await b.fs.folderExists(LONG), false);
    });

    it('picks the right folder among others for a long folder name', async () => {
      await b.put(`${LONG}/plan.md`, noteText(ID_A, 'Plan'));
      await b.put(`${LONG}x/anderes.md`, '# Anderes');
      await b.put(`${LONG}/${LONG}/tief.md`, '# Tief');
      await store.scan();
      const trashName = await store.trash(ID_A);
      assert.equal((await store.restore(trashName)).fileName, `${LONG}/plan.md`);
    });

    it('still trashes a note whose file name leaves no room for the folder hash, and restores it into the root', async () => {
      // 230 bytes: the plain entry name has 245 bytes, the hashed one would have 258 (over the 255-byte limit).
      const fileName = `${'n'.repeat(227)}.md`;
      await b.put(`projekte/${fileName}`, noteText(ID_A, 'Lang'));
      await store.scan();
      const trashName = await store.trash(ID_A, new Date(1_700_000_000_000));
      assert.equal(trashName, `1700000000000--${fileName}`);
      assert.deepEqual(await b.fs.listTrash(), [trashName]);
      const fresh = new NoteStore(b.fs);
      await fresh.scan();
      const restored = await fresh.restore(trashName);
      assert.equal(restored.fileName, fileName);
      assert.equal(restored.id, ID_A);
    });

    it('keeps the folder hash for the longest file name it fits with', async () => {
      // 227 bytes: the hashed entry name has exactly 255 bytes.
      const fileName = `${'n'.repeat(224)}.md`;
      await b.put(`projekte/${fileName}`, noteText(ID_A, 'Lang'));
      await store.scan();
      const trashName = await store.trash(ID_A, new Date(1_700_000_000_000));
      assert.equal(new TextEncoder().encode(trashName).length, FILE_NAME_LIMIT_BYTES);
      assert.equal(parseTrashName(trashName)?.folderHash, await folderHash('projekte'));
      const fresh = new NoteStore(b.fs);
      await fresh.scan();
      assert.equal((await fresh.restore(trashName)).fileName, `projekte/${fileName}`);
    });

    it('lists the folders of the workspace, empty ones included, without hidden ones', async () => {
      await b.put('a/b/n.md', '# N');
      await b.mkdir('leer');
      await b.put('.git/x.md', '# X');
      await b.put('assets/y.md', '# Y');
      assert.deepEqual((await b.fs.listFolders()).sort(), ['a', 'a/b', 'leer']);
    });

    it('purges an entry that carries a folder', async () => {
      await b.put('a/alt.md', noteText(ID_A, 'Alt'));
      await store.scan();
      await store.trash(ID_A, new Date(Date.UTC(2026, 0, 1)));
      assert.equal(await store.purgeTrash(1000, new Date(Date.UTC(2026, 6, 1))), 1);
      assert.deepEqual(await b.fs.listTrash(), []);
    });

    it('restores an entry with a hand-made folder into the root', async () => {
      await b.put('plan.md', noteText(ID_A, 'Plan'));
      await store.scan();
      // A sync tool or a user renamed the entry so that its folder points outside the workspace.
      const hacked = '1700000000000@..%2F..--plan.md';
      await b.fs.moveToTrash('plan.md', hacked);
      assert.equal((await store.restore(hacked)).fileName, 'plan.md');
    });
  });
}

describe('trash entry names', () => {
  it('keeps the old format for the root and names the folder otherwise', async () => {
    assert.equal(await trashNameFor(1_700_000_000_000, 'plan--abc123.md'), '1700000000000--plan--abc123.md');
    assert.equal(await trashNameFor(1_700_000_000_000, 'plan--abc123.md', 'a/b'), '1700000000000@a%2Fb--plan--abc123.md');
  });

  it('reads old and new names', () => {
    assert.deepEqual(parseTrashName('1700000000000--plan--abc123.md'), {
      trashedAt: 1_700_000_000_000,
      folder: '',
      fileName: 'plan--abc123.md',
    });
    assert.deepEqual(parseTrashName('1700000000000@a%2Fb%2D%2Dc--plan--abc123.md'), {
      trashedAt: 1_700_000_000_000,
      folder: 'a/b--c',
      fileName: 'plan--abc123.md',
    });
    assert.equal(parseTrashName('plan.md'), null);
    assert.equal(parseTrashName('1700000000000@a--plan.txt'), null);
  });

  it('round-trips awkward folder names', async () => {
    for (const folder of ['a', 'a/b', 'x--y', 'a@b', '100%', 'Büro/Ärger', '日本語/メモ', "it's/(1)/!*", 'a b/c.d/~e_f']) {
      const name = await trashNameFor(1_700_000_000_000, 'n.md', folder);
      assert.match(name, TRASH_NAME_PATTERN, folder);
      assert.match(name, /^[A-Za-z0-9_.~%@-]+$/, 'only characters that are safe in file names, plus the file name');
      assert.equal(parseTrashName(name)?.folder, folder, folder);
    }
  });

  it('stores a folder that would make the name too long as a hash', async () => {
    const folder = Array.from({ length: 8 }, () => 'x'.repeat(30)).join('/');
    const name = await trashNameFor(1_700_000_000_000, 'plan--abc123.md', folder);
    assert.equal(name, `1700000000000#${await folderHash(folder)}--plan--abc123.md`);
    assert.ok(new TextEncoder().encode(name).length <= TRASH_NAME_MAX_BYTES);
    assert.deepEqual(parseTrashName(name), {
      trashedAt: 1_700_000_000_000,
      folder: '',
      folderHash: await folderHash(folder),
      fileName: 'plan--abc123.md',
    });
    const fits = await trashNameFor(1_700_000_000_000, 'plan--abc123.md', 'x'.repeat(40));
    assert.ok(new TextEncoder().encode(fits).length <= TRASH_NAME_MAX_BYTES);
    assert.equal(parseTrashName(fits)?.folder, 'x'.repeat(40));
  });

  it('never returns a hashed name over the file name limit', async () => {
    for (const length of [200, 227, 228, 240]) {
      const fileName = `${'n'.repeat(length - 3)}.md`;
      const name = await trashNameFor(1_700_000_000_000, fileName, 'a/b');
      const bytes = new TextEncoder().encode(name).length;
      if (parseTrashName(name)?.folderHash) assert.ok(bytes <= FILE_NAME_LIMIT_BYTES, `${length}: ${bytes}`);
      else assert.equal(name, `1700000000000--${fileName}`, `${length}: plain root name`);
    }
    assert.ok(parseTrashName(await trashNameFor(1_700_000_000_000, `${'n'.repeat(224)}.md`, 'a/b'))?.folderHash);
    assert.equal(parseTrashName(await trashNameFor(1_700_000_000_000, `${'n'.repeat(225)}.md`, 'a/b'))?.folderHash, undefined);
  });

  it('hashes the folder path with SHA-256, 12 hex characters', async () => {
    // echo -n a/b | sha256sum
    assert.equal(await folderHash('a/b'), 'c14cddc033f6');
  });

  it('resolves a hash only to exactly one existing folder', async () => {
    const folders = ['a', 'a/b', 'c'];
    assert.equal(await folderForHash(await folderHash('a/b'), folders), 'a/b');
    assert.equal(await folderForHash(await folderHash('gone'), folders), '');
    // Two folders with the same hash: never guess.
    assert.equal(await folderForHash('abc', folders, async (f) => (f === 'a' || f === 'c' ? 'abc' : 'other')), '');
    assert.equal(await folderForHash('abc', ['a', 'a'], async () => 'abc'), 'a', 'the same folder listed twice is one folder');
    // Folders that are not valid note folders never match.
    assert.equal(await folderForHash('abc', ['..', '.git'], async () => 'abc'), '');
  });

  it('ignores folders that are malformed or not scanned', () => {
    for (const encoded of ['..', '%2E%2E%2Fx', '%2Fabs', 'a%5Cb', 'a%00b', '%ZZ', '.git', 'a%2F.hidden', 'a%2F%2Fb']) {
      assert.equal(parseTrashName(`1700000000000@${encoded}--plan.md`)?.folder, '', encoded);
    }
  });

  it('accepts over IPC only names without path separators', () => {
    assert.ok(TRASH_NAME_PATTERN.test('1700000000000--plan.md'));
    assert.ok(TRASH_NAME_PATTERN.test('1700000000000@a%2Fb--plan.md'));
    for (const bad of ['../1700000000000--plan.md', '1700000000000@a/b--plan.md', '1700000000000@a\\b--plan.md', '1700000000000@--plan.md', 'x--plan.md']) {
      assert.ok(!TRASH_NAME_PATTERN.test(bad), bad);
    }
  });
});

describe('isNoteFolder', () => {
  it('accepts the root and scanned folders only', () => {
    for (const ok of ['', 'a', 'a/b', 'projekte/assets', 'Büro 2026']) assert.ok(isNoteFolder(ok), ok);
    for (const bad of ['.', '..', 'a/..', '/a', 'a/', 'a\\b', '.git', 'a/.b', 'assets', 'node_modules']) assert.ok(!isNoteFolder(bad), bad);
  });
});
