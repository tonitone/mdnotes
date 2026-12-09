# Notes format and file names

- Every note has a fixed ID (ULID) in the front matter. Links, history and backups hang on
  this ID, not on the file name.
- The file name follows the title: `einkauf-samstag--a3f9k2.md`. The last 6 characters come
  from the ID, so two names are never the same.
- The front matter only holds `id`, `labels`, `created` and `pinned` (written as `pinned: true`,
  left out otherwise). Foreign front matter lines are kept unchanged.
- Saving happens 0.7 seconds after the last keystroke, renaming after a pause of 4 seconds
  or when the note is switched.
- Files without an ID (for example copied in from outside) get one on the first save.
- Notes can lie in subfolders. Inside the app a note's file name is its path relative to the
  workspace root with `/` as separator on every system, for example `projekte/2026/plan--a3f9k2.md`.
  The ID stays the identity; the history in `.history/<id>/` does not depend on the folder.
- Not scanned: every folder whose name starts with `.` (`.trash`, `.history`, `.git`, …),
  `assets/` in the root and `node_modules/` at any level, and folders deeper than 10 levels.
- Symbolic links are followed. Writing replaces the link's target and keeps the link; renaming,
  moving to the trash and restoring move the link, never the target. Deleting a note never deletes
  a linked file.
- The trash is flat, but a trash entry's name carries the note's folder: `<ms>--<file>.md` for a note in the root,
  `<ms>@<folder>--<file>.md` for a note in a subfolder, with the folder percent-encoded (`/` as `%2F`, every character
  except letters, digits and `_.~` encoded). Restoring puts the note back into that folder. If the folder is gone, the
  note comes back into the root; folders are never recreated and existing files are never replaced. If the
  encoded folder is longer than 200 bytes, the name is `<ms>#<hash>--<file>.md` instead, where `<hash>` is the first
  12 hex characters of the SHA-256 of the folder path (with `/`). On restore the hash is compared with the folders
  that exist now: exactly one match means that folder, no match or more than one means the root, and the note is
  never put anywhere by guess. A note that is itself a link never gets a hash (its folder may be reached through a
  link, and the hash is looked up among real folders only); a long folder goes into the sidecar described below. The hash adds 13 bytes to the plain name; if that would make the entry name longer than
  255 bytes (a very long file name), the entry is named `<ms>~-<file>.md` (as long as the plain name) and the folder
  goes into a sidecar file `.trash/<ms>~<16 hex>.folder` (fixed length, the hex is from the SHA-256 of the entry name)
  that holds the folder path as plain text. It is written before the note is moved and removed on restore, on
  delete and by the purge (an orphaned one too). Restoring puts the note back into that folder under its full file
  name; if the sidecar is missing or invalid, or the folder is gone, the note comes back into the root under its full
  file name with a notice. `.trash/` is not part of workspace backups (`backup.ts` packs notes, `assets/` and
  optionally `.history/` only); a restored backup therefore has an empty trash.
