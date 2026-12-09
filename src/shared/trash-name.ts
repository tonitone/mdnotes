import { isNoteFolder } from './workspace-path';

/**
 * Names of entries in `.trash/`.
 *
 * - Root note:   `<ms>--<file>.md`
 * - Nested note: `<ms>@<folder>--<file>.md`
 *
 * `<folder>` is the original folder (workspace-relative, `/`-separated) in
 * percent-encoding. Every character except letters, digits and `_ . ~` is
 * encoded, including `-`, `/` and `@`, so the first `--` after `@` always ends
 * the folder and the name is valid on every file system. The folder travels
 * with the file itself: one atomic rename, nothing to get out of sync, and
 * backups, sync tools and the trash purge need no extra handling.
 */

/**
 * File names are limited to 255 bytes on common file systems. A deeper or
 * longer folder than fits is not remembered (the note then restores into the root).
 */
export const TRASH_NAME_MAX_BYTES = 200;

export interface TrashNameInfo {
  trashedAt: number;
  /** The folder the note was in (`''` for the root or an unknown folder). */
  folder: string;
  /** The note's file name without folder. */
  fileName: string;
}

function encodeFolder(folder: string): string {
  return encodeURIComponent(folder).replace(
    /[-!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
  );
}

function decodeFolder(encoded: string): string {
  let folder: string;
  try {
    folder = decodeURIComponent(encoded);
  } catch {
    return '';
  }
  // A hand-made trash name must not lead outside the scanned part of the workspace.
  return isNoteFolder(folder) ? folder : '';
}

/** The name of a trash entry. `folder` is `''` for a note in the root. */
export function trashNameFor(trashedAt: number, fileName: string, folder = ''): string {
  const plain = `${trashedAt}--${fileName}`;
  if (!folder) return plain;
  const name = `${trashedAt}@${encodeFolder(folder)}--${fileName}`;
  return new TextEncoder().encode(name).length <= TRASH_NAME_MAX_BYTES ? name : plain;
}

export function parseTrashName(trashName: string): TrashNameInfo | null {
  const m = /^(\d{10,})(?:@([A-Za-z0-9_.~%]+))?--(.+\.md)$/i.exec(trashName);
  if (!m) return null;
  return { trashedAt: Number(m[1]), folder: m[2] ? decodeFolder(m[2]) : '', fileName: m[3] };
}

/** Pattern for names accepted over IPC: no path separators, same shape as `trashNameFor()`. */
export const TRASH_NAME_PATTERN = /^\d{10,}(?:@[A-Za-z0-9_.~%]+)?--[^/\\]+\.md$/i;
