/**
 * The only interface between the UI and the file system.
 *
 * In Electron the preload script exposes it as `window.notesApi` (calls go
 * to the main process via IPC). In browser mode a mock adapter with in-memory
 * notes replaces it. The UI only knows this type and does not know which
 * variant is running.
 */

import type { LinkKind } from './fs-port';
import type { LanguageChoice, Locale } from './i18n';
import type { NoteSort } from './note-list';

export interface NoteSummary {
  id: string;
  fileName: string;
  title: string;
  preview: string;
  labels: string[];
  /** Last modification, milliseconds since the epoch. */
  modified: number;
  /** Creation date from the front matter (ISO), as written in the file. */
  created: string;
  /** `pinned: true` in the front matter. */
  pinned: boolean;
}

export interface NoteDoc extends NoteSummary {
  body: string;
}

export interface SaveResult {
  id: string;
  fileName: string;
  title: string;
  preview: string;
  modified: number;
}

export interface SearchHit {
  id: string;
  /** Text around the first match, for the list description. */
  snippet: string;
}

/** A note put back from the trash. */
export interface RestoredNote extends NoteSummary {
  /**
   * Set when the note could not go back into its folder and went into the root:
   * `gone` = that folder no longer exists (`folder` names it, `''` if only its hash was known),
   * `unknown` = the folder could not be read from the trash (sidecar missing or invalid).
   */
  folderFallback?: { reason: 'gone' | 'unknown'; folder: string };
}

export interface TrashEntry {
  trashName: string;
  title: string;
  preview: string;
  /** When the note was deleted, milliseconds since the epoch. */
  trashedAt: number;
  /** The note was pinned when it was deleted (shown, not changeable in the trash). */
  pinned: boolean;
}

export interface ImportReport {
  imported: number;
  skipped: number;
  warnings: string[];
}

export interface NotesChangedEvent {
  /** Notes whose file was changed outside the app. */
  changed: string[];
  /** Notes whose file was deleted outside the app. */
  removed: string[];
  /** Notes added outside the app. */
  added: string[];
  /**
   * Notes whose file was moved or renamed outside the app with the content unchanged (the same note, so no
   * reload and no conflict). Only present when there is one. A moved note with changed content is in `changed`.
   */
  moved?: Array<{ id: string; from: string; fileName: string }>;
}

export type ExportFormat = 'markdown' | 'wiki' | 'pdf' | 'html' | 'docx';

export interface VersionSummary {
  name: string;
  /** When the version was taken, milliseconds since the epoch. */
  time: number;
}

export type BackupKind = 'manual' | 'auto' | 'safety';

export interface BackupInfo {
  /** File name inside the backup folder. */
  file: string;
  created: number;
  kind: BackupKind;
  size: number;
}

export interface BackupSettings {
  folder: string | null;
  /** Automatic backups: never, when quitting, or once a day. */
  auto: 'off' | 'quit' | 'daily';
  includeHistory: boolean;
  /** How many backups to keep. */
  keep: number;
}

export interface RecoveryEntry {
  id: string;
  title: string;
  body: string;
  /** When the unsaved text was written, milliseconds since the epoch. */
  savedAt: number;
}

export type MenuCommand =
  | 'new-note'
  | 'choose-workspace'
  | 'find'
  | 'delete-note'
  | 'import'
  | 'export-all'
  | 'versions'
  | 'outline'
  | 'backup'
  | 'shortcuts'
  | 'view-edit'
  | 'view-split'
  | 'view-preview';

export interface LanguageInfo {
  choice: LanguageChoice;
  locale: Locale;
}

export interface NotesApi {
  readonly mode: 'electron' | 'browser';
  /** Path or name of the current workspace, `null` on first start. */
  getWorkspace(): Promise<string | null>;
  /** Opens the folder dialog. `null` if cancelled. */
  chooseWorkspace(): Promise<string | null>;
  listNotes(): Promise<NoteSummary[]>;
  readNote(id: string): Promise<NoteDoc>;
  /**
   * Creates an empty note in `folder` (workspace-relative, `/`; `''` or missing = root).
   * A folder that no longer exists puts the note into the root instead, so compare
   * the folder of the returned `fileName` with the one asked for. Folders are never created.
   */
  createNote(folder?: string): Promise<NoteDoc>;
  /** Copies a note (body, labels) into a new, unpinned note and returns it. */
  duplicateNote(id: string): Promise<NoteDoc>;
  /**
   * Moves a note into another existing folder (`''` = root) and returns it with its new `fileName`.
   * The file name stays; a taken name gets a counter, nothing is overwritten. Rejects for a folder
   * that does not exist (folders are never created) and for a note in a linked folder.
   */
  moveNote(id: string, folder: string): Promise<NoteSummary>;
  /**
   * The folders a note can be moved into (workspace-relative, `/`, sorted; the root is always possible):
   * those that hold notes, without folders that are links to somewhere else (a note is never filed into those).
   */
  moveTargets(): Promise<string[]>;
  /** Saves the content without renaming the file. */
  saveNote(id: string, body: string): Promise<SaveResult>;
  /** Renames the file after the current title, if needed. */
  finalizeNote(id: string): Promise<SaveResult>;
  setLabels(id: string, labels: string[]): Promise<NoteSummary>;
  /** Pins or unpins a note (`pinned: true` in its front matter). The body stays as it is. */
  setPinned(id: string, pinned: boolean): Promise<NoteSummary>;
  /** Full-text search; every word must occur in title or body. */
  searchNotes(query: string): Promise<SearchHit[]>;

  /** Whether a note is a link or lies in a linked folder, to ask before moving it to the trash. */
  noteLinkKind(id: string): Promise<LinkKind>;
  /**
   * Moves a note to the trash and returns the name of its trash entry. The
   * note is only moved when `confirmed` (default `none`) matches what the file
   * system reports at that moment (see `noteLinkKind`).
   */
  trashNote(id: string, confirmed?: LinkKind): Promise<string>;
  listTrash(): Promise<TrashEntry[]>;
  readTrash(trashName: string): Promise<string>;
  /**
   * Puts a trashed note back into the folder it was deleted from, or into the
   * root if that folder is gone or unknown (then `folderFallback` says why).
   */
  restoreFromTrash(trashName: string): Promise<RestoredNote>;
  deleteFromTrash(trashName: string): Promise<void>;

  /** Stores an image in `assets/` and returns the relative path for Markdown. */
  saveAsset(bytes: Uint8Array, mime: string): Promise<string>;
  /** URL the UI can load for a relative image path, or `null` if not local. */
  assetUrl(src: string): string | null;
  /**
   * Stores another file (PDF, document, archive …) in `assets/` and returns the
   * relative path for Markdown. Files that can run code are refused.
   */
  saveAttachment(bytes: Uint8Array, fileName: string): Promise<string>;
  /** Opens a stored attachment (`assets/…`) with the system's default app. */
  openAttachment(src: string): Promise<void>;
  /** Shows a stored attachment in the file manager (Finder, Explorer …). */
  revealAttachment(src: string): Promise<void>;

  /** Exports one note with a save dialog. Returns the saved path, or `null` if cancelled. */
  exportNote(id: string, format: ExportFormat): Promise<string | null>;
  /** Exports all notes (with images) into a new folder. Returns the folder, or `null`. */
  exportAll(): Promise<string | null>;
  /** Imports Markdown files chosen in a dialog. `null` if cancelled. */
  importNotes(): Promise<ImportReport | null>;
  /** Imports dropped Markdown files (text only, no image lookup). */
  importTexts(files: Array<{ name: string; text: string }>): Promise<ImportReport>;

  /** Versions of a note, newest first. */
  listVersions(id: string): Promise<VersionSummary[]>;
  readVersion(id: string, name: string): Promise<string>;
  /** Makes a version current; the previous content stays available as a version. */
  restoreVersion(id: string, name: string): Promise<NoteDoc>;
  /** Saves a text with blocks taken from versions; the previous content stays available as a version. */
  restoreBlocks(id: string, body: string): Promise<NoteDoc>;
  /** Renames (or merges) a label in all notes. Returns the changed notes. */
  renameLabel(from: string, to: string): Promise<NoteSummary[]>;

  getBackupSettings(): Promise<BackupSettings>;
  updateBackupSettings(patch: Partial<Omit<BackupSettings, 'folder'>>): Promise<BackupSettings>;
  /** Opens a folder dialog for the backup location. `null` if cancelled. */
  chooseBackupFolder(): Promise<BackupSettings | null>;
  createBackup(): Promise<BackupInfo>;
  listBackups(): Promise<BackupInfo[]>;
  verifyBackup(file: string): Promise<{ ok: boolean; files: number; problems: string[] }>;
  listBackupNotes(file: string): Promise<Array<{ path: string; title: string }>>;
  restoreBackupNotes(file: string, paths: string[]): Promise<ImportReport>;
  /** Restores a whole backup into an empty folder chosen in a dialog and opens it. Returns the folder. */
  restoreBackupToFolder(file: string): Promise<string | null>;

  /** Crash recovery: keeps unsaved editor content outside the workspace. */
  writeRecovery(id: string, body: string): Promise<void>;
  clearRecovery(id: string): Promise<void>;
  listRecovery(): Promise<RecoveryEntry[]>;

  /** Language setting and the locale it resolves to (the OS decides for `system`). */
  getLanguage(): Promise<LanguageInfo>;
  /** Saves the language setting. The UI reloads afterwards to apply it. */
  setLanguage(choice: LanguageChoice): Promise<LanguageInfo>;
  /** Order of the note list, an app setting (not stored in the notes). */
  getNoteSort(): Promise<NoteSort>;
  setNoteSort(sort: NoteSort): Promise<NoteSort>;

  /** Commands from the native menu. Returns an unsubscribe function. */
  onMenuCommand(callback: (command: MenuCommand) => void): () => void;
  /** The main process wants to close: save pending changes before the callback resolves. */
  onFlushRequest(callback: () => Promise<void>): () => void;
  /** Files changed outside the app (e.g. another editor or a sync tool). */
  onNotesChanged(callback: (event: NotesChangedEvent) => void): () => void;
}
