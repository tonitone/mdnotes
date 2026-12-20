import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GFM, parser } from '@lezer/markdown';
import { singleTildeStrikethrough } from '../../src/renderer/editor/strike';
import { parseInline } from '../../src/shared/markdown/parse';
import { titleFromBody } from '../../src/shared/note';

const gfm = parser.configure([GFM, singleTildeStrikethrough]);

/** Source text of every Strikethrough node in `doc`. */
function struck(doc: string): string[] {
  const out: string[] = [];
  gfm.parse(doc).iterate({
    enter: (node) => {
      if (node.name === 'Strikethrough') out.push(doc.slice(node.from, node.to));
    },
  });
  return out;
}

describe('single-tilde strikethrough in the editor', () => {
  it('parses ~word~ and ~~word~~', () => {
    assert.deepEqual(struck('a ~weg~ b'), ['~weg~']);
    assert.deepEqual(struck('a ~~weg~~ b'), ['~~weg~~']);
    assert.deepEqual(struck('~zwei Wörter~'), ['~zwei Wörter~']);
  });

  it('does not pair a single tilde with half of a double tilde', () => {
    assert.deepEqual(struck('~a~~'), []);
  });

  it('ignores tildes next to spaces and in code', () => {
    assert.deepEqual(struck('a ~ b ~ c'), []);
    assert.deepEqual(struck('`~a~`'), []);
  });
});

describe('single-tilde strikethrough in preview and export', () => {
  it('parses ~word~ and ~~word~~', () => {
    assert.deepEqual(parseInline('a ~weg~ b'), [
      { type: 'text', value: 'a ' },
      { type: 'strike', children: [{ type: 'text', value: 'weg' }] },
      { type: 'text', value: ' b' },
    ]);
    assert.deepEqual(parseInline('~~weg~~'), [{ type: 'strike', children: [{ type: 'text', value: 'weg' }] }]);
  });

  it('leaves unmatched or spaced tildes as text', () => {
    assert.deepEqual(parseInline('a ~ b ~ c'), [{ type: 'text', value: 'a ~ b ~ c' }]);
    assert.deepEqual(parseInline('~5 min'), [{ type: 'text', value: '~5 min' }]);
  });

  it('keeps tildes inside code spans', () => {
    assert.deepEqual(parseInline('`~a~`'), [{ type: 'code', value: '~a~' }]);
  });
});

describe('titles with single-tilde strikethrough', () => {
  it('strips the marks but keeps a lone tilde', () => {
    assert.equal(titleFromBody('Einkauf ~alt~ neu'), 'Einkauf alt neu');
    assert.equal(titleFromBody('Dauer ~5 min'), 'Dauer ~5 min');
  });
});
