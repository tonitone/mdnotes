import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

/**
 * Moving a symbolic link or a note in a linked folder to the trash asks
 * first, with "No" focused (#92). Browser mode simulates the links through
 * the mock adapter; the real file system is covered by the unit tests and
 * the Electron smoke test.
 */

type LinkKind = 'none' | 'link' | 'linkedFolder';

const listItems = (page: Page) => page.locator('#notesList ui5-li');
const dialog = (page: Page) => page.locator('ui5-dialog');
const dialogButton = (page: Page, text: string) => dialog(page).locator('ui5-button', { hasText: new RegExp(`^${text}$`) });

async function addOutsideFile(page: Page, path: string, text: string, link: LinkKind) {
  await page.evaluate(
    ([p, t, l]) =>
      (window as unknown as { __mdnotesExternalFile: (path: string, text: string, link: string) => Promise<void> }).__mdnotesExternalFile(p, t, l),
    [path, text, link],
  );
}

async function openNote(page: Page, title: string) {
  await listItems(page).filter({ hasText: title }).click();
  await expect(page.locator('.cm-content')).toContainText(title);
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(listItems(page).first()).toBeVisible();
});

test('a link is moved only after "Yes"; Enter on the initial focus, Escape and No cancel', async ({ page }) => {
  await addOutsideFile(page, 'link.md', '# Linkziel\n\nText', 'link');
  await openNote(page, 'Linkziel');
  const deleteButton = page.locator('#deleteButton');

  // By keyboard: "No" has the initial focus, so Enter cancels.
  await deleteButton.focus();
  await page.keyboard.press('Enter');
  await expect(dialog(page)).toHaveJSProperty('headerText', 'Symlink erkannt – löschen?');
  await expect(dialog(page)).toContainText('„Linkziel“ ist ein symbolischer Link.');
  await expect(dialogButton(page, 'Nein')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog(page)).toHaveCount(0);
  await expect(deleteButton).toBeFocused();
  await expect(listItems(page).filter({ hasText: 'Linkziel' })).toHaveCount(1);
  await expect(page.locator('#undoRegion ui5-button')).toHaveCount(0);

  // Escape cancels.
  await deleteButton.click();
  await expect(dialogButton(page, 'Nein')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(listItems(page).filter({ hasText: 'Linkziel' })).toHaveCount(1);

  // "No" by mouse cancels.
  await deleteButton.click();
  await dialogButton(page, 'Nein').click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(listItems(page).filter({ hasText: 'Linkziel' })).toHaveCount(1);

  // "Yes" moves the link to the trash, with the usual undo strip.
  await deleteButton.click();
  await dialogButton(page, 'Ja').click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(listItems(page).filter({ hasText: 'Linkziel' })).toHaveCount(0);
  await expect(page.locator('#undoRegion ui5-button')).toBeVisible();
  await page.locator('#trashItem').click();
  await expect(listItems(page).filter({ hasText: 'Linkziel' })).toHaveCount(1);
});

test('a note in a linked folder says that the real file moves', async ({ page }) => {
  await addOutsideFile(page, 'verlinkt/drin.md', '# Im verlinkten Ordner', 'linkedFolder');
  await openNote(page, 'Im verlinkten Ordner');
  await page.locator('#deleteButton').click();
  await expect(dialog(page)).toHaveJSProperty('headerText', 'Verlinkter Ordner erkannt – löschen?');
  await expect(dialog(page)).toContainText('verschiebt die echte Datei aus diesem Ordner in den Papierkorb des Workspace');
  await expect(dialogButton(page, 'Nein')).toBeFocused();
  await dialogButton(page, 'Ja').click();
  await expect(listItems(page).filter({ hasText: 'Im verlinkten Ordner' })).toHaveCount(0);
});

test('a plain note is moved without asking', async ({ page }) => {
  await openNote(page, 'Einkauf');
  await page.locator('#deleteButton').click();
  await expect(page.locator('#undoRegion ui5-button')).toBeVisible();
  await expect(dialog(page)).toHaveCount(0);
});
