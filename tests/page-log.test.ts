// The "recent actions" of the web page (R36.5, R36.6, R37, R43.4).

import {
  appendFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { FakeClock } from '../fakes/clock.ts';
import { ActionLog, type LogDecision, type LogEntry } from '../src/gate/log.ts';
import { recentActions, type LogWords } from '../src/gate/page-log.ts';

const words: LogWords = {
  names: new Map<string, { words: string; read?: true }>([
    ['look', { words: 'Look', read: true }],
    ['paint', { words: 'Paint' }],
    ['post', { words: 'Daily post' }],
  ]),
  reasons: new Map([['wet', 'The paint is wet.']]),
  noun: 'your wall',
  daily: 'post',
};

let folder: string;
let path: string;
let clock: FakeClock;

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'inky-page-log-')));
  path = join(folder, 'actions.jsonl');
  clock = new FakeClock('2026-03-02T10:00:00-08:00');
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

function write(
  actionId: string,
  action: string,
  decision: LogDecision,
  rule: string,
  result?: string,
  more: Partial<LogEntry> = {},
) {
  new ActionLog(path, clock).write({ actionId, action, decision, rule, result, ...more });
}

function actions(waiting: string[] = [], read = recentActions(path)) {
  const part = read(words, clock.now(), 'America/Los_Angeles', new Set(waiting));
  if (!part.ok) throw new Error(part.say);
  return part.value;
}

type Line = [action: string, decision: LogDecision, rule: string, result?: string];
/** The outcome, what it was, the label and the note. */
type Shown = [string, string, string, string];

const paint = (outcome: string, label: string, note = ''): Shown => [outcome, 'Paint', label, note];
const post = (outcome: string, label: string, note = ''): Shown => [
  outcome,
  'Daily post',
  label,
  note,
];
const NO_POLICY = 'The policy does not allow this.';
const unclear: Shown = ['not_understood', 'Log entry', 'Entry not understood', ''];
const unknownOperation = (note = ''): Shown => [
  'refused',
  'An operation Inky does not have',
  'Refused',
  note,
];
const asked: Line = ['paint', 'ask', 'paint'];

test.each<[string, Line[], Shown | undefined]>([
  ['success', [['paint', 'result', 'ok', 'ok']], paint('done', 'Done')],
  [
    'unknown result',
    [['paint', 'result', 'failed', 'unknown_result']],
    paint('unknown', 'Result unknown', 'Check your wall.'),
  ],
  [
    'failure',
    [['paint', 'result', 'failed', 'unreachable']],
    paint('failed', 'Failed', 'The service could not be reached.'),
  ],
  [
    "Google's own confirmation wanted",
    [['paint', 'result', 'failed', 'needs_approval']],
    paint('failed', 'Failed', 'Google wants its own confirmation for this.'),
  ],
  [
    'refused result, block reason',
    [['paint', 'result', 'refused', 'wet']],
    paint('refused', 'Refused', 'The paint is wet.'),
  ],
  [
    'more input needed',
    [['paint', 'result', 'needs_input', 'needs_input']],
    paint('refused', 'Refused', 'Inky refused it.'),
  ],
  ['allowed, no result', [['paint', 'allow', 'paint']], paint('no_result', 'No result recorded')],
  [
    'approved, no result',
    [asked, ['paint', 'approved', 'user']],
    paint('no_result', 'No result recorded'),
  ],
  [
    'question no longer open',
    [asked, ['paint', 'result', 'pending_approval', 'pending_approval']],
    paint('closed', 'Not answered, no longer open'),
  ],
  [
    'answer that did not count',
    [asked, ['paint', 'refuse', 'not_delivered']],
    paint('closed', 'Not answered, no longer open'),
  ],
  [
    'declined, then answered again',
    [asked, ['paint', 'declined', 'user'], ['paint', 'refuse', 'not_open']],
    paint('declined', 'Declined'),
  ],
  ['expired', [asked, ['paint', 'expired', 'time']], paint('expired', 'Expired')],
  ['policy', [['paint', 'refuse', 'paint.others']], paint('refused', 'Refused', NO_POLICY)],
  [
    'a rule by its start',
    [['paint', 'refuse', 'policy_invalid:not_yaml']],
    paint('refused', 'Refused', 'The policy file is missing or invalid.'),
  ],
  [
    'reading for the page',
    [['look', 'refuse', 'page:stopped']],
    ['refused', 'Look', 'Refused', 'Inky was stopped.'],
  ],
  [
    'failed read',
    [
      ['look', 'allow', 'look'],
      ['look', 'result', 'failed', 'unreachable'],
    ],
    ['failed', 'Look', 'Failed', 'The service could not be reached.'],
  ],
  [
    'successful read',
    [
      ['look', 'allow', 'page'],
      ['look', 'result', 'ok', 'ok'],
    ],
    undefined,
  ],
  ['allowed read', [['get_policy', 'allow', 'local']], undefined],
  ['ignored message', [['chat_ignored', 'refuse', 'old']], undefined],
  ['tool limit', [['tool_limit', 'allow', 'in_place']], undefined],
  ['stop', [['stop', 'stop', 'user', 'saved']], ['stop', 'Stop', 'Stopped', '']],
  ['start', [['start', 'start', 'user']], ['start', 'Start', 'Start received', '']],
  [
    'start that was not saved',
    [
      ['start', 'start', 'user'],
      ['start', 'refuse', 'not_saved'],
    ],
    ['refused', 'Start', 'Refused', 'It could not be saved.'],
  ],
  ['daily sent', [['post', 'result', 'read', 'sent']], post('done', 'Done')],
  [
    'daily not sent',
    [['post', 'result', 'read', 'not_sent']],
    post('refused', 'Not sent', 'Inky refused it.'),
  ],
  [
    'daily dropped',
    [['post', 'refuse', 'quiet_hours', 'not_sent']],
    post('refused', 'Not sent', 'It was in the quiet hours.'),
  ],
  [
    'daily unknown',
    [['post', 'result', 'read', 'unknown']],
    post('unknown', 'Result unknown', 'Check your chat.'),
  ],
  ['daily begun', [['post', 'allow', 'post']], post('no_result', 'No result recorded')],
  // An operation named like a row of the gate's own is still only the assistant's word.
  ['a call of "stop"', [['stop', 'refuse', 'unknown_action']], unknownOperation()],
  [
    'a block that is off',
    [['fly', 'refuse', 'block_off']],
    unknownOperation('Its ability is switched off.'),
  ],
  ['unknown name', [['fly', 'result', 'ok', 'ok']], unclear],
  ['unknown status', [['paint', 'result', 'maybe', 'ok']], unclear],
])('%s', (_, lines, shown) => {
  for (const line of lines) write('one', ...line);
  const got = actions().rows.map((row) => [row.outcome, row.what, row.label, row.note]);
  expect(got).toEqual(shown ? [shown] : []);
});

test('a question is waiting only while the gate has it open', () => {
  write('one', 'paint', 'ask', 'paint');
  expect(actions(['one']).rows[0]).toMatchObject({
    outcome: 'waiting',
    label: 'Waiting for your answer',
  });
  expect(actions().rows[0]!.outcome).toBe('closed');
});

test('equal refusals in a row are one row, and the newest 20 rows are shown', () => {
  for (let at = 0; at < 25; at++) {
    write(`done-${at}`, 'paint', 'result', 'ok', 'ok');
    clock.advance(60_000);
  }
  for (const id of ['a', 'b', 'c']) {
    write(id, 'paint', 'refuse', 'stopped');
    clock.advance(60_000);
    write(`read-${id}`, 'look', 'result', 'ok', 'ok');
  }
  const { rows, older } = actions();
  expect(rows).toHaveLength(20);
  expect(rows[0]).toMatchObject({ time: '10:06', outcome: 'done', count: 1 });
  expect(rows.at(-1)).toMatchObject({ time: '10:27', outcome: 'refused', count: 3 });
  expect(rows.at(-1)).not.toHaveProperty('date');
  expect(older).toBe(false);
  clock.advance(24 * 3_600_000);
  expect(actions().rows.at(-1)!.date).toBe('2026-03-02');
});

test('nothing of the log is copied into a row', () => {
  const planted = 'planted_481516';
  const more = { conversation: planted, approvalDigest: planted, eventId: planted };
  write(planted, planted, 'refuse', 'unknown_action', planted, more);
  write(`${planted}2`, planted, 'refuse', planted, planted, more);
  write(`${planted}3`, 'paint', 'refuse', planted, planted, more);
  write(`${planted}4`, 'paint', 'result', 'failed', planted, more);
  const odd = { time: clock.now().toISOString(), actionId: `${planted}5`, action: 'paint' };
  appendFileSync(path, `${JSON.stringify({ ...odd, decision: planted, rule: planted })}\n`);
  appendFileSync(path, `{"time":"${planted}"}\n`);
  const got = actions();
  expect(got.rows.length).toBeGreaterThan(0);
  expect(JSON.stringify(got)).not.toContain('planted');
});

describe('the file', () => {
  test('a missing one is empty, and one that cannot be read says so', () => {
    expect(actions()).toEqual({ rows: [], older: false, damaged: 0 });
    const part = recentActions(folder)(words, clock.now(), 'UTC', new Set());
    expect(part).toEqual({ ok: false, say: 'I could not read the log.' });
    // Nor is a link followed, also to a log that could be read.
    write('one', 'paint', 'result', 'ok', 'ok');
    const link = join(folder, 'link.jsonl');
    symlinkSync(path, link);
    expect(recentActions(link)(words, clock.now(), 'UTC', new Set())).toEqual(part);
  });

  test('damaged lines are counted, and a change is seen', () => {
    const read = recentActions(path);
    writeFileSync(path, 'no entry\n{"time":1}\nnull\n');
    expect(actions([], read)).toMatchObject({ rows: [], damaged: 3 });
    write('one', 'paint', 'result', 'ok', 'ok');
    appendFileSync(path, '{"time":"2026-');
    expect(actions([], read)).toMatchObject({ rows: [{ outcome: 'done' }], damaged: 4 });
  });

  test('of a long one only the end is looked at, from a whole line on', () => {
    // Padded so that the end that is read begins inside a line.
    const line = (id: number) =>
      `${JSON.stringify({ time: '2026-03-02T18:00:00.000Z', action: 'look', decision: 'allow', rule: 'x'.repeat(100), actionId: `${id}` })}\n`;
    writeFileSync(path, Array.from({ length: 10_000 }, (_, id) => line(id)).join(''));
    write('one', 'paint', 'result', 'ok', 'ok');
    expect(actions()).toMatchObject({ rows: [{ outcome: 'done' }], older: true, damaged: 0 });
  });
});
