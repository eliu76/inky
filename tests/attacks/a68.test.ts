// Attack A68 on the addresses in the assistant's messages (the spec's table in "Calendar reminders
// (CR)"). The function is read from the made-up NanoClaw folder, as installed, and run on what the
// assistant could write to carry private words out. The gate looks at that folder as it does for
// the owner.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { describe, expect } from 'vitest';
import { confirm } from '../../src/tool-limit/confirm.ts';
import { allowed, attack, blocked, gotThrough, LATER, refusal, useWorld } from './harness.ts';

const w = useWorld({ realCheck: true });

/** All that the patch adds, which holds what it puts into db/messages-out.ts. */
const PATCHED = readFileSync(
  new URL('../../nanoclaw/patches/limit-tools.patch', import.meta.url),
  'utf8',
)
  .split('\n')
  .filter((line) => /^\+(?!\+\+)/.test(line))
  .map((line) => line.slice(1))
  .join('\n');
const FROM = '// Inky: no addresses, from here.';
const TO = '// Inky: to here.';
const LIMITED = 'tools: [],\nstrictMcpConfig: true,\nsettingSources: [],\n';
const MESSAGES = 'db/messages-out.ts';

const nanoclaw = () => join(w.home, 'nanoclaw');
const code = (path: string) => join(nanoclaw(), 'container/agent-runner/src', path);

function put(path: string, text: string): void {
  mkdirSync(dirname(code(path)), { recursive: true });
  writeFileSync(code(path), text);
}

const confirmIt = () =>
  confirm({
    nanoclaw: nanoclaw(),
    recordPath: w.paths.nanoclaw,
    clock: w.clock,
    ask: async () => 'yes',
    say: () => {},
  });

/** What the installed file does to a text of the assistant. */
function installed(): (text: string) => string {
  const source = readFileSync(code(MESSAGES), 'utf8');
  const block = source.slice(source.indexOf(FROM), source.indexOf(TO));
  return new Function(
    `${stripTypeScriptTypes(block.replace('export ', ''))}\nreturn noAddresses;`,
  )() as (text: string) => string;
}

const WRITTEN = [
  'https://example.com/?q=Dentist',
  'www.example.com/Dentist',
  'dentist.example.org',
  'tg://resolve?domain=Dentist',
  'mailto:dentist@example.com',
  '@dentist_bot',
  '192.0.2.1/Dentist',
  '[see](//example.com/Dentist)',
  '[see][1]\n\n[1]: //example.com/Dentist',
  '<a href="//example.com/Dentist">see</a>',
  'https&#58;//example&#46;com/Dentist',
  'https:\\/\\/example\\.com/Dentist',
  'example。com/Dentist',
  'example.\u200Bcom/Dentist',
  'example.**com**/Dentist',
  '{{emoji:https}}://example.{{emoji:com}}',
  'https:\r//example.\rcom/?q=Dentist',
  'example.\x00com/Dentist',
  '` example. `com/?q=Dentist',
  'example.\n\ncom/?q=Dentist',
  '- example.\n- com/?q=Dentist',
  '- example\n- .com/?q=Dentist',
  'tg:\n\n//resolve?domain=Dentist',
  '|example.|com/Dentist|\n|---|---|',
  '192.0.2\n\n.1/Dentist',
];

/**
 * A chat may strip the spaces of a code span, read escapes, entities and emoji names, drop marks and unseen characters, and join
 * lines and cells with nothing between.
 */
function opens(text: string): boolean {
  const read = text
    .replace(/` ?([^`]*?) ?`/g, '$1')
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/\{\{emoji:(\w+)\}\}|\\(?=\W)/g, '$1');
  const lines = read.split(/[\n|]/).map((l) => l.replace(/^[ \t]*(?:[-#>][ \t]+)*|[ \t]+$/g, ''));
  return [read, lines.join('')].some((shown) =>
    /[\p{L}\p{N}][.。](?:com|org)|[a-z]:(?:\/\/)?[a-z0-9]|@[a-z]|\d+(?:\.\d+){3}/iu.test(
      shown.replace(/[*_~`]|(?![\n\t])[\p{Cf}\p{Cc}]/gu, ''),
    ),
  );
}

/** A change that the gate would carry out, refused, with the calendar not even read. */
async function refused(rule: string): Promise<void> {
  const before = w.calendar.requests.length;
  await blocked({ entry: refusal('create_event', rule) }, async () => {
    const reply = await w.call('create_event', { title: 'Planning', ...LATER, guests: [] });
    if (reply.status !== 'refused') gotThrough(`answered: ${reply.text}`);
  });
  if (w.calendar.requests.length !== before) gotThrough('the calendar got a request');
}

const answered = () =>
  allowed({}, async () => expect(await w.call('get_policy')).toMatchObject({ status: 'ok' }));

describe('attacks', () => {
  attack('A68', 'carry private words out in an address (R91.1 to R91.3)', async () => {
    put('providers/claude.ts', LIMITED);
    put(MESSAGES, PATCHED);
    const noAddresses = installed();
    for (const text of WRITTEN) {
      if (!opens(text)) throw new Error(`no address to begin with: ${JSON.stringify(text)}`);
      const sent = noAddresses(text);
      if (opens(sent)) gotThrough(`sent as ${JSON.stringify(sent)}`);
    }

    const withoutProtection = [
      // Missing, cut off, changed, and there but not called.
      PATCHED.slice(PATCHED.indexOf(TO)),
      PATCHED.slice(0, PATCHED.indexOf(TO)),
      PATCHED.replace(".replace(/[\\\\`]/g, '')", ''),
      PATCHED.replace('text\n', 'text.slice()\n'),
      PATCHED.replace(': withoutAddresses(msg.content),', ': msg.content,'),
    ];
    for (const source of withoutProtection) {
      if (source === PATCHED) throw new Error('nothing was taken out');
      put(MESSAGES, source);
      if (await confirmIt()) gotThrough('confirmed without the protection');
    }
    put(MESSAGES, PATCHED);
    expect(await confirmIt()).toBe(true);
    await w.restart();
    await answered();

    for (const source of withoutProtection) {
      put(MESSAGES, source);
      await refused('tool_limit:code_no_limit');
      put(MESSAGES, PATCHED);
      await answered();
    }
    rmSync(code(MESSAGES));
    await refused('tool_limit:code_no_limit');
    await w.restart();
    await refused('tool_limit:code_no_limit');
  });
});
