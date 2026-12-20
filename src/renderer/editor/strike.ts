import type { DelimiterType, MarkdownConfig } from '@lezer/markdown';
import { TILDE_RUN_MAX, tildeFlanking } from '../../shared/markdown/tilde';

const TILDE = 126;

// Separate delimiter type, so a single `~` only pairs with another single `~`
// and never with half of a `~~` run.
const SingleTildeDelim: DelimiterType = { resolve: 'Strikethrough', mark: 'StrikethroughMark' };

/**
 * GFM strikethrough with a single tilde (`~text~`), as GitHub renders it.
 * `@lezer/markdown` only parses `~~text~~`. The nodes reuse the names of the
 * built-in extension, so highlighting and the live preview treat both alike.
 * The rules match `parseInline` in `src/shared/markdown/parse.ts`.
 */
export const singleTildeStrikethrough: MarkdownConfig = {
  parseInline: [
    {
      // A run of three or more tildes stays literal text. Without this, the
      // built-in parser would treat the last two tildes of the run as `~~`.
      name: 'LongTildeRun',
      parse(cx, next, pos) {
        if (next !== TILDE || cx.char(pos - 1) === TILDE) return -1;
        let end = pos + 1;
        while (cx.char(end) === TILDE) end++;
        return end - pos > TILDE_RUN_MAX ? end : -1;
      },
      before: 'Strikethrough',
    },
    {
      name: 'SingleTildeStrikethrough',
      parse(cx, next, pos) {
        if (next !== TILDE || cx.char(pos + 1) === TILDE || cx.char(pos - 1) === TILDE) return -1;
        const { canOpen, canClose } = tildeFlanking(cx.slice(pos - 1, pos), cx.slice(pos + 1, pos + 2));
        return cx.addDelimiter(SingleTildeDelim, pos, pos + 1, canOpen, canClose);
      },
      after: 'Strikethrough',
    },
  ],
};
