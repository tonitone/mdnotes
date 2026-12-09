import { sha256Hex } from './assets';
import { isNoteFolder } from './workspace-path';

/**
 * Names of entries in `.trash/`.
 *
 * - Root note:          `<ms>--<file>.md`
 * - Nested note:        `<ms>@<folder>--<file>.md`
 * - Long folder path:   `<ms>#<hash>--<file>.md`
 * - Long file name:     `<ms>~-<file>.md`, folder in a sidecar file
 *
 * `<folder>` is the original folder (workspace-relative, `/`-separated) in
 * percent-encoding. Every character except letters, digits and `_ . ~` is
 * encoded, including `-`, `/` and `@`, so the first `--` after `@` always ends
 * the folder and the name is valid on every file system. The folder travels
 * with the file itself: one atomic rename, nothing to get out of sync, and
 * backups, sync tools and the trash purge need no extra handling.
 *
 * If the encoded folder does not fit into a file name, the name carries the
 * first 12 hex characters of the SHA-256 of the folder path instead. On
 * restore the hash is compared with the hashes of the folders that exist;
 * exactly one match means that folder, anything else means the root.
 *
 * The hash adds 13 bytes to the plain name. If even that is over the file
 * system's limit for a name (a very long file name), the entry name is as long
 * as the plain one (`~-` instead of `--`) and the folder goes into a sidecar
 * file in `.trash/` (`trashSidecarName()`), written before the note is moved.
 * Its name has a fixed length, so it always fits. A missing or invalid sidecar
 * means the root (with a notice); the sidecar is not a note (no `.md`), so the
 * trash list and the IPC checks never see it.
 */

/** An encoded folder that would make the name longer than this is stored as a hash. */
export const TRASH_NAME_MAX_BYTES = 200;

/** File names are limited to 255 bytes on common file systems (ext4, APFS, NTFS in UTF-16 units). */
export const FILE_NAME_LIMIT_BYTES = 255;

/** Hex characters of the folder hash in a trash entry name. */
export const FOLDER_HASH_LENGTH = 12;

/** Extension of the sidecar file that holds the folder of an entry named `<ms>~-<file>.md`. */
export const TRASH_SIDECAR_EXTENSION = '.folder';

export interface TrashNameInfo {
  trashedAt: number;
  /** The folder the note was in (`''` for the root, an unknown folder or a folder stored as `folderHash`). */
  folder: string;
  /** Set when the folder was too long for the name: see `folderForHash()`. */
  folderHash?: string;
  /** Set when the folder is in the sidecar file `trashSidecarName()` (the file name left no room for it). */
  folderInSidecar?: true;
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

/** The first 12 hex characters of the SHA-256 of a folder path (`/`-separated). */
export async function folderHash(folder: string): Promise<string> {
  return (await sha256Hex(new TextEncoder().encode(folder))).slice(0, FOLDER_HASH_LENGTH);
}

/**
 * The name of a trash entry. `folder` is `''` for a note in the root.
 * `allowHash: false` stores a long folder in a sidecar instead of a hash: the
 * hash is found again only among real folders (see `FsPort.listFolders()`),
 * so a path that may contain a link (a note that is itself a link) must not use it.
 */
export async function trashNameFor(trashedAt: number, fileName: string, folder = '', allowHash = true): Promise<string> {
  const plain = `${trashedAt}--${fileName}`;
  if (!folder) return plain;
  const name = `${trashedAt}@${encodeFolder(folder)}--${fileName}`;
  if (byteLength(name) <= TRASH_NAME_MAX_BYTES) return name;
  const sidecar = `${trashedAt}~-${fileName}`;
  if (!allowHash) return sidecar;
  const hashed = `${trashedAt}#${await folderHash(folder)}--${fileName}`;
  // Never make an entry name longer than the plain one when the hash does not fit: the folder then goes into a sidecar.
  return byteLength(hashed) <= FILE_NAME_LIMIT_BYTES ? hashed : sidecar;
}

/**
 * The name of the sidecar file for an entry whose folder is not in its name.
 * It depends only on the entry name and has a fixed length (13-digit time:
 * 37 bytes), so it fits even next to an entry name of 255 bytes.
 */
export async function trashSidecarName(trashName: string): Promise<string> {
  const info = parseTrashName(trashName);
  const hash = (await sha256Hex(new TextEncoder().encode(trashName))).slice(0, 16);
  return `${info?.trashedAt ?? 0}~${hash}${TRASH_SIDECAR_EXTENSION}`;
}

/** When the entry of a sidecar file was trashed, or `null` if the name is not a sidecar name. */
export function parseTrashSidecarName(name: string): number | null {
  const m = /^(\d{10,})~[0-9a-f]{16}\.folder$/.exec(name);
  return m ? Number(m[1]) : null;
}

/**
 * The folder stored in a sidecar file, or `''` if its text is not a valid note
 * folder. The text is taken exactly as written: folder names may begin or end
 * with spaces, so trimming could name a different folder.
 */
export function parseTrashSidecar(text: string): string {
  return text && isNoteFolder(text) ? text : '';
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function parseTrashName(trashName: string): TrashNameInfo | null {
  const side = /^(\d{10,})~-(.+\.md)$/i.exec(trashName);
  if (side) return { trashedAt: Number(side[1]), folder: '', folderInSidecar: true, fileName: side[2] };
  const m = /^(\d{10,})(?:@([A-Za-z0-9_.~%]+)|#([0-9a-f]{12}))?--(.+\.md)$/i.exec(trashName);
  if (!m) return null;
  return {
    trashedAt: Number(m[1]),
    folder: m[2] ? decodeFolder(m[2]) : '',
    ...(m[3] ? { folderHash: m[3].toLowerCase() } : {}),
    fileName: m[4],
  };
}

/**
 * The folder a hash stands for, among the folders that exist now. Only an
 * unambiguous match counts: no match or several matches (a 48-bit collision)
 * give `''`, so the note goes into the root and is never put somewhere by guess.
 */
export async function folderForHash(
  hash: string,
  folders: readonly string[],
  hashOf: (folder: string) => Promise<string> = folderHash,
): Promise<string> {
  const found: string[] = [];
  for (const folder of new Set(folders)) {
    if (isNoteFolder(folder) && (await hashOf(folder)) === hash) found.push(folder);
  }
  return found.length === 1 ? found[0] : '';
}

/** Pattern for names accepted over IPC: no path separators, same shape as `trashNameFor()`. */
export const TRASH_NAME_PATTERN = /^\d{10,}(?:(?:@[A-Za-z0-9_.~%]+|#[0-9a-f]{12})?--|~-)[^/\\]+\.md$/i;
