import { renderFinished } from '@ui5/webcomponents-base/dist/Render.js';
import type { FolderNode } from '../shared/folder-tree';
import { t } from '../shared/i18n';
import { el, type Ui5Element } from './ui';

/** Whether the dialog is open, so a second request does not stack another one. */
let open = false;

export function isMoveDialogOpen(): boolean {
  return open;
}

export interface MoveDialogOptions {
  /** The folder tree (see `buildFolderTree`); its root stands for the workspace folder. */
  root: FolderNode;
  /** The name shown for the root. */
  rootName: string;
  /** The folder the note is in now; marked and focused first. */
  current: string;
}

/**
 * Lets the user choose the folder to move a note into, from a tree of the
 * existing workspace folders (folders are never created here). Resolves with
 * the chosen folder path (`''` for the root), or `null` when the dialog was
 * closed without a choice. Keyboard: arrow keys move, Enter chooses, Esc cancels.
 */
export function openMoveDialog({ root, rootName, current }: MoveDialogOptions): Promise<string | null> {
  open = true;
  let chosen: string | null = null;
  const build = (node: FolderNode): Ui5Element =>
    el(
      'ui5-tree-item',
      {
        text: node.path === '' ? rootName : node.name,
        icon: 'folder-blank',
        // The current folder is named in words, not only marked, so screen readers say it too.
        additionalText: node.path === current ? t('move.current') : '',
        tooltip: node.path || rootName,
        expanded: node.children.length > 0,
        'data-folder': node.path,
      },
      node.children.map(build),
    );
  const tree = el<Ui5Element>('ui5-tree', { accessibleName: t('move.folders') }, [build(root)]);
  const cancel = el('ui5-button', { design: 'Transparent' }, [t('dialog.cancel')]);
  const dialog = el<Ui5Element>('ui5-dialog', { headerText: t('move.title'), accessibleName: t('move.title') }, [
    el('div', { className: 'dialog-content move-dialog' }, [tree]),
    el('div', { className: 'dialog-footer', 'attr:slot': 'footer' }, [cancel]),
  ]);
  cancel.addEventListener('click', () => (dialog.open = false));
  tree.addEventListener('item-click', (event: Event) => {
    const folder = (event as CustomEvent<{ item: HTMLElement }>).detail.item?.dataset.folder;
    if (folder === undefined) return;
    chosen = folder;
    dialog.open = false;
  });
  // The focus starts on the current folder, so the arrow keys work from there.
  dialog.addEventListener('open', () => {
    void renderFinished().then(() => {
      const items = [...tree.querySelectorAll<Ui5Element>('ui5-tree-item')];
      items.find((item) => item.dataset.folder === current)?.focus();
    });
  });

  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      dialog.remove();
      open = false;
      resolve(chosen);
    });
    document.body.append(dialog);
    dialog.open = true;
  });
}
