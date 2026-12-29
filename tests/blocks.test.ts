// The common part of the gate does not know a block (R21.4), and no block reaches another or the
// network. These checks read the source; tests/boundary.test.ts holds who may use the network at
// all. The last one runs a gate with a made-up second block, to see that each gets its own.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterAll, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { FakeClock } from '../fakes/clock.ts';
import type { Opened } from '../src/gate/block.ts';
import { BLOCKS, type AnyBlock } from '../src/gate/blocks/index.ts';
import { CalendarGuard } from '../src/gate/calendar-guard.ts';
import { Gate } from '../src/gate/gate.ts';
import { createState, StopState } from '../src/gate/stop.ts';

const source = fileURLToPath(new URL('../src', import.meta.url));

/** Files of the common part that may use a block's words, and why. */
const EXEMPT: Record<string, string> = {
  'gate/log.ts': 'the stored entries have had a field "eventId" from the start (R21.2)',
  'gate/settings.ts': 'the owner\'s file has the keys "calendar" and "guests" (R21.3)',
  'gate/connect.ts': 'it alone makes the Google connection (R1.6)',
};

/** Of every listed block: its operations and policy actions. */
const NAMES = BLOCKS.flatMap((block) => [...block.operations.keys(), ...block.actions]);
/**
 * Fields of the calendar's requests, proposals and events. Left out, because the common part uses
 * them as plain words: start, end, from, to, title, description, location, range and timeZone.
 * The gate also still says "calendar" where it takes its connection, and an approval keeps
 * "shownOverlapIds".
 */
const FIELDS = [
  'eventId',
  'calendarId',
  'guests',
  'guestNames',
  'attendees',
  'organizer',
  'durationMinutes',
  'oldStart',
  'oldEnd',
  'transparency',
  'sendUpdates',
  'fingerprint',
  'visibility',
  'visibilityLost',
  'overlaps',
  'overlapCount',
];

const BLOCK_FILE = /^gate\/blocks\/([^/]+)\//;
/** The one list, which alone may name the blocks' files. */
const LIST = 'gate/blocks/index.ts';
/** From outside src/, what a block may import. None of these reaches the network. */
const PACKAGES = ['zod', 'node:crypto', 'node:fs', 'node:path'];
/** Of the gate's common files, those a block may take types of only. */
const TYPES_ONLY = ['gate/gate.ts', 'gate/requests.ts'];

const files = (root: string) =>
  readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts'))
    .map((name) => name.split(sep).join('/'));

/** Every identifier and every piece of text of a file. Comments are not among them. */
function words(tree: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) found.push(node.text);
    if (ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) found.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

/** What a file imports or exports from elsewhere, and whether only types of it. */
function imported(tree: ts.SourceFile): { from: string; types: boolean }[] {
  const found: { from: string; types: boolean }[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const from = node.moduleSpecifier;
      const types = ts.isImportDeclaration(node)
        ? node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
        : node.isTypeOnly;
      if (from && ts.isStringLiteral(from)) found.push({ from: from.text, types });
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      found.push({ from: (node.argument.literal as ts.StringLiteral).text, types: true });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [from] = node.arguments;
      found.push({ from: from && ts.isStringLiteral(from) ? from.text : '?', types: false });
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

function mayImport(block: string, to: string, types: boolean): boolean {
  if (!to.includes('/')) return PACKAGES.includes(to) || to === 'time.ts' || to === 'types.ts';
  if (to.startsWith(`gate/blocks/${block}/`) || to === `${block}/types.ts`) return true;
  // The connection is made by connect.ts, and the chat route holds the way to the user.
  if (to === 'gate/connect.ts' || to === 'gate/chat.ts') return false;
  return /^gate\/[^/]+$/.test(to) && (types || !TYPES_ONLY.includes(to));
}

/** Each breach under `root`, as "file: what". */
function breaches(root: string): string[] {
  const found: string[] = [];
  for (const file of files(root)) {
    const tree = ts.createSourceFile(
      file,
      readFileSync(join(root, file), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const report = (what: string) => found.push(`${file}: ${what}`);
    const block = BLOCK_FILE.exec(file)?.[1];
    for (const { from, types } of imported(tree)) {
      const to = from.startsWith('.') ? posix.join(posix.dirname(file), from) : from;
      if (block !== undefined) {
        if (!mayImport(block, to, types)) report(`imports ${from}`);
      } else if (file !== LIST && !EXEMPT[file] && !file.startsWith('calendar/')) {
        if (BLOCK_FILE.test(to) && to !== LIST) report(`imports ${from}`);
        if (to.startsWith('calendar/')) report(`imports ${from}`);
      }
    }
    if (block !== undefined || file === LIST || EXEMPT[file] || file.startsWith('calendar/')) {
      continue;
    }
    for (const word of words(tree)) {
      for (const name of NAMES) {
        if (new RegExp(`\\b${name}\\b`).test(word)) report(`names ${name}`);
      }
      if (FIELDS.includes(word)) report(`names ${word}`);
    }
  }
  return found;
}

const folders: string[] = [];
afterAll(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

function planted(file: string, text: string): string[] {
  const root = mkdtempSync(join(tmpdir(), 'inky-blocks-'));
  folders.push(root);
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
  return breaches(root);
}

describe('the common part and the blocks are apart (R21.4)', () => {
  test('the source keeps to it', () => {
    expect(files(source)).toEqual(expect.arrayContaining(['gate/gate.ts', 'gate/send.ts', LIST]));
    expect(breaches(source)).toEqual([]);
  });

  test('every exempt file is there, and every listed field is one of the calendar', () => {
    expect(files(source)).toEqual(expect.arrayContaining(Object.keys(EXEMPT)));
    const calendar = files(source)
      .filter((file) => file.startsWith('gate/blocks/calendar/') || file.startsWith('calendar/'))
      .flatMap((file) =>
        words(
          ts.createSourceFile(
            file,
            readFileSync(join(source, file), 'utf8'),
            ts.ScriptTarget.Latest,
            true,
          ),
        ),
      );
    expect(FIELDS.filter((field) => !calendar.includes(field))).toEqual([]);
  });

  test.each<[string, string]>([
    ['gate/gate.ts', "if (request.name === 'create_event') run();"],
    ['gate/send.ts', 'const elsewhere = proposal.calendarId;'],
    ['gate/approvals.ts', 'type Proposal = { eventId?: string };'],
    ['gate/chat.ts', 'const text = `Action: ${name} undo_move`;'],
    ['gate/message.ts', "const rule = 'read_calendar.solo';"],
    ['main.ts', 'say(response.guests);'],
    ['gate/gate.ts', "import { words } from './blocks/calendar/question.ts';"],
    ['gate/gate.ts', "import type { Reader } from './blocks/calendar/index.ts';"],
    ['gate/send.ts', "import type { CalEvent } from '../calendar/types.ts';"],
    ['gate/blocks/films/index.ts', "import { calendar } from '../calendar/index.ts';"],
    ['gate/blocks/films/index.ts', "import type { Proposal } from '../calendar/operations.ts';"],
    ['gate/blocks/films/index.ts', "import { BLOCKS } from '../index.ts';"],
    ['gate/blocks/films/index.ts', "await import('../calendar/read.ts');"],
    ['gate/blocks/films/index.ts', "import type { CalEvent } from '../../../calendar/types.ts';"],
    ['gate/blocks/calendar/read.ts', "import { G } from '../../../calendar/google.ts';"],
    ['gate/blocks/calendar/read.ts', "import { sendOnce } from '../../../google/http.ts';"],
    ['gate/blocks/calendar/read.ts', "import { T } from '../../../chat/telegram.ts';"],
    ['gate/blocks/calendar/read.ts', "import https from 'node:https';"],
    ['gate/blocks/calendar/read.ts', "import { createServer } from 'node:net';"],
    ['gate/blocks/calendar/read.ts', "import { connectGate } from '../../connect.ts';"],
    ['gate/blocks/calendar/read.ts', "import { Gate } from '../../gate.ts';"],
  ])('a breach planted in %s is found: %s', (file, text) => {
    expect(planted(file, text)).not.toEqual([]);
  });

  test.each<[string, string]>([
    ['gate/gate.ts', "// create_event and eventId\nimport { BLOCKS } from './blocks/index.ts';"],
    ['gate/blocks/films/index.ts', "import { z } from 'zod'; import './read.ts';"],
    ['gate/blocks/films/index.ts', "import type { Gate } from '../../gate.ts';"],
    ['gate/blocks/films/index.ts', "import { decide } from '../../decide.ts';"],
    ['gate/blocks/films/index.ts', "import type { Film } from '../../../films/types.ts';"],
  ])('what is allowed in %s passes: %s', (file, text) => {
    expect(planted(file, text)).toEqual([]);
  });
});

describe('each request reaches the block it belongs to', () => {
  const words = { ...BLOCKS[0]!.words };
  const run = vi.fn<Opened<unknown, unknown>['run']>(async () => ({
    status: 'ok',
    actionId: 'ring',
    result: { rang: true },
  }));
  const approved = vi.fn<Opened<unknown, unknown>['approved']>(async ({ actionId }) => ({
    kind: 'stop',
    response: { status: 'needs_input', actionId, message: 'rung' },
  }));
  /** Listed first, so that taking the first block for every request is noticed. */
  const bell: AnyBlock = {
    name: 'bell',
    noun: 'your bell',
    operations: new Map([['ring_bell', { fields: z.strictObject({}), description: 'Rings.' }]]),
    actions: ['ring'],
    outsideText: [],
    data: { reads: 'Nothing.', keeps: 'Nothing.', wants: [] },
    words,
    open: () => ({ run, approved }),
  };

  function gate(): Gate {
    const folder = mkdtempSync(join(tmpdir(), 'inky-blocks-'));
    folders.push(folder);
    const clock = new FakeClock();
    const stopPath = join(folder, 'stop.json');
    createState(stopPath, clock);
    const file = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
    const made = new Gate({
      clock,
      log: { write: () => {} },
      guard: new CalendarGuard(new StopState(stopPath, clock)),
      config: {
        policyPath: file('policy.yaml'),
        settingsPath: file('config.example/settings.example.yaml'),
      },
      undoPath: join(folder, 'undo.json'),
      blocks: [bell, ...BLOCKS],
    });
    made.start();
    return made;
  }

  const ctx = { conversation: 'c' };

  test('an operation, also "undo"', async () => {
    const made = gate();
    expect(await made.handle('ring_bell', {}, ctx)).toMatchObject({ result: { rang: true } });
    // The calendar's own answers: it has no connection here, and it is the one that can undo.
    expect(await made.handle('cancel_event', { eventId: 'abc' }, ctx)).toMatchObject({
      reason: 'not_connected',
    });
    expect(await made.handle('undo', {}, ctx)).toMatchObject({ reason: 'not_connected' });
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('its words, its noun and an approved action', async () => {
    const made = gate();
    expect(made.words('ring')).toBe(words);
    expect(made.words('create_event')).toBe(BLOCKS[0]!.words);
    expect(made.noun).toBe('your bell or your calendar');
    let code = '';
    await made.askUser(
      { actionId: 'a', proposal: { action: 'ring' }, rule: 'ring' },
      async (approval) => void (code = approval.code),
    );
    expect(await made.answer(code, 'yes')).toMatchObject({ response: { message: 'rung' } });
    await made.askUser(
      { actionId: 'b', proposal: { action: 'cancel_event' }, rule: 'cancel_event' },
      async (approval) => void (code = approval.code),
    );
    // The calendar's own check answers: these settings name no calendar.
    expect(await made.answer(code, 'yes')).toMatchObject({
      response: { reason: 'not_connected' },
    });
    expect(approved).toHaveBeenCalledTimes(1);
  });
});
