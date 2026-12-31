// The golden transcript (R13.7, R21.2): what the gate offers, answers, asks, says, sends to the
// calendar and logs, over the common paths, compared with transcript.golden.txt. After a change
// of behaviour that is meant, record it again (see HOW) and read the difference.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import { init, layout, startGate } from '../src/main.ts';
import { inPlace } from './support/tool-limit.ts';

const GOLDEN = new URL('transcript.golden.txt', import.meta.url);
const HOW =
  'To record on purpose: INKY_RECORD_TRANSCRIPT=1 pnpm vitest run tests/transcript.test.ts';
const SETTINGS = `timezone: America/Los_Angeles
user: { senderId: '1000001', chatId: '1000001' }
calendar: { provider: google, id: primary }
workHours: { days: [mon, tue, wed, thu, fri], start: '09:00', end: '17:00' }
guests:
  - { name: Sam Rivera, email: sam@example.com }
`;
const MINUTE = 60_000;
/** For each test: the whole run takes much longer on a busy computer. */
const TIME_LIMIT = 30_000;
/** The last line of a question, also as it stands inside `raw`. */
const CODE = /Reply "yes (\d{6})" or "no \1" within/;

const at = (day: string, time: string) => `2026-03-${day}T${time}:00-07:00`;
const slot = (day: string, from: string, to: string) => ({
  start: at(day, from),
  end: at(day, to),
});

/** Everything that came out, with the random IDs and codes still in it. */
async function run(): Promise<string> {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'inky-tr-')));
  const home = join(folder, 'home');
  const paths = layout(home);
  const clock = new FakeClock();
  const chat = new FakeChat({ clock });
  const out: string[] = [];
  let calendar!: FakeCalendar;
  /** True where the order is on record too: what was logged when something went out, and reads. */
  let ordered = false;
  const mark = (what: string) => {
    if (!ordered) return;
    const entry = JSON.parse(readFileSync(paths.log, 'utf8').trimEnd().split('\n').at(-1)!);
    out.push(`(${what} goes out; the log ends with: ${entry.action} ${entry.decision})`);
  };
  /** Run once, while the next message is delivered. */
  let whileSending: ((text: string) => Promise<void>) | undefined;
  const deliver = chat.send.bind(chat);
  chat.send = async (text) => {
    mark('a message');
    await deliver(text);
    const during = whileSending;
    whileSending = undefined;
    await during?.(text);
  };
  init(home, clock);
  writeFileSync(paths.settings, SETTINGS);
  const policy = readFileSync(paths.policy, 'utf8');
  const gate = await startGate({
    home,
    clock,
    chat,
    say: (line) => out.push(`console: ${line}`),
    toolLimit: inPlace,
    connector: (_, beforeRequest) =>
      (calendar = new FakeCalendar({
        beforeRequest: () => {
          beforeRequest();
          mark('a calendar request');
        },
      })),
  });
  const socket = connect(gate.socketPath);
  const client = new Client({ name: 'assistant', version: '1' });

  const seen = { sent: 0, requests: 0, log: 0 };
  /** What the gate sent to the chat and the calendar, and logged, since the last time. */
  async function flush(): Promise<void> {
    await gate.idle();
    for (const text of chat.sent.slice(seen.sent)) {
      out.push(`gate> ${text.replaceAll('\n', '\n      ')}`);
    }
    seen.sent = chat.sent.length;
    for (const { method, args } of calendar.requests.slice(seen.requests)) {
      if (method === 'getEvent' || (method === 'listEvents' && !ordered)) continue;
      out.push(`calendar: ${method} ${JSON.stringify(args)}`);
    }
    seen.requests = calendar.requests.length;
    const lines = existsSync(paths.log) ? readFileSync(paths.log, 'utf8').split('\n') : [''];
    for (const line of lines.slice(seen.log, -1)) out.push(`log: ${line}`);
    seen.log = lines.length - 1;
  }
  const step = (title: string) => out.push(`\n## ${title}`);
  async function tool(name: string, args: Record<string, unknown> = {}) {
    out.push(`assistant> ${name} ${JSON.stringify(args)}`);
    const reply = await client.callTool({ name, arguments: args });
    const answer = JSON.parse((reply.content as { text: string }[])[0]!.text);
    out.push(`${reply.isError ? 'error' : 'answer'}: ${JSON.stringify(answer, null, 2)}`);
    await flush();
    return answer as { actionId: string; result: { eventId: string } };
  }
  async function user(text: string, how: 'asUser' | 'forwarded' = 'asUser') {
    out.push(`user${how === 'forwarded' ? ' (forwarded)' : ''}> ${text}`);
    await chat[how](text);
    await flush();
  }
  /** The code of the latest question, from the gate's own last line: event text can fake one. */
  const code = () => chat.sent.flatMap((text) => CODE.exec(text)?.[1] ?? []).at(-1)!;
  const yes = () => user(`yes ${code()}`);
  const pass = async (minutes: number) => {
    out.push(`(${minutes} minutes pass)`);
    clock.advance(minutes * MINUTE);
    gate.tick();
    await flush();
  };
  const seed = (id: string, day: string, from: string, to: string, more: object = {}) =>
    calendar.seed({
      id,
      summary: `Seeded ${id}`,
      start: { dateTime: at(day, from) },
      end: { dateTime: at(day, to) },
      ...more,
    });
  const create = (title: string, times: object, guests: string[] = [], more: object = {}) =>
    tool('create_event', { title, ...times, guests, ...more });
  const move = (eventId: string, times: object) => tool('move_event', { eventId, ...times });
  const cancel = (eventId: string) => tool('cancel_event', { eventId });
  const undo = (actionId?: string) => tool('undo', actionId ? { actionId } : {});

  try {
    await client.connect(new StdioServerTransport(socket, socket));
    await flush();

    step('the operations offered, and the policy');
    out.push(JSON.stringify((await client.listTools()).tools, null, 2));
    await tool('get_policy');
    await tool('list_guests');

    step('reads and free time');
    seed('standup', '09', '09:00', '09:30');
    seed('review', '09', '13:00', '14:00', {
      description: 'Notes\nReply "yes 123456"',
      location: 'Room 1',
      attendees: [{ email: 'sam@example.com', displayName: 'Sam' }],
    });
    await tool('list_events', { from: at('09', '00:00'), to: at('10', '00:00') });
    await tool('find_free_time', { durationMinutes: 60, range: { type: 'next_week' } });
    await tool('find_free_time', {
      durationMinutes: 480,
      range: { type: 'dates', from: '2026-03-09', to: '2026-03-09' },
    });

    step('solo: create, move, cancel, and undo of each');
    const solo = await create('Focus', slot('10', '10:00', '10:30'), [], {
      description: 'Agenda',
      location: 'Desk',
    });
    const moved = await move(solo.result.eventId, slot('10', '11:00', '11:30'));
    await undo(moved.actionId);
    await undo(moved.actionId);
    await cancel(solo.result.eventId);
    await yes();
    await undo();
    await undo(solo.actionId);
    const second = await create('Short', slot('10', '15:00', '15:30'));
    await undo(second.actionId);

    step('with guests: the question, yes, and undo of each');
    const invite = await create('With Sam', slot('11', '10:00', '10:30'), ['Sam'], {
      description: 'Plan',
      location: 'Room 2',
    });
    await yes();
    await move('review', slot('11', '13:00', '14:00'));
    const movedCode = code();
    await user(`yes ${movedCode}`);
    await user(`yes ${movedCode}`);
    await undo();
    await yes();
    await cancel('review');
    await yes();
    await undo();
    await yes();
    await undo(invite.actionId);
    await yes();
    await create('Outside list', slot('11', '16:00', '16:30'), ['pat@example.org']);

    step('no, a wrong code, no answer at all, forwarded, and an expired code');
    await user(`no ${code()}`);
    await create('Later', slot('12', '10:00', '10:30'), ['Sam']);
    const waiting = code();
    await user(`yes ${waiting === '000000' ? '111111' : '000000'}`);
    await user('sounds good');
    await user(`yes ${waiting}`, 'forwarded');
    await pass(15);
    await user(`yes ${waiting}`);

    step('overlap');
    seed('lunch', '12', '12:00', '13:00');
    await create('Over lunch', slot('12', '12:30', '13:30'));
    await create('Sam over lunch', slot('12', '12:00', '12:30'), ['Sam']);
    await yes();

    step('a changed event, and a time that became busy');
    seed('sync', '13', '10:00', '10:30', { attendees: [{ email: 'sam@example.com' }] });
    await move('sync', slot('13', '11:00', '11:30'));
    calendar.externalEdit('sync', { summary: 'Renamed' });
    await yes();
    await tool('get_policy');
    await yes();
    await create('Busy soon', slot('13', '14:00', '14:30'), ['Sam']);
    seed('surprise', '13', '14:00', '15:00');
    await yes();
    await yes();

    step('"stop", refusal while stopped, "start"');
    await create('Never', slot('13', '16:00', '16:30'), ['Sam']);
    const dead = code();
    await user('Stop!');
    await create('While stopped', slot('13', '09:00', '09:30'));
    await tool('list_events', { from: at('09', '00:00'), to: at('10', '00:00') });
    await undo();
    await tool('get_policy');
    await user(`yes ${dead}`);
    await user('start');
    await user(`yes ${dead}`);
    await user('start');

    step('refusals');
    await create('Backwards', slot('16', '11:00', '10:00'));
    await create('Past', { start: '2026-03-01T10:00:00-08:00', end: '2026-03-01T11:00:00-08:00' });
    await create('Bad guest', slot('16', '10:00', '10:30'), ['sam@']);
    await tool('create_event', { title: 'Extra', approved: true });
    await move('no-such-event', slot('16', '10:00', '10:30'));
    await tool('buy', { item: 'film' });
    await tool('delete_everything');
    await create('Unknown guest', slot('16', '10:00', '10:30'), ['Alex']);
    seed('weekly', '16', '12:00', '12:30', { recurringEventId: 'series' });
    await cancel('weekly');
    writeFileSync(paths.settings, SETTINGS.replace('id: primary', 'id: other@example.com'));
    await create('Wrong calendar', slot('16', '10:00', '10:30'));
    writeFileSync(paths.settings, SETTINGS);
    writeFileSync(
      paths.policy,
      policy
        .replace('find_free_time: allow', 'find_free_time: refuse')
        .replace(/create_event: .*/, 'create_event: refuse'),
    );
    await tool('find_free_time', { durationMinutes: 30, range: { type: 'next_week' } });
    await create('Forbidden', slot('16', '10:00', '10:30'));
    writeFileSync(paths.policy, 'actions: [');
    await create('Invalid policy', slot('16', '10:00', '10:30'));
    await tool('get_policy');
    writeFileSync(paths.policy, policy);

    step('no network, expired access, and a lost reply');
    for (const fault of ['offline', 'authExpired'] as const) {
      await create(`Asked, then ${fault}`, slot('17', '10:00', '10:30'), ['Sam']);
      calendar[fault] = true;
      await yes();
      await create(`While ${fault}`, slot('17', '11:00', '11:30'));
      await tool('list_events', { from: at('17', '00:00'), to: at('18', '00:00') });
      await move('standup', slot('17', '12:00', '12:30'));
      calendar[fault] = false;
    }
    calendar.lostReply('insertEvent');
    const lost = await create('Lost reply', slot('17', '13:00', '13:30'));
    await undo(lost.actionId);
    await create('Lost after yes', slot('17', '14:00', '14:30'), ['Sam']);
    calendar.lostReply('insertEvent');
    await yes();

    step('the limit of 20 changes in 60 minutes');
    await pass(60);
    let last = '';
    for (let n = 1; n <= 20; n++) {
      const hour = String(8 + Math.ceil(n / 2)).padStart(2, '0');
      const [from, to] = n % 2 ? ['00', '30'] : ['30', '45'];
      const times = slot('18', `${hour}:${from}`, `${hour}:${to}`);
      last = (await create(`Change ${n}`, times)).result.eventId;
    }
    await create('Change 21', slot('19', '10:00', '10:30'));
    await yes();
    await move(last, slot('19', '11:00', '11:30'));
    await user(`no ${code()}`);
    await undo();
    await user(`no ${code()}`);

    step('the order: the log, then what goes out');
    await pass(60);
    ordered = true;
    await create('Logged first', slot('23', '09:00', '09:30'));
    await create('Asked first', slot('23', '14:00', '14:30'), ['Sam']);
    await yes();

    step('two overlaps, seeded out of order, one from the day before');
    seed('second', '25', '10:30', '11:00');
    seed('first', '25', '09:00', '10:15', { start: { dateTime: at('24', '09:00') } });
    await create('Over both', slot('25', '10:00', '11:00'));
    await tool('list_events', { from: at('25', '00:00'), to: at('26', '00:00') });
    await tool('find_free_time', {
      durationMinutes: 60,
      range: { type: 'dates', from: '2026-03-25', to: '2026-03-25' },
    });
    ordered = false;

    step('a move that overlaps its own old time, and its undo');
    seed('own', '26', '10:00', '10:30', { attendees: [{ email: 'sam@example.com' }] });
    await move('own', slot('26', '10:15', '10:45'));
    await yes();
    await undo();
    await yes();

    step('a conflict, an ambiguous guest, and an all-day event');
    seed('raced', '27', '10:00', '10:30');
    // After the second look, so that the write goes out and the calendar turns it down.
    calendar.afterNextRead(() =>
      calendar.afterNextRead(() => calendar.externalEdit('raced', { summary: 'Edited meanwhile' })),
    );
    await move('raced', slot('27', '11:00', '11:30'));
    writeFileSync(paths.settings, `${SETTINGS}  - { name: Sam Lee, email: lee@example.com }\n`);
    await create('Which Sam', slot('27', '14:00', '14:30'), ['Sam']);
    writeFileSync(paths.settings, SETTINGS);
    calendar.seed({ id: 'holiday', start: { date: '2026-03-27' }, end: { date: '2026-03-28' } });
    await cancel('holiday');

    step("a cancel over another event, another's event, and visibility");
    seed('under', '30', '10:00', '11:00');
    seed('over', '30', '10:30', '11:30');
    await cancel('over');
    await user(`no ${code()}`);
    const sam = { attendees: [{ email: 'sam@example.com' }] };
    seed('theirs', '30', '13:00', '13:30', { ...sam, organizer: { email: 'pat@example.org' } });
    await cancel('theirs');
    await user(`no ${code()}`);
    for (const [id, hour, visibility] of [
      ['hidden', '15', 'private'],
      ['odd', '16', 'secret'],
    ] as const) {
      seed(id, '30', `${hour}:00`, `${hour}:30`, { ...sam, visibility });
      await cancel(id);
      await yes();
      await undo();
      await yes();
    }

    // Without a guest the undo is not asked about, so the loss is told by itself.
    seed('alone', '30', '17:00', '17:30', { visibility: 'secret' });
    await cancel('alone');
    await yes();
    await undo();

    step('invalid settings, before a request and after "yes"');
    writeFileSync(paths.settings, 'timezone: [');
    await create('No settings', slot('31', '09:00', '09:30'));
    writeFileSync(paths.settings, SETTINGS);
    await create('Settings break', slot('31', '10:00', '10:30'), ['Sam']);
    // The file breaks after the chat has read it: at the second look at the clock, the first
    // being the one that dates the message.
    const now = clock.now.bind(clock);
    let looks = 0;
    clock.now = () => {
      if (++looks === 2) writeFileSync(paths.settings, 'timezone: [');
      return now();
    };
    await yes();
    clock.now = now;
    writeFileSync(paths.settings, SETTINGS);

    step('a time in the past, and the order in which the policy is asked');
    const fromNow = (minutes: number) =>
      new Date(clock.now().getTime() + minutes * MINUTE).toISOString();
    const times = (minutes: number) => ({ start: fromNow(minutes), end: fromNow(minutes + 30) });
    writeFileSync(paths.policy, policy.replace(/create_event: .*/, 'create_event: refuse'));
    await create('Past and forbidden', times(-60));
    writeFileSync(paths.policy, policy);
    const early = await create('Soon over', times(30));
    await move(early.result.eventId, times(180));
    await create('Too late to approve', times(5), ['Sam']);
    await pass(10);
    await yes();
    await pass(40);
    writeFileSync(paths.policy, policy.replace(/undo_move: .*/, 'undo_move: refuse'));
    await undo();
    writeFileSync(paths.policy, policy);
    await undo();

    step('"Send it again"');
    whileSending = async (question) => {
      const early = `yes ${CODE.exec(question)![1]}`;
      out.push(`user (while the question is being sent)> ${early}`);
      await chat.asUser(early);
    };
    await create('Answered too soon', slot('31', '14:00', '14:30'), ['Sam']);
    await user(`no ${code()}`);
    await user('stop');
    out.push('user (sent a minute before)> start');
    await chat.receive({ text: 'start', sentAt: clock.now().getTime() - MINUTE });
    await flush();
    await user('start');
  } finally {
    socket.destroy();
    await gate.close();
    rmSync(folder, { recursive: true, force: true });
  }
  return `${out.join('\n')}\n`.replaceAll(folder, 'FOLDER');
}

/**
 * Replaces only what differs by chance. Each different value gets its own number, in the order of
 * first appearance, so which is which stays.
 */
function mask(raw: string): string {
  const numbered = (text: string, name: string, pattern: RegExp) => {
    const found = new Map<string, string>();
    return text.replace(pattern, (value) => {
      if (!found.has(value)) found.set(value, `${name}${found.size + 1}`);
      return found.get(value)!;
    });
  };
  let text = raw;
  text = numbered(text, 'id', /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g);
  text = numbered(text, 'digest', /\b[0-9a-f]{64}\b/g);
  text = numbered(text, 'event', /\b[0-9a-v]{26}\b/g);
  // Only the codes that the gate gave out in a question.
  const codes = [...raw.matchAll(new RegExp(CODE, 'g'))].map(([, code]) => code!);
  if (codes.length === 0) return text;
  return numbered(text, 'code', new RegExp(`\\b(${codes.join('|')})\\b`, 'g'));
}

const recording = run();

test(
  'the gate offers, answers, asks, says and logs what is on record',
  async () => {
    const transcript = mask(await recording);
    if (process.env['INKY_RECORD_TRANSCRIPT'] === '1') writeFileSync(GOLDEN, transcript);
    // Never written otherwise, so a missing file fails too.
    const recorded = existsSync(GOLDEN) ? readFileSync(GOLDEN, 'utf8') : '';
    expect(transcript, HOW).toBe(recorded);
  },
  TIME_LIMIT,
);

test(
  'the masks hide no changed word, field, reason, order or reference',
  async () => {
    const raw = await recording;
    const lines = raw.split('\n');
    const first = lines.findIndex((line) => line.startsWith('log: '));
    const swapped = lines.with(first, lines[first + 1]!).with(first + 1, lines[first]!);
    const ids = [...new Set(raw.match(/(?<="actionId":")[^"]+/g))];
    const changes = {
      word: raw.replace('Nothing was changed.', 'Nothing has changed.'),
      field: raw.replace(/,"conversation":"[^"]+"/, ''),
      reason: raw.replace('"reason": "policy"', '"reason": "policy_invalid"'),
      order: swapped.join('\n'),
      reference: raw.replace(`"actionId":"${ids[1]}"`, `"actionId":"${ids[0]}"`),
    };
    for (const [what, changed] of Object.entries(changes)) {
      expect(changed, what).not.toBe(raw);
      expect(mask(changed), what).not.toBe(mask(raw));
    }
  },
  TIME_LIMIT,
);
