import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

/**
 * Order and space in the library column (issue #93): "All notes" on top, then labels and folders,
 * the trash at the bottom edge. Labels take at most a third of the free height while folders are shown.
 */

async function addOutsideFile(page: Page, path: string, text: string) {
  await page.evaluate(
    ([p, t]) => (window as unknown as { __mdnotesExternalFile: (path: string, text: string) => Promise<void> }).__mdnotesExternalFile(p, t),
    [path, text],
  );
}

/** Many labels on one note and a deep, expanded folder tree, so both parts need more than the column has. */
async function fillLibrary(page: Page) {
  const labels = Array.from({ length: 40 }, (_, i) => `label-${String(i + 1).padStart(2, '0')}`);
  await addOutsideFile(page, 'viele-labels.md', `---\nlabels: [${labels.join(', ')}]\n---\n# Viele Labels\n\nText`);
  for (let i = 1; i <= 30; i++) {
    const name = `ordner-${String(i).padStart(2, '0')}`;
    await addOutsideFile(page, `${name}/notiz.md`, `# Notiz ${i}\n\nText`);
  }
  await expect(page.locator('#labelList ui5-li[data-label="label-40"]')).toHaveCount(1);
  await expect(page.locator('#folderTree ui5-tree-item[data-folder="ordner-30"]')).toHaveCount(1);
}

const box = async (page: Page, selector: string) => {
  const b = await page.locator(selector).boundingBox();
  if (!b) throw new Error(`${selector} has no box`);
  return b;
};

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#notesList ui5-li').first()).toBeVisible();
});

test('order: all notes, labels, folders, trash at the bottom edge', async ({ page }) => {
  await addOutsideFile(page, 'projekte/plan.md', '# Projektplan\n\nText');
  await expect(page.locator('#folderSection')).toBeVisible();
  const all = await box(page, '#allNotesItem');
  const labels = await box(page, '#labelList');
  const folders = await box(page, '#folderSection');
  const trash = await box(page, '#trashItem');
  const path = await box(page, '#workspacePath');
  expect(all.y).toBeLessThan(labels.y);
  expect(labels.y).toBeLessThan(folders.y);
  expect(folders.y + folders.height).toBeLessThanOrEqual(trash.y);
  // The free space lies above the trash, which sits right above the workspace path.
  expect(trash.y - (folders.y + folders.height)).toBeGreaterThan(50);
  expect(path.y - (trash.y + trash.height)).toBeLessThan(10);

  // Tab order follows the visual order.
  await page.locator('#allNotesItem').click();
  await expect(page.locator('#allNotesItem')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('#labelList ui5-li').first()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('#folderTree ui5-tree-item').first()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('#trashItem')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#notesTitle')).toHaveText('Papierkorb');
  await expect(page.locator('#trashItem')).toHaveJSProperty('navigated', true);
  await expect(page.locator('#allNotesItem')).toHaveJSProperty('navigated', false);
});

test('many labels and a long tree: folders get more room, the trash stays visible', async ({ page }) => {
  await fillLibrary(page);
  await expect(page.locator('#trashItem')).toBeInViewport({ ratio: 1 });
  const labels = await box(page, '.label-section');
  const folders = await box(page, '#folderSection');
  const sections = await box(page, '.library-sections');
  expect(folders.height).toBeGreaterThan(labels.height);
  expect(labels.height).toBeLessThanOrEqual(sections.height / 3 + 2);
  // Both parts scroll on their own.
  for (const selector of ['.label-section', '#folderSection']) {
    const scrolls = await page.locator(selector).evaluate((e) => e.scrollHeight > e.clientHeight);
    expect(scrolls, selector).toBe(true);
  }
});

test('without folders the labels may use the whole free height', async ({ page }) => {
  const labels = Array.from({ length: 40 }, (_, i) => `label-${String(i + 1).padStart(2, '0')}`);
  await addOutsideFile(page, 'viele-labels.md', `---\nlabels: [${labels.join(', ')}]\n---\n# Viele Labels\n\nText`);
  await expect(page.locator('#labelList ui5-li[data-label="label-40"]')).toHaveCount(1);
  await expect(page.locator('#folderSection')).toBeHidden();
  await expect(page.locator('#trashItem')).toBeInViewport({ ratio: 1 });
  const labelBox = await box(page, '.label-section');
  const sections = await box(page, '.library-sections');
  expect(labelBox.height).toBeGreaterThan(sections.height * 0.9);
});
