import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Smoke test of the real Electron app (main process, preload, IPC, asset
 * protocol, file watcher). Runs against the build in out/.
 */

const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const CRASH_ID = '01JAB3K9ZZ4QWERTYVPASD1234';

let root: string;
let workspace: string;
let backups: string;
let app: ElectronApplication;
let page: Page;

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'mdnotes-e2e-'));
  workspace = path.join(root, 'workspace');
  const userData = path.join(root, 'profile');
  await mkdir(path.join(workspace, 'assets'), { recursive: true });
  await mkdir(userData, { recursive: true });

  const asset = `${createHash('sha256').update(PIXEL_PNG).digest('hex').slice(0, 16)}.png`;
  await writeFile(path.join(workspace, 'assets', asset), PIXEL_PNG);
  // Image, code block, task and diagram, so the editor's widgets render under the app's CSP.
  await writeFile(path.join(workspace, 'hallo.md'), `# Hallo\n\n![Pixel](assets/${asset})\n\n- [ ] Aufgabe\n\n\`\`\`js\nconst a = 1;\n\`\`\`\n\n\`\`\`mermaid\ngraph TD\n  A-->B\n\`\`\`\n`);
  // A note in a subfolder: the workspace is scanned recursively.
  await mkdir(path.join(workspace, 'projekte'));
  await writeFile(path.join(workspace, 'projekte', 'unterordner.md'), '# Im Unterordner\n');
  // A note with unsaved text left over from a "crash".
  await writeFile(path.join(workspace, 'crash.md'), `---\nid: ${CRASH_ID}\nlabels: []\ncreated: 2026-10-01T10:00:00.000Z\n---\n# Crash\n`);
  await mkdir(path.join(userData, 'recovery'));
  await writeFile(path.join(userData, 'recovery', `${CRASH_ID}.md`), '# Crash gerettet\n\nNicht gespeichert');
  backups = path.join(root, 'backups');
  await writeFile(
    path.join(userData, 'config.json'),
    // German UI regardless of the runner's OS language.
    JSON.stringify({ workspace, language: 'de', backup: { folder: backups, auto: 'off', includeHistory: true, keep: 10 } }),
  );

  app = await electron.launch({
    // --no-sandbox only for CI runners without unprivileged user namespaces.
    args: ['.', '--no-sandbox'],
    env: { ...process.env, MDNOTES_USER_DATA: userData },
  });
  page = await app.firstWindow();
  page.on('pageerror', (err) => console.error('pageerror:', err.message));
});

test.afterAll(async () => {
  await app?.close();
  await rm(root, { recursive: true, force: true });
});

const listItems = () => page.locator('#notesList ui5-li');

test('starts with the configured workspace', async () => {
  // A cold start on CI runners can take longer than the default timeout.
  // The visible path is shortened; the full path is the tooltip.
  await expect(page.locator('#workspacePath')).toHaveAttribute('title', workspace, { timeout: 20_000 });
  await expect(listItems().filter({ hasText: 'Hallo' })).toHaveCount(1);
});

test('lists a note from a subfolder with its folder', async () => {
  const item = listItems().filter({ hasText: 'Im Unterordner' });
  await expect(item).toHaveCount(1);
  await expect(item).toHaveAttribute('tooltip', 'projekte/unterordner.md');
});

test('offers unsaved text left over from a crash', async () => {
  const notice = page.locator('#noticeRegion');
  await expect(notice).toContainText('Crash gerettet');
  await notice.locator('ui5-button', { hasText: 'Wiederherstellen' }).click();
  await expect(page.locator('.cm-content')).toContainText('Nicht gespeichert');
  await expect
    .poll(async () => {
      const file = (await readdir(workspace)).find((f) => f.startsWith('crash-gerettet--') || f === 'crash.md');
      return file ? readFile(path.join(workspace, file), 'utf8') : '';
    }, { timeout: 10_000 })
    .toContain('Nicht gespeichert');
});

test('shows images through the asset protocol', async () => {
  await listItems().filter({ hasText: 'Hallo' }).click();
  const img = page.locator('img.cm-md-image');
  await expect(img).toHaveAttribute('src', /^mdnotes-asset:\/\/local\/[0-9a-f]{16}\.png$/);
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1);
});

test('renders a Mermaid diagram through the hidden frame', async () => {
  await listItems().filter({ hasText: 'Hallo' }).click();
  // Mermaid runs in mermaid.html, loaded from file:// next to the app (frame-src 'self').
  const diagram = page.locator('.cm-md-diagram img');
  await expect(diagram).toHaveAttribute('src', /^data:image\/svg\+xml/, { timeout: 15_000 });
  await expect.poll(() => diagram.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
});

test('exports a note with its image as HTML and Word document', async () => {
  await listItems().filter({ hasText: 'Hallo' }).click();
  for (const format of ['html', 'docx'] as const) {
    const target = path.join(root, `export.${format}`);
    // Replace the save dialog, which tests cannot operate.
    await app.evaluate(({ dialog }, file) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: file })) as typeof dialog.showSaveDialog;
    }, target);
    await page.locator('#exportButton').click();
    await page.locator(`#exportMenu ui5-menu-item[data-format="${format}"]`).click();
    await expect.poll(async () => (await readFile(target).catch(() => Buffer.alloc(0))).length, { timeout: 10_000 }).toBeGreaterThan(0);
    const data = await readFile(target);
    if (format === 'html') {
      expect(data.toString('utf8')).toContain('<img src="data:image/png;base64,');
    } else {
      expect(data.subarray(0, 2).toString()).toBe('PK');
      expect(data.includes(Buffer.from('word/media/image1.png'))).toBe(true);
    }
  }
});

test('keeps an existing Markdown target when the destination assets folder is a link', async () => {
  test.skip(process.platform === 'win32', 'symbolic links need extra rights on Windows');
  await listItems().filter({ hasText: 'Hallo' }).click();
  const folder = path.join(root, 'md-export');
  const outside = path.join(root, 'md-export-outside');
  await mkdir(folder);
  await mkdir(outside);
  const target = path.join(folder, 'hallo.md');
  await writeFile(target, 'original');
  // The note references an image, so the export needs `assets/` next to the target.
  await symlink(outside, path.join(folder, 'assets'), 'dir');
  await app.evaluate(({ dialog }, file) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: file })) as typeof dialog.showSaveDialog;
  }, target);
  await page.locator('#exportButton').click();
  await page.locator('#exportMenu ui5-menu-item[data-format="markdown"]').click();
  await expect(page.locator('#errorRegion')).toContainText('Der Export ist fehlgeschlagen.', { timeout: 10_000 });
  expect(await readFile(target, 'utf8')).toBe('original');
  expect(await readdir(outside)).toEqual([]);
  await page.locator('#errorRegion ui5-message-strip').evaluate((strip) => strip.remove());
});

test('creates a note on disk, saves it and renames it after its title', async () => {
  await page.locator('#newNoteButton').click();
  await expect(page.locator('.cm-content')).toBeFocused();
  await page.keyboard.type('# Aus Electron\n\nText');
  try {
    await expect
      .poll(async () => (await readdir(workspace)).find((f) => f.startsWith('aus-electron--')), { timeout: 15_000 })
      .toBeTruthy();
  } catch {
    // Diagnostics for CI, where only the error message is visible.
    const doc = await page.locator('.cm-content').innerText();
    const status = await page.locator('#saveStatus').innerText();
    const error = await page.locator('#errorRegion').innerText();
    throw new Error(`File not renamed. files=${JSON.stringify(await readdir(workspace))} doc=${JSON.stringify(doc)} status=${status} error=${error}`);
  }
  const file = (await readdir(workspace)).find((f) => f.startsWith('aus-electron--'))!;
  expect(await readFile(path.join(workspace, file), 'utf8')).toContain('# Aus Electron\n\nText');
});

test('shows the versions of a note', async () => {
  await page.locator('#versionsButton').click();
  const dialog = page.locator('ui5-dialog');
  await expect(dialog.locator('ui5-li').first()).toBeVisible();
  await dialog.locator('ui5-button', { hasText: 'Schließen' }).click();
  await expect(page.locator('ui5-dialog')).toHaveCount(0);
});

test('writes a verified backup to the backup folder', async () => {
  await page.locator('#backupItem').click();
  const dialog = page.locator('ui5-dialog');
  await dialog.locator('ui5-button', { hasText: 'Jetzt sichern' }).click();
  await expect.poll(async () => (await readdir(backups)).filter((f) => f.endsWith('.zip')).length).toBe(1);
  await expect(dialog.locator('ui5-list ui5-li')).toHaveCount(1);
  await dialog.locator('ui5-button', { hasText: 'Schließen' }).click();
});

test('stores attachments in assets/ and refuses programs', async () => {
  const result = await page.evaluate(async () => {
    const api = (window as unknown as { notesApi: import('../../src/shared/api').NotesApi }).notesApi;
    const saved = await api.saveAttachment(new TextEncoder().encode('%PDF-1.7'), 'Bericht.PDF');
    const refused = await api.saveAttachment(new TextEncoder().encode('MZ'), 'setup.exe').then(
      () => 'stored',
      () => 'refused',
    );
    // A path outside assets/ is never opened; nothing is launched in this test.
    const outside = await api.openAttachment('../hallo.md').then(
      () => 'opened',
      () => 'refused',
    );
    return { saved, refused, outside, url: api.assetUrl(saved) };
  });
  expect(result.saved).toMatch(/^assets\/[0-9a-f]{16}\.pdf$/);
  expect(result).toMatchObject({ refused: 'refused', outside: 'refused', url: null });
  expect(await readFile(path.join(workspace, result.saved), 'utf8')).toBe('%PDF-1.7');
  expect((await readdir(path.join(workspace, 'assets'))).some((f) => f.endsWith('.exe'))).toBe(false);
});

test('never opens an attachment that is a link to a file elsewhere', async () => {
  test.skip(process.platform === 'win32', 'symbolic links need extra rights on Windows');
  const outside = path.join(root, 'outside.pdf');
  await writeFile(outside, '%PDF-1.7');
  await symlink(outside, path.join(workspace, 'assets', 'abcdefabcdefabcd.pdf'));
  // Nothing is launched: the check in the main process refuses the link first.
  const result = await page.evaluate(async () => {
    const api = (window as unknown as { notesApi: import('../../src/shared/api').NotesApi }).notesApi;
    const tryIt = (p: Promise<void>) => p.then(() => 'done', () => 'refused');
    return {
      open: await tryIt(api.openAttachment('assets/abcdefabcdefabcd.pdf')),
      reveal: await tryIt(api.revealAttachment('assets/abcdefabcdefabcd.pdf')),
      missing: await tryIt(api.openAttachment('assets/0000000000000000.pdf')),
    };
  });
  expect(result).toEqual({ open: 'refused', reveal: 'refused', missing: 'refused' });
});

test('picks up files added outside the app', async () => {
  await writeFile(path.join(workspace, 'extern.md'), '# Von draußen\n');
  await expect(listItems().filter({ hasText: 'Von draußen' })).toHaveCount(1, { timeout: 10_000 });
});

test('moves notes to the trash folder', async () => {
  await listItems().filter({ hasText: 'Von draußen' }).click();
  await page.locator('#deleteButton').click();
  await expect.poll(async () => (await readdir(path.join(workspace, '.trash'))).length).toBe(1);
  expect((await readdir(workspace)).includes('extern.md')).toBe(false);
});

test('shows the subfolder in the folder tree and filters by it', async () => {
  const folder = page.locator('#folderTree ui5-tree-item[data-folder="projekte"]');
  await expect(folder).toHaveJSProperty('text', 'projekte');
  await expect(folder).toHaveJSProperty('additionalText', '1');
  // The root carries the workspace folder's name.
  await expect(page.locator('#folderTree ui5-tree-item[data-folder=""]')).toHaveJSProperty('text', path.basename(workspace));

  // On a small runner screen (Windows) the window is narrow and the library is hidden; the library button shows it.
  const libraryButton = page.locator('#libraryButton');
  if (await libraryButton.isVisible()) await libraryButton.click();
  await expect(folder).toBeVisible();
  await folder.click({ position: { x: 150, y: 12 } });
  await expect(listItems()).toHaveCount(1);
  await expect(listItems().first()).toContainText('Im Unterordner');

  // Back to all notes through the logo, which also lets the app set the layout for the window width again.
  await page.locator('#shell').getByRole('link', { name: 'mdnotes', exact: true }).click();
  await expect(listItems().filter({ hasText: 'Hallo' })).toHaveCount(1);
  await expect(listItems().filter({ hasText: 'Hallo' })).toBeVisible();
});

test('asks before moving a link or a note in a linked folder to the trash, and keeps the link target', async () => {
  test.skip(process.platform === 'win32', 'symbolic links need extra rights on Windows');
  const outside = path.join(root, 'link-targets');
  await mkdir(path.join(outside, 'ordner'), { recursive: true });
  const target = path.join(outside, 'ziel.md');
  const inLinked = path.join(outside, 'ordner', 'drin.md');
  // With front matter, so opening the notes never writes an ID into the files.
  const linkText = '---\nid: 01JAB3K9ZZ4QWERTYVPASD5601\nlabels: []\ncreated: 2026-10-01T10:00:00.000Z\n---\n# Linkziel\n';
  const linkedText = '---\nid: 01JAB3K9ZZ4QWERTYVPASD5602\nlabels: []\ncreated: 2026-10-01T10:00:00.000Z\n---\n# Im verlinkten Ordner\n';
  await writeFile(target, linkText);
  await writeFile(inLinked, linkedText);
  await symlink(target, path.join(workspace, 'link.md'));
  await symlink(path.join(outside, 'ordner'), path.join(workspace, 'verlinkt'), 'dir');
  await expect(listItems().filter({ hasText: 'Linkziel' })).toHaveCount(1, { timeout: 10_000 });
  await expect(listItems().filter({ hasText: 'Im verlinkten Ordner' })).toHaveCount(1, { timeout: 10_000 });
  const trash = path.join(workspace, '.trash');
  const trashed = async () => (await readdir(trash)).length;
  const before = await trashed();
  const dialog = page.locator('ui5-dialog');
  const no = dialog.locator('ui5-button', { hasText: /^Nein$/ });
  const unchanged = async () => {
    expect((await lstat(path.join(workspace, 'link.md'))).isSymbolicLink()).toBe(true);
    expect(await readFile(target, 'utf8')).toBe(linkText);
    expect(await trashed()).toBe(before);
  };

  // Enter on the initial focus ("No") and Escape both cancel.
  await listItems().filter({ hasText: 'Linkziel' }).click();
  await page.locator('#deleteButton').click();
  await expect(dialog).toHaveJSProperty('headerText', 'Symlink erkannt – löschen?');
  await expect(no).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await unchanged();
  await page.locator('#deleteButton').click();
  await expect(no).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await unchanged();

  // "Yes" moves only the link entry; the target stays.
  await page.locator('#deleteButton').click();
  await dialog.locator('ui5-button', { hasText: /^Ja$/ }).click();
  await expect.poll(trashed).toBe(before + 1);
  const entry = (await readdir(trash)).find((name) => name.endsWith('--link.md'))!;
  expect((await lstat(path.join(trash, entry))).isSymbolicLink()).toBe(true);
  expect(await readFile(target, 'utf8')).toBe(linkText);
  expect(await readdir(outside)).toEqual(expect.arrayContaining(['ziel.md', 'ordner']));

  // A note in a linked folder: cancelled first, then confirmed; the real file moves into the trash.
  await listItems().filter({ hasText: 'Im verlinkten Ordner' }).click();
  await page.locator('#deleteButton').click();
  await expect(dialog).toHaveJSProperty('headerText', 'Verlinkter Ordner erkannt – löschen?');
  await expect(no).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(await readFile(inLinked, 'utf8')).toBe(linkedText);
  await page.locator('#deleteButton').click();
  await dialog.locator('ui5-button', { hasText: /^Ja$/ }).click();
  await expect.poll(trashed).toBe(before + 2);
  expect(await readdir(path.join(outside, 'ordner'))).toEqual([]);
});

test('creates notes in a nested folder, refuses bad folders and restores from the trash into the folder', async () => {
  await mkdir(path.join(workspace, 'projekte', '2026'), { recursive: true });
  // Through the real IPC: the main process validates the folder.
  const created = await page.evaluate(async () => {
    const api = (window as unknown as { notesApi: import('../../src/shared/api').NotesApi }).notesApi;
    const nested = await api.createNote('projekte/2026');
    const missing = await api.createNote('gibts-nicht');
    const refused: string[] = [];
    for (const folder of ['..', '../x', '/etc', 'a\\b', '.git', 'projekte/.hidden', 'assets']) {
      refused.push(await api.createNote(folder).then(() => 'created', () => 'refused'));
    }
    return { nested: { id: nested.id, fileName: nested.fileName }, missing: missing.fileName, refused };
  });
  expect(created.nested.fileName).toMatch(/^projekte\/2026\/neue-notiz--[0-9a-z]{6}\.md$/);
  expect(await readFile(path.join(workspace, ...created.nested.fileName.split('/')), 'utf8')).toContain(`id: ${created.nested.id}`);
  // A folder that does not exist: the note goes into the root and the folder is not created.
  expect(created.missing).toMatch(/^neue-notiz--[0-9a-z]{6}\.md$/);
  expect((await readdir(workspace)).includes('gibts-nicht')).toBe(false);
  expect(created.refused).toEqual(Array(7).fill('refused'));

  // Trash and restore: the folder is part of the trash entry's name, so it survives a restart.
  const trash = path.join(workspace, '.trash');
  const roundTrip = async (id: string) =>
    page.evaluate(async (noteId) => {
      const api = (window as unknown as { notesApi: import('../../src/shared/api').NotesApi }).notesApi;
      const trashName = await api.trashNote(noteId);
      return { trashName, restored: await api.restoreFromTrash(trashName).then((n) => ({ id: n.id, fileName: n.fileName })) };
    }, id);
  const first = await roundTrip(created.nested.id);
  expect(first.trashName).toMatch(/^\d{13}@projekte%2F2026--neue-notiz--[0-9a-z]{6}\.md$/);
  expect(first.restored.fileName).toBe(created.nested.fileName);
  expect((await readdir(trash)).includes(first.trashName)).toBe(false);

  // The folder is gone when the note comes back: it lands in the root and the folder is not recreated.
  const trashName = await page.evaluate(async (noteId) => {
    const api = (window as unknown as { notesApi: import('../../src/shared/api').NotesApi }).notesApi;
    return api.trashNote(noteId);
  }, first.restored.id);
  await rm(path.join(workspace, 'projekte', '2026'), { recursive: true, force: true });
  const restored = await page.evaluate(async (name) => {
    const api = (window as unknown as { notesApi: import('../../src/shared/api').NotesApi }).notesApi;
    return (await api.restoreFromTrash(name)).fileName;
  }, trashName);
  expect(restored).toMatch(/^neue-notiz--[0-9a-z]{6}\.md$/);
  expect((await readdir(path.join(workspace, 'projekte'))).includes('2026')).toBe(false);
});

test('moves a note into another folder and back; it stays open, keeps its image and is not reported as deleted', async () => {
  const hallo = listItems().filter({ hasText: 'Hallo' });
  await hallo.click();
  const img = page.locator('img.cm-md-image');
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1);
  const before = (await readdir(workspace)).find((f) => f.startsWith('hallo'))!;
  const text = await readFile(path.join(workspace, before), 'utf8');

  const choose = async (folder: string) => {
    await page.locator('#editorMoreButton').click();
    await page.locator('#moveMenuItem').click();
    // Clicks the top row of the folder, right of the expand arrow: an expanded item's box holds its children too.
    await page.locator(`ui5-dialog ui5-tree-item[data-folder="${folder}"]`).click({ position: { x: 150, y: 12 } });
    await expect(page.locator('ui5-dialog')).toHaveCount(0);
  };

  await choose('projekte');
  await expect(hallo).toHaveAttribute('tooltip', `projekte/${before}`);
  await expect.poll(async () => (await readdir(path.join(workspace, 'projekte'))).includes(before)).toBe(true);
  expect((await readdir(workspace)).includes(before)).toBe(false);
  // The note had no ID yet, so the move writes it (like any save). The body and its relative image path are untouched.
  const moved = await readFile(path.join(workspace, 'projekte', before), 'utf8');
  expect(moved).toMatch(/^---\nid: [0-9A-Z]{26}\n/);
  expect(moved.endsWith(text)).toBe(true);
  // The watcher sees the new file and the missing one: the note must neither close nor count as deleted.
  await page.waitForTimeout(1200);
  await expect(page.locator('.cm-content')).toContainText('Aufgabe');
  await expect(hallo).toHaveCount(1);
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1);

  await choose('');
  await expect(hallo).toHaveAttribute('tooltip', before);
  expect(await readFile(path.join(workspace, before), 'utf8')).toBe(moved);
});

// Only the Electron build starts a text selection on the separator; headless Chrome does not.
// The drag goes on after the middle column has reached its minimum width, where the selection began.
test('dragging the separator between list and editor resizes the columns without selecting text', async () => {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1400, 900));
  await listItems().filter({ hasText: 'Hallo' }).click();
  await expect(page.locator('.cm-content')).toContainText('Aufgabe');
  const separator = page.locator('#fcl .ui5-fcl-separator-end');
  await expect(separator).toBeVisible();
  const editorWidth = async () => (await page.locator('.editor-column').boundingBox())!.width;
  const before = await editorWidth();
  const box = (await separator.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const selection = () => page.evaluate(() => String(document.getSelection()));

  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let step = 1; step <= 60; step++) {
    await page.mouse.move(x - step * 5, y);
    expect(await selection()).toBe('');
  }
  await page.mouse.up();

  await expect.poll(editorWidth).toBeGreaterThan(before + 50);
  expect(await selection()).toBe('');
});

test('reports no Content Security Policy violations', async () => {
  // Open the appearance menu as well, so its styles are applied once.
  await page.locator('#themeItem').click();
  await expect(page.locator('#themeMenu')).toHaveJSProperty('open', true);
  await page.keyboard.press('Escape');
  const violations = await page.evaluate(() => window.__cspViolations ?? []);
  expect(violations).toEqual([]);
});

// Last, because it reloads the window.
test('pins a note in its front matter and keeps the sort order in config.json, also after a reload', async () => {
  await listItems().filter({ hasText: 'Hallo' }).click();
  await expect(page.locator('.cm-content')).toContainText('Aufgabe');
  await page.locator('#editorMoreButton').click();
  await page.locator('#pinMenuItem').click();
  const hallo = async () => {
    const name = (await readdir(workspace)).find((f) => f.startsWith('hallo'));
    return name ? readFile(path.join(workspace, name), 'utf8') : '';
  };
  await expect.poll(hallo, { timeout: 10_000 }).toMatch(/\npinned: true\n---\n# Hallo\n\n!\[Pixel\]/);

  await page.locator('#sortButton').click();
  await page.locator('#sortMenu ui5-menu-item[data-sort="title"]').click();
  const config = path.join(root, 'profile', 'config.json');
  await expect.poll(async () => JSON.parse(await readFile(config, 'utf8')).noteSort, { timeout: 10_000 }).toBe('title');

  await page.reload();
  await expect(listItems().filter({ hasText: 'Hallo' })).toHaveAttribute('icon', 'pushpin-on', { timeout: 20_000 });
  await expect(page.locator('#sortMenu ui5-menu-item[data-sort="title"]')).toHaveJSProperty('checked', true);
  await expect(page.locator('#notesList ui5-li-group')).toHaveCount(0);
});
