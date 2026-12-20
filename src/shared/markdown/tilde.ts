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
