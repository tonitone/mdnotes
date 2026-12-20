import type { DelimiterType, MarkdownConfig } from '@lezer/markdown';

const TILDE = 126;
// Same definition of punctuation as @lezer/markdown uses for flanking rules.
const PUNCTUATION = /[\p{S}\p{P}]/u;

// Separate delimiter type, so a single `~` only pairs with another single `~`
// and never with half of a `~~` run.
const SingleTildeDelim: DelimiterType = { resolve: 'Strikethrough', mark: 'StrikethroughMark' };

/**
 * GFM strikethrough with a single tilde (`~text~`), as GitHub renders it.
 * `@lezer/markdown` only parses `~~text~~`. The nodes reuse the names of the
 * built-in extension, so highlighting and the live preview treat both alike.
 */
export const singleTildeStrikethrough: MarkdownConfig = {
  parseInline: [
    {
      name: 'SingleTildeStrikethrough',
      parse(cx, next, pos) {
        if (next !== TILDE || cx.char(pos + 1) === TILDE || cx.char(pos - 1) === TILDE) return -1;
        const before = cx.slice(pos - 1, pos);
        const after = cx.slice(pos + 1, pos + 2);
        const sBefore = /\s|^$/.test(before);
        const sAfter = /\s|^$/.test(after);
        const pBefore = PUNCTUATION.test(before);
        const pAfter = PUNCTUATION.test(after);
        return cx.addDelimiter(
          SingleTildeDelim,
          pos,
          pos + 1,
          !sAfter && (!pAfter || sBefore || pBefore),
          !sBefore && (!pBefore || sAfter || pAfter),
        );
      },
      after: 'Strikethrough',
    },
  ],
};
