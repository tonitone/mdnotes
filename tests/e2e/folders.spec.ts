import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

/**
 * The folder tree in the library column (issue #86): it appears once a
 * subfolder holds a note, and choosing a folder lists the notes directly in it.
 * Browser mode adds nested notes through the mock adapter, as if another
 * program had created the files.
 */

const listItems = (page: Page) => page.locator('#notesList ui5-li');
const editor = (page: Page) => page.locator('.cm-content');
const section = (page: Page) => page.locator('#folderSection');
const folder = (page: Page, path: string) => page.locator(`#folderTree ui5-tree-item[data-folder="${path}"]`);

/**
 * Clicks a folder's own row. An expanded item's box also holds its children,
 * so the click goes to the top of the box, right of the expand arrow.
 */
async function choose(page: Page, path: string) {
  await folder(page, path).click({ position: { x: 150, y: 12 } });
}

async function addOutsideFile(page: Page, path: string, text: string) {
  await page.evaluate(
    ([p, t]) => (window as unknown as { __mdnotesExternalFile: (path: string, text: string) => Promise<void> }).__mdnotesExternalFile(p, t),
    [path, text],
  );
}

/** Three nested notes next to the three demo notes in the root. */
async function addNestedNotes(page: Page) {
  await addOutsideFile(page, 'projekte/plan.md', '# Projektplan\n\nMeilensteine');
  await addOutsideFile(page, 'projekte/2026/ziele.md', '# Quartalsziele\n\nZiele festhalten');
  await addOutsideFile(page, 'archiv/alt.md', '# Alte Notiz\n\nErledigt');
  await expect(folder(page, 'archiv')).toHaveCount(1);
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(listItems(page).first()).toBeVisible();
});

test('a flat workspace shows no folder section', async ({ page }) => {
  await expect(section(page)).toBeHidden();
  await expect(page.locator('#folderTree ui5-tree-item')).toHaveCount(0);
});

test('the tree shows the folders with their own note counts', async ({ page }) => {
  await addNestedNotes(page);
  await expect(section(page)).toBeVisible();
  // The root carries the workspace name and is expanded; deeper folders start collapsed.
  await expect(folder(page, '')).toHaveJSProperty('text', 'Demo-Workspace (Browser-Modus)');
  await expect(folder(page, '')).toHaveJSProperty('expanded', true);
  await expect(folder(page, '')).toHaveJSProperty('additionalText', '3');
  await expect(folder(page, 'projekte')).toHaveJSProperty('additionalText', '1');
  await expect(folder(page, 'projekte')).toHaveJSProperty('expanded', false);
  await expect(folder(page, 'projekte/2026')).toHaveJSProperty('additionalText', '1');
  // Sorted by name.
  const order = await page.locator('#folderTree ui5-tree-item[data-folder=""] > ui5-tree-item').evaluateAll((items) =>
    items.map((item) => (item as HTMLElement).dataset.folder),
  );
  expect(order).toEqual(['archiv', 'projekte']);
});

test('choosing a folder lists only the notes directly in it, without the folder prefix', async ({ page }) => {
  await addNestedNotes(page);
  await choose(page, 'projekte');
  await expect(folder(page, 'projekte')).toHaveJSProperty('navigated', true);
  await expect(page.locator('#allNotesItem')).toHaveJSProperty('navigated', false);
  await expect(page.locator('#notesTitle')).toHaveText('projekte');
  await expect(listItems(page)).toHaveCount(1);
  await expect(listItems(page).first()).toContainText('Projektplan');
  await expect(listItems(page).first()).toHaveAttribute('description', 'Meilensteine');

  // The root lists the root notes only.
  await choose(page, '');
  await expect(page.locator('#notesTitle')).toHaveText('Demo-Workspace (Browser-Modus)');
  await expect(listItems(page)).toHaveCount(3);
  await expect(listItems(page).filter({ hasText: 'Projektplan' })).toHaveCount(0);

  // "All notes" is still the recursive overview, with the prefix.
  await page.locator('#allNotesItem').click();
  await expect(listItems(page)).toHaveCount(6);
  await expect(listItems(page).filter({ hasText: 'Projektplan' })).toHaveAttribute('description', 'projekte · Meilensteine');
});

test('search applies to the chosen folder and keeps the prefix', async ({ page }) => {
  await addNestedNotes(page);
  await addOutsideFile(page, 'archiv/ziele-alt.md', '# Alte Ziele\n\nZiele von früher');
  await choose(page, 'archiv');
  await page.locator('#searchInput input').fill('Ziele');
  await expect(listItems(page)).toHaveCount(1);
  await expect(listItems(page).first()).toContainText('Alte Ziele');
  await expect(listItems(page).first()).toHaveAttribute('description', /^archiv · /);
});

test('keyboard: arrows move, Right expands, Enter chooses', async ({ page }) => {
  await addNestedNotes(page);
  await choose(page, 'archiv');
  await expect(page.locator('#notesTitle')).toHaveText('archiv');
  // Focus is still on "archiv"; the next item is "projekte".
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowRight');
  await expect(folder(page, 'projekte')).toHaveJSProperty('expanded', true);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.locator('#notesTitle')).toHaveText('2026');
  await expect(listItems(page)).toHaveCount(1);
  await expect(listItems(page).first()).toContainText('Quartalsziele');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expect(folder(page, 'projekte')).toHaveJSProperty('expanded', false);
});

test('the expanded state survives a change of the notes', async ({ page }) => {
  await addNestedNotes(page);
  await choose(page, 'projekte');
  await page.keyboard.press('ArrowRight');
  await expect(folder(page, 'projekte')).toHaveJSProperty('expanded', true);
  await addOutsideFile(page, 'projekte/2026/mehr.md', '# Mehr\n\nText');
  await expect(folder(page, 'projekte/2026')).toHaveJSProperty('additionalText', '2');
  await expect(folder(page, 'projekte')).toHaveJSProperty('expanded', true);
});

test('creating and trashing notes update the counts; an emptied folder falls back to all notes', async ({ page }) => {
  await addNestedNotes(page);
  await choose(page, '');
  // New notes are created in the root and the view switches to all notes.
  await page.locator('#newNoteButton').click();
  await expect(page.locator('#allNotesItem')).toHaveJSProperty('navigated', true);
  await expect(folder(page, '')).toHaveJSProperty('additionalText', '4');

  await choose(page, 'archiv');
  await listItems(page).filter({ hasText: 'Alte Notiz' }).click();
  await expect(editor(page)).toContainText('Erledigt');
  await page.locator('#deleteButton').click();
  await expect(folder(page, 'archiv')).toHaveCount(0);
  await expect(page.locator('#allNotesItem')).toHaveJSProperty('navigated', true);
  await expect(page.locator('#notesTitle')).toHaveText('Notizen');
});

async function removeOutsideFolder(page: Page, path: string, refresh = true) {
  await page.evaluate(
    ([p, r]) =>
      (window as unknown as { __mdnotesRemoveFolder: (folder: string, options: { refresh: boolean }) => Promise<void> }).__mdnotesRemoveFolder(
        p as string,
        { refresh: r as boolean },
      ),
    [path, refresh],
  );
}

test('a new note goes into the root with a notice when its folder was deleted unnoticed', async ({ page }) => {
  await addNestedNotes(page);
  await choose(page, 'archiv');
  // The app is not told, so it still shows the folder when "New note" is clicked.
  await removeOutsideFolder(page, 'archiv', false);
  await expect(folder(page, 'archiv')).toHaveCount(1);
  await page.locator('#newNoteButton').click();
  await expect(page.locator('#noticeRegion ui5-message-strip')).toContainText('Der Ordner „archiv“ existiert nicht mehr');
  await expect(page.locator('#allNotesItem')).toHaveJSProperty('navigated', true);
  await expect(listItems(page).filter({ hasText: 'Neue Notiz' })).toHaveAttribute('tooltip', /^neue-notiz--[0-9a-z]{6}\.md$/);
});

test('a note from a folder with a name too long for the trash entry is restored into that folder', async ({ page }) => {
  const long = '日'.repeat(25);
  await addOutsideFile(page, `${long}/lang.md`, '# Lange Notiz\n\nText');
  await listItems(page).filter({ hasText: 'Lange Notiz' }).click();
  await page.locator('#deleteButton').click();
  await expect(page.locator('#noticeRegion ui5-message-strip')).toHaveCount(0);
  await page.locator('#undoRegion ui5-button').click();
  await expect(page.locator('#noticeRegion ui5-message-strip')).toHaveCount(0);
  await expect(listItems(page).filter({ hasText: 'Lange Notiz' })).toHaveAttribute('tooltip', `${long}/lang.md`);

  // From the trash view as well.
  await page.locator('#deleteButton').click();
  await page.locator('#trashItem').click();
  await listItems(page).filter({ hasText: 'Lange Notiz' }).click();
  await page.locator('#restoreButton').click();
  await page.locator('#allNotesItem').click();
  await expect(listItems(page).filter({ hasText: 'Lange Notiz' })).toHaveAttribute('tooltip', `${long}/lang.md`);
});

test('a note whose file name leaves no room for its folder in the trash entry is restored into that folder', async ({ page }) => {
  // 230 bytes: the folder goes into a sidecar file next to the trash entry.
  const fileName = `${'n'.repeat(227)}.md`;
  await addOutsideFile(page, `projekte/${fileName}`, '# Langer Name\n\nText');
  await listItems(page).filter({ hasText: 'Langer Name' }).click();
  await page.locator('#deleteButton').click();
  await expect(page.locator('#noticeRegion ui5-message-strip')).toHaveCount(0);
  await page.locator('#undoRegion ui5-button').click();
  await expect(listItems(page).filter({ hasText: 'Langer Name' })).toHaveAttribute('tooltip', `projekte/${fileName}`);
  await expect(page.locator('#noticeRegion ui5-message-strip')).toHaveCount(0);
});

test('a note with a very long file name whose folder is gone is restored into the root with a notice', async ({ page }) => {
  const fileName = `${'n'.repeat(227)}.md`;
  await addOutsideFile(page, `projekte/${fileName}`, '# Langer Name\n\nText');
  await listItems(page).filter({ hasText: 'Langer Name' }).click();
  await page.locator('#deleteButton').click();
  await removeOutsideFolder(page, 'projekte');
  await page.locator('#undoRegion ui5-button').click();
  await expect(page.locator('#noticeRegion ui5-message-strip')).toContainText('„projekte“');
  await expect(listItems(page).filter({ hasText: 'Langer Name' })).toHaveAttribute('tooltip', fileName);
});

test('a note from a long folder that is gone is restored into the root with a notice', async ({ page }) => {
  const long = '日'.repeat(25);
  await addOutsideFile(page, `${long}/lang.md`, '# Lange Notiz\n\nText');
  await listItems(page).filter({ hasText: 'Lange Notiz' }).click();
  await page.locator('#deleteButton').click();
  await removeOutsideFolder(page, long);
  await page.locator('#undoRegion ui5-button').click();
  await expect(page.locator('#noticeRegion ui5-message-strip')).toContainText('Der ursprüngliche Ordner der Notiz existiert nicht mehr');
  await expect(listItems(page).filter({ hasText: 'Lange Notiz' })).toHaveAttribute('tooltip', 'lang.md');
});

test('trashing a note from a short folder shows no notice', async ({ page }) => {
  await addNestedNotes(page);
  await listItems(page).filter({ hasText: 'Alte Notiz' }).click();
  await page.locator('#deleteButton').click();
  await expect(page.locator('#undoRegion ui5-button')).toBeVisible();
  await expect(page.locator('#noticeRegion ui5-message-strip')).toHaveCount(0);
});

test('a new note in a folder view is created in that folder and the view stays', async ({ page }) => {
  await addNestedNotes(page);
  await choose(page, 'projekte');
  await page.locator('#newNoteButton').click();
  await expect(editor(page)).toBeFocused();
  await expect(page.locator('#notesTitle')).toHaveText('projekte');
  await expect(folder(page, 'projekte')).toHaveJSProperty('navigated', true);
  await expect(folder(page, 'projekte')).toHaveJSProperty('additionalText', '2');
  await expect(folder(page, '')).toHaveJSProperty('additionalText', '3');
  await expect(listItems(page)).toHaveCount(2);
  await expect(listItems(page).filter({ hasText: 'Neue Notiz' })).toHaveAttribute('tooltip', /^projekte\/neue-notiz--[0-9a-z]{6}\.md$/);
  await expect(page.locator('#noticeRegion ui5-message-strip')).toHaveCount(0);
});

test('a new note in a nested folder view is created in the nested folder', async ({ page }) => {
  await addNestedNotes(page);
  await choose(page, 'projekte');
  await expect(page.locator('#notesTitle')).toHaveText('projekte');
  await page.keyboard.press('ArrowRight');
  // Wait for the children before moving down, as the other keyboard tests do.
  await expect(folder(page, 'projekte')).toHaveJSProperty('expanded', true);
  await expect(folder(page, 'projekte/2026')).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.locator('#notesTitle')).toHaveText('2026');
  await page.locator('#newNoteButton').click();
  await expect(editor(page)).toBeFocused();
  await expect(folder(page, 'projekte/2026')).toHaveJSProperty('additionalText', '2');
  await expect(folder(page, 'projekte')).toHaveJSProperty('additionalText', '1');
  await expect(listItems(page).filter({ hasText: 'Neue Notiz' })).toHaveAttribute('tooltip', /^projekte\/2026\/neue-notiz--[0-9a-z]{6}\.md$/);
});

test('a new note in all notes is created in the root', async ({ page }) => {
  await addNestedNotes(page);
  await page.locator('#newNoteButton').click();
  await expect(editor(page)).toBeFocused();
  await expect(page.locator('#allNotesItem')).toHaveJSProperty('navigated', true);
  await expect(listItems(page).filter({ hasText: 'Neue Notiz' })).toHaveAttribute('tooltip', /^neue-notiz--[0-9a-z]{6}\.md$/);
  await expect(folder(page, '')).toHaveJSProperty('additionalText', '4');
});

test('trashing a note and restoring it puts it back into its folder', async ({ page }) => {
  await addNestedNotes(page);
  await choose(page, 'archiv');
  await listItems(page).filter({ hasText: 'Alte Notiz' }).click();
  await page.locator('#deleteButton').click();
  await expect(folder(page, 'archiv')).toHaveCount(0);

  // Undo.
  await page.locator('#undoRegion ui5-button').click();
  await expect(folder(page, 'archiv')).toHaveJSProperty('additionalText', '1');
  await expect(listItems(page).filter({ hasText: 'Alte Notiz' })).toHaveAttribute('tooltip', 'archiv/alt.md');
  await expect(page.locator('#noticeRegion ui5-message-strip')).toHaveCount(0);

  // From the trash view.
  await page.locator('#deleteButton').click();
  await expect(folder(page, 'archiv')).toHaveCount(0);
  await page.locator('#trashItem').click();
  await listItems(page).filter({ hasText: 'Alte Notiz' }).click();
  await page.locator('#restoreButton').click();
  await expect(folder(page, 'archiv')).toHaveJSProperty('additionalText', '1');
  await expect(page.locator('#noticeRegion ui5-message-strip')).toHaveCount(0);
  await page.locator('#allNotesItem').click();
  await expect(listItems(page).filter({ hasText: 'Alte Notiz' })).toHaveAttribute('tooltip', 'archiv/alt.md');
});

test('restoring a note whose folder is gone puts it into the root with a notice, from the undo strip', async ({ page }) => {
  await addNestedNotes(page);
  await choose(page, 'archiv');
  await listItems(page).filter({ hasText: 'Alte Notiz' }).click();
  await page.locator('#deleteButton').click();
  await removeOutsideFolder(page, 'archiv');

  await page.locator('#undoRegion ui5-button').click();
  await expect(page.locator('#noticeRegion ui5-message-strip')).toContainText('Der Ordner „archiv“ existiert nicht mehr');
  await expect(listItems(page).filter({ hasText: 'Alte Notiz' })).toHaveAttribute('tooltip', 'alt.md');
  await expect(folder(page, 'archiv')).toHaveCount(0);
});

test('restoring a note whose folder is gone puts it into the root with a notice, from the trash view', async ({ page }) => {
  await addNestedNotes(page);
  await choose(page, 'archiv');
  await listItems(page).filter({ hasText: 'Alte Notiz' }).click();
  await page.locator('#deleteButton').click();
  await removeOutsideFolder(page, 'archiv');

  await page.locator('#trashItem').click();
  await listItems(page).filter({ hasText: 'Alte Notiz' }).click();
  await page.locator('#restoreButton').click();
  await expect(page.locator('#noticeRegion ui5-message-strip')).toContainText('Der Ordner „archiv“ existiert nicht mehr');
  await page.locator('#allNotesItem').click();
  await expect(listItems(page).filter({ hasText: 'Alte Notiz' })).toHaveAttribute('tooltip', 'alt.md');
  await expect(folder(page, 'archiv')).toHaveCount(0);
});

test('the tree disappears when the last nested note is gone', async ({ page }) => {
  await addOutsideFile(page, 'archiv/alt.md', '# Alte Notiz\n\nErledigt');
  await expect(section(page)).toBeVisible();
  await listItems(page).filter({ hasText: 'Alte Notiz' }).click();
  await page.locator('#deleteButton').click();
  await expect(section(page)).toBeHidden();
});

test('narrow window: tree, list, editor and back', async ({ page }) => {
  await page.setViewportSize({ width: 500, height: 800 });
  await addNestedNotes(page);
  await page.locator('#libraryButton').click();
  await expect(folder(page, 'archiv')).toBeVisible();
  await choose(page, 'archiv');
  await expect(listItems(page).first()).toBeVisible();
  await expect(page.locator('#notesTitle')).toHaveText('archiv');
  await listItems(page).first().click();
  await expect(editor(page)).toContainText('Erledigt');
  await page.locator('#backButton').click();
  await expect(listItems(page).first()).toBeVisible();
  await expect(page.locator('#notesTitle')).toHaveText('archiv');
  await page.locator('#libraryButton').click();
  // The library comes back with the chosen folder marked and focused.
  await expect(folder(page, 'archiv')).toBeVisible();
  await expect(folder(page, 'archiv')).toHaveJSProperty('navigated', true);
  await expect(folder(page, 'archiv')).toBeFocused();
});

test('medium window: the library button shows the tree next to the list', async ({ page }) => {
  // Between 600 and 1023 px the column layout shows two columns; with a note open these are list and editor.
  await page.setViewportSize({ width: 800, height: 800 });
  await addNestedNotes(page);
  await listItems(page).filter({ hasText: 'Einkauf' }).click();
  await expect(editor(page)).toContainText('Kaffee');
  await expect(folder(page, 'archiv')).toBeHidden();

  await page.locator('#libraryButton').click();
  await expect(folder(page, 'archiv')).toBeVisible();
  await expect(listItems(page).first()).toBeVisible();
  await expect(page.locator('#allNotesItem')).toBeFocused();

  // The open note is still there: choosing it in the list shows the editor again.
  await listItems(page).filter({ hasText: 'Einkauf' }).click();
  await expect(editor(page)).toBeVisible();

  await page.locator('#libraryButton').click();
  await choose(page, 'archiv');
  await expect(page.locator('#notesTitle')).toHaveText('archiv');
  await expect(listItems(page)).toHaveCount(1);
  await expect(listItems(page).first()).toBeVisible();
  await expect(listItems(page).first()).toContainText('Alte Notiz');
});
