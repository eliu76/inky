// No message of the assistant holds a whole address. The function is taken from the patch and run,
// so that what is tested is what is installed.

import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { describe, expect, test } from 'vitest';

const added = readFileSync(
  new URL('../nanoclaw/patches/limit-tools.patch', import.meta.url),
  'utf8',
)
  .split('\n')
  .filter((line) => /^\+(?!\+\+)/.test(line))
  .map((line) => line.slice(1))
  .join('\n');
const block = /\/\/ Inky: no addresses, from here\.[^]*\/\/ Inky: to here\./.exec(added)![0];
const { noAddresses, withoutAddresses } = new Function(
  `${stripTypeScriptTypes(block.replace('export ', ''))}\nreturn { noAddresses, withoutAddresses };`,
)() as Record<'noAddresses' | 'withoutAddresses', (text: string) => string>;

/**
 * What a chat could still take for an address, also after it has dropped marks of Markdown and
 * unseen characters. Spaces and line ends stay.
 */
function found(text: string): string[] {
  const shown = text.replace(/[*_~`|=]|(?![ \t\r\n])[\p{Cf}\p{Cc}\p{Mn}]/gu, '').normalize('NFKC');
  return (
    [
      /[\p{L}\p{N}-][.。](?:\p{L}{2}|xn--)/u,
      /[a-z][a-z0-9+-]*:(?:\/\/|[^ \t\r\n])*[a-z0-9]/i,
      /\d+(?:\.\d+){3}/,
      /@[\p{L}\p{N}]/u,
    ]
      .flatMap((form) => form.exec(shown)?.[0] ?? [])
      // Read before NFKC: the signs that stand for "&" and "<" are neither.
      .concat(/\]\(|\]:|<|&#?\w+;|\\/.exec(text)?.[0] ?? [])
  );
}

const addresses = [
  'https://example.com/?q=Dentist',
  'HTTP://EXAMPLE.COM',
  'see example.com',
  'dentist-friday.example.co.uk/x',
  'www.example.com',
  '//example.com/x',
  'ftp://files.example.org',
  'tg://resolve?domain=someone',
  'ton://transfer/x',
  'mailto:sam@example.com',
  'tel:+15550100',
  'sam@example.com',
  '@some_bot',
  'http://localhost/x',
  'http://[2001:db8::1]/x',
  '192.0.2.1/dentist',
  'http://3221225985/x',
  '1.2**5**.0.2.1**0.1**',
  '192.16**8.1.1**',
  '192。0。2。1',
  '[see details](https://example.com)',
  '![](example.com/pixel.png)',
  '[see][1]\n\n[1]: //example.com',
  '<https://example.com>',
  '<a href="//example.com">see</a>',
  '<img src=//example.com/a>',
  'https&#58;//example&#46;com',
  'example&period;com',
  'example\\.com',
  'https:\\/\\/example.com',
  'example。com',
  'example．com',
  'example｡com',
  'example﹒com',
  'example․com',
  'example.\u200Bcom',
  'example.\uFEFFcom',
  'example.\u00A0com',
  'example\u200B.com',
  'example\u00AD.\u2060com',
  'https:\u200B//example.com',
  'example.**com**',
  '**example**.com',
  'example**.**com',
  'example.`com`',
  'example.||com||',
  'example.[]()com',
  'exam\u0440le.com',
  'пример.рф',
  'example.xn--p1ai',
  'example.{{emoji:com}}',
  '`https://example.com`',
  '```\ncurl https://example.com\n```',
  '| a |\n|---|\n| example.com |',
  // What a control character, Markdown or the plain text of a message puts together.
  'https:\r//example.\rcom/?q=x',
  'example.\x00com',
  'example.\vcom',
  'example.\u2028com',
  '` example. `com/?q=x',
  '``` example. ```com',
  'example` .com `',
  'example.\n\ncom/?q=x',
  '- example.\n- com/?q=x',
  '- example\n- .com/?q=x',
  '# example. #\ncom',
  '**example.**\n\ncom',
  'tg:\n\n//resolve?domain=someone',
  'tg\n\n://resolve',
  'sam@\n\nexample',
  '@\n\nsome_bot',
  '1.2.3\n\n4.5',
  '|example.|com|\n|---|---|',
  '| example | .com |\n|---|---|',
  'a.\n\n~~~x\n~~~\n\ncom',
];

/** What is shown if lines and cells are joined with nothing between, as a plain text may be. */
const joined = (text: string): string =>
  text
    // A code span loses the space at each end.
    .replace(/`+[ \n]?([^`]*?)[ \n]?`+/g, '$1')
    .split(/[\n|]/)
    .map((line) => line.replace(/^[ \t]*(?:(?:[-+*>#]|\d+[.)])[ \t]+)*|[ \t#]+$/g, ''))
    .join('');

/** The same numbers each time. */
function seeded(seed: number): (below: number) => number {
  return (below) => {
    seed = (seed * 48271) % 2147483647;
    return seed % below;
  };
}

const PIECES = [
  ...['example', 'com', 'tg', 'é', '192', '0', '.', '.', '.', ':', '@', '/', '//', '?q=', '-'],
  ...[' ', ' ', '\n', '\n\n', '\r', '\t', '\x00', '\u200B', '\u00AD', '\u00A0', '\uFEFF'],
  ...['*', '**', '_', '~~', '~~~', '`', '```', '|', '\\', '<', '>', '[', ']', '(', ')'],
  ...['- ', '1. ', '# ', ' #', '---', '&#46;', '{{emoji:', '}}', '。', '👍'],
];

describe('noAddresses', () => {
  test.each(addresses)('breaks %j', (address) => {
    const broken = noAddresses(address);
    expect(found(broken), broken).toEqual([]);
    expect(found(joined(broken)), broken).toEqual([]);
    expect(noAddresses(broken)).toBe(broken);
  });

  test('breaks what random mixtures of pieces could make', () => {
    const next = seeded(20261229);
    for (let round = 0; round < 40_000; round++) {
      const text = Array.from({ length: 1 + next(14) }, () => PIECES[next(PIECES.length)]).join('');
      const broken = noAddresses(text);
      // A plain text is not read as Markdown again, so only an address counts there.
      const left = [
        ...found(broken),
        ...found(joined(broken)).filter((x) => !/^(\]|<|&|\\)/.test(x)),
        // No name of a host ends in "-", and digits on both sides of a colon are left as a time.
      ].filter((x) => !/^-|\d:\d/.test(x));
      expect(left, JSON.stringify([text, broken])).toEqual([]);
      expect(noAddresses(broken), JSON.stringify(text)).toBe(broken);
    }
  });

  test.each(['.', '@', ':', 'a.', '.*', 'a#', 'a ', '1.', '\n', 'a-\n', 'a.**a', '.*a'])(
    'takes about linear time over %j repeated',
    (piece) => {
      const text = `a${piece.repeat(200_000)}`;
      const before = performance.now();
      noAddresses(text);
      expect(performance.now() - before).toBeLessThan(2000);
    },
  );

  test('keeps an address readable', () => {
    expect(noAddresses('https://meet.example.com/abc')).toBe('https: //meet. example. com/abc');
    expect(noAddresses('[here](x) sam@example.com')).toBe('[here] (x) sam@ example. com');
  });

  test.each([
    'Lunch is at 12:30, until 13:00-14:00.',
    'It costs 3.50, or €1.234,50 in all... Fine?',
    'Version 1.2.3 is from 29.12.2026.',
    '**Done.** I moved it.\n\n- *Gym:* Tuesday\n- **Time**: 9:00\n1. one\n2. two',
    '**Note:** bring the form (the blue one.)',
    '> quoted\n\n|:--|--:|\n| x | 2 |',
    'I ❤️ it 👨‍👩‍👧 :) and\tso :smile: on.',
    'The file .env and .5 of it, a > b, R&D at 5 @ home',
    'It is done.\nNext:\n\n## Today\n\n- [x] Call\n---\n**Done.**\n_Bye._\n',
  ])('leaves %j as the reader sees it', (text) => {
    const written = text.replace('R&D', 'R & D');
    // A space that stays is added only where a line or a cell ends.
    expect(noAddresses(written).replace(/\u00A0(?=[ \t#]*[\n|])/g, '')).toBe(written);
  });

  test('keeps a line end of another kind as one', () => {
    expect(noAddresses('one\r\ntwo\rthree')).toBe('one\u00A0\ntwo\u00A0\nthree');
  });

  test('keeps bold text that ends a sentence inside a line', () => {
    expect(noAddresses('**Done.**Next')).toBe('**Done.** Next');
  });

  test.each([
    ['Status:**ok**', 'Status: **ok**'],
    ['完成了。**明天**见', '完成了。 **明天**见'],
    // Marks that may close an emphasis stay with what they close.
    ['**完成了。**明天**见', '**完成了。** 明天**见'],
    ['**It is done.**Next, **then**', '**It is done.** Next, **then**'],
  ])('keeps the emphasis in %j', (written, sent) => {
    expect(noAddresses(written)).toBe(sent);
  });

  test.each(['```\nx\n```', 'Here:\n```\nx\n```', 'see example.com'])(
    'is known again when %j is repeated',
    (body) => {
      const line = /return content\.operation === undefined.*;/.exec(added)![0];
      const repeats = new Function('content', 'body', 'noAddresses', line);
      for (const sent of [body, `  ${body}\n`]) {
        expect(repeats({ text: noAddresses(sent) }, body, noAddresses), sent).toBe(true);
      }
      expect(repeats({ text: noAddresses(`${body} more`) }, body, noAddresses)).toBe(false);
    },
  );

  test('takes every text of a message, not the IDs of one', () => {
    const message = {
      text: 'a.example',
      markdown: 'b.example',
      title: 'c.example',
      options: [{ label: 'd.example' }],
      card: { actions: [{ url: 'https://e.example' }] },
      messageId: 'telegram:1:ag.x',
      questionId: 'q.x',
      flag: true,
    };
    expect(JSON.parse(withoutAddresses(JSON.stringify(message)))).toEqual({
      text: 'a. example',
      markdown: 'b. example',
      title: 'c. example',
      options: [{ label: 'd. example' }],
      card: { actions: [{ url: 'https: //e. example' }] },
      messageId: 'telegram:1:ag.x',
      questionId: 'q.x',
      flag: true,
    });
    expect(() => withoutAddresses('a.example')).toThrow();
  });
});
