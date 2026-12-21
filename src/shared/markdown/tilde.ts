/**
 * Delimiter rules for GFM strikethrough (`~text~` and `~~text~~`), shared by the
 * editor's lezer extension and the preview/export parser so both agree on what
 * is struck through.
 */

// Same definition of punctuation as @lezer/markdown uses for flanking rules.
const PUNCTUATION = /[\p{S}\p{P}]/u;

/** Runs of this many tildes or more never strike through and stay literal. */
export const TILDE_RUN_MAX = 2;

/**
 * Whether a tilde run can open and/or close a strikethrough, given the single
 * characters before and after the run (empty string at the line edge). These
 * are the CommonMark left/right-flanking rules, in the form @lezer/markdown
 * uses for its `~~` delimiter.
 */
export function tildeFlanking(before: string, after: string): { canOpen: boolean; canClose: boolean } {
  const sBefore = /\s|^$/.test(before);
  const sAfter = /\s|^$/.test(after);
  const pBefore = PUNCTUATION.test(before);
  const pAfter = PUNCTUATION.test(after);
  return {
    canOpen: !sAfter && (!pAfter || sBefore || pBefore),
    canClose: !sBefore && (!pBefore || sAfter || pAfter),
  };
}

/**
 * For the tilde run of length `run` at `start`, returns the index of the
 * matching closing run, or -1 if the run stays literal. Uses the same rules as
 * the editor (`src/renderer/editor/strike.ts`), the preview/export parser
 * (`parse.ts`) and the title/preview cleanup in `note.ts`: one or two
 * tildes, flanking rules from `tildeFlanking`, a closer pairs with the nearest open run of the
 * same length, and runs of three or more never strike through.
 */
export function findTildeClosing(s: string, start: number, run: number): number {
  if (run > TILDE_RUN_MAX) return -1;
  if (!tildeFlanking(s[start - 1] ?? '', s[start + run] ?? '').canOpen) return -1;
  let depth = 0;
  for (let i = start + run; i < s.length; i++) {
    if (s[i] === '\\') {
      i++;
      continue;
    }
    if (s[i] === '`') {
      const end = s.indexOf('`', i + 1);
      if (end !== -1) i = end;
      continue;
    }
    if (s[i] !== '~') continue;
    let len = 1;
    while (s[i + len] === '~') len++;
    if (len === run) {
      const { canOpen, canClose } = tildeFlanking(s[i - 1] ?? '', s[i + len] ?? '');
      if (canClose) {
        if (depth === 0) return i;
        depth--;
      } else if (canOpen) {
        depth++;
      }
    }
    i += len - 1;
  }
  return -1;
}
