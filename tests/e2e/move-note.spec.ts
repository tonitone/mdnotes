import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

/**
 * Moving a note into another folder (issue #88): "Move to …" in the editor's
 * more menu and in the list's context menu opens a dialog with the folders.
 * Browser mode adds folders through the mock adapter, as if another program
 * had created the files.
 */

const listItems = (page: Page) => page.locator('#notesList ui5-li');
const item = (page: Page, title: string) => listItems(page).filter({ hasText: title }).first();
const editor = (page: Page) => page.locator('.cm-content');
const dialog = (page: Page) => page.locator('ui5-dialog');
const target = (page: Page, folder: string) => dialog(page).locator(`ui5-tree-item[data-folder="${folder}"]`);

/** 1×1 red PNG. */
const PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function addOutsideFile(page: Page, path: string, text: string) {
  await page.evaluate(
    ([p, t]) => (window as unknown as { __mdnotesExternalFile: (path: string, text: string) => Promise<void> }).__mdnotesExternalFile(p, t),
    [path, text],
  );
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(listItems(page).first()).toBeVisible();
  await addOutsideFile(page, 'archiv/alt.md', '# Alte Notiz\n\nErledigt');
  await addOutsideFile(page, 'projekte/2026/plan.md', '# Quartalsplan\n\nZiele');
  await expect(listItems(page).filter({ hasText: 'Quartalsplan' })).toHaveCount(1);
});

test('move from the editor menu: the note stays open and shows its new folder', async ({ page }) => {
  await item(page, 'Einkauf').click();
  await expect(editor(page)).toBeVisible();
  const fileName = (await item(page, 'Einkauf').getAttribute('tooltip'))!;
  expect(fileName).not.toContain('/');

  await page.locator('#editorMoreButton').click();
  await page.locator('#moveMenuItem').click();
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page)).toHaveAttribute('header-text', 'Notiz verschieben');
  // Only existing folders are offered, the current one (the root) says so.
  await expect(dialog(page).locator('ui5-tree-item')).toHaveCount(4);
  await expect(target(page, '')).toHaveJSProperty('additionalText', 'aktueller Ordner');
  await target(page, 'archiv').click();
  await expect(dialog(page)).toHaveCount(0);

  await expect(page.locator('#announcer')).toHaveText(/„Einkauf“ nach archiv verschoben\./);
  await expect(item(page, 'Einkauf')).toHaveAttribute('tooltip', `archiv/${fileName}`);
  await expect(item(page, 'Einkauf')).toHaveAttribute('navigated', '');
  // Still open and editable, and the next save goes to the new place.
  await expect(editor(page)).toContainText('Einkauf');
  await editor(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(' mehr');
  await expect(item(page, 'Einkauf')).toHaveAttribute('tooltip', `archiv/${fileName}`);
  await expect(listItems(page).filter({ hasText: 'Einkauf' })).toHaveCount(1);
});

test('move from the context menu with the keyboard only', async ({ page }) => {
  await item(page, 'Einkauf').click();
  await page.keyboard.press('Shift+F10');
  await expect(page.locator('#noteContextMenu')).toHaveJSProperty('open', true);
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('#contextMoveItem')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog(page)).toBeVisible();
  // The focus starts on the current folder; the arrow keys walk the tree.
  await expect(target(page, '')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(target(page, 'archiv')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog(page)).toHaveCount(0);
  await expect(item(page, 'Einkauf')).toHaveAttribute('tooltip', /^archiv\//);
  await expect(item(page, 'Einkauf')).toBeFocused();
});

test('Escape and the current folder change nothing', async ({ page }) => {
  await item(page, 'Einkauf').click();
  const before = await item(page, 'Einkauf').getAttribute('tooltip');
  await page.locator('#editorMoreButton').click();
  await page.locator('#moveMenuItem').click();
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(item(page, 'Einkauf')).toHaveAttribute('tooltip', before!);

  await page.locator('#editorMoreButton').click();
  await page.locator('#moveMenuItem').click();
  await expect(dialog(page)).toBeVisible();
  await target(page, '').click({ position: { x: 150, y: 12 } });
  await expect(dialog(page)).toHaveCount(0);
  await expect(item(page, 'Einkauf')).toHaveAttribute('tooltip', before!);
});

test('a taken file name in the target folder gets a counter, nothing is overwritten', async ({ page }) => {
  const fileName = (await item(page, 'Einkauf').getAttribute('tooltip'))!;
  await addOutsideFile(page, `archiv/${fileName}`, '# Andere Notiz\n\nBleibt');
  await item(page, 'Einkauf').click();
  await page.locator('#editorMoreButton').click();
  await page.locator('#moveMenuItem').click();
  await target(page, 'archiv').click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(item(page, 'Einkauf')).toHaveAttribute('tooltip', `archiv/${fileName.replace(/\.md$/, '-2.md')}`);
  await expect(item(page, 'Andere Notiz')).toHaveAttribute('tooltip', `archiv/${fileName}`);
  await expect(item(page, 'Andere Notiz')).toContainText('Bleibt');
});

test('a nested folder can be chosen, and the note can go back to the root', async ({ page }) => {
  await item(page, 'Einkauf').click();
  await page.locator('#editorMoreButton').click();
  await page.locator('#moveMenuItem').click();
  await target(page, 'projekte/2026').click();
  await expect(item(page, 'Einkauf')).toHaveAttribute('tooltip', /^projekte\/2026\//);

  await page.locator('#editorMoreButton').click();
  await page.locator('#moveMenuItem').click();
  await expect(target(page, 'projekte/2026')).toHaveJSProperty('additionalText', 'aktueller Ordner');
  await target(page, '').click({ position: { x: 150, y: 12 } });
  await expect(item(page, 'Einkauf')).not.toHaveAttribute('tooltip', /\//);
});

test('an image still renders after the note moved deeper', async ({ page }) => {
  await page.locator('#newNoteButton').click();
  await expect(editor(page)).toBeFocused();
  await page.keyboard.type('# Bild');
  await page.keyboard.press('Enter');
  await page.evaluate((base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], 'pixel.png', { type: 'image/png' }));
    document.querySelector('.cm-content')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, PIXEL_PNG);
  const altInput = page.locator('ui5-dialog ui5-input input');
  await altInput.fill('Roter Punkt');
  await altInput.press('Enter');
  await expect(dialog(page)).toHaveCount(0);
  await page.keyboard.press('Control+Home');
  const image = page.locator('img.cm-md-image');
  await expect(image).toHaveAttribute('src', /^blob:/);

  await page.locator('#editorMoreButton').click();
  await page.locator('#moveMenuItem').click();
  await target(page, 'projekte/2026').click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(item(page, 'Bild')).toHaveAttribute('tooltip', /^projekte\/2026\//);

  // The path in the note stays `assets/…`: the app resolves it from the workspace root, wherever the note is.
  await expect(image).toHaveAttribute('src', /^blob:/);
  expect(await image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  // Also after opening the note again from the list (the editor is rebuilt from the saved text).
  await item(page, 'Einkauf').click();
  await item(page, 'Bild').click();
  await editor(page).click();
  await page.keyboard.press('Control+Home');
  await expect(image).toHaveAttribute('src', /^blob:/);
  expect(await image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
});
