import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import { CalendarGuard } from '../src/gate/calendar-guard.ts';
import { createCount } from '../src/gate/limit.ts';
import { ChatRoute } from '../src/gate/chat.ts';
import { Gate } from '../src/gate/gate.ts';
import { ActionLog } from '../src/gate/log.ts';
import { StopState } from '../src/gate/stop.ts';

const example = readFileSync(
  new URL('../config.example/settings.example.yaml', import.meta.url),
  'utf8',
)
  .replace('provider: none', 'provider: google')
  .replace(
    /guests:\n[\s\S]*$/,
    `guests:
  - { name: Sam Rivera, email: sam@example.com }
  - { name: Kim Park, email: kim@example.com }
  - { name: Kim Lee, email: kim.lee@example.org }
`,
  );
const shipped = readFileSync(new URL('../policy.yaml', import.meta.url), 'utf8');

let folder: string;
let calendar: FakeCalendar;
let chat: FakeChat;
let gate: Gate;
let route: ChatRoute;

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'inky-guests-')));
  const settingsPath = join(folder, 'settings.yaml');
  const policyPath = join(folder, 'policy.yaml');
  writeFileSync(policyPath, shipped);
  writeFileSync(settingsPath, example);
  writeFileSync(join(folder, 'id'), '11111111-1111-4111-8111-111111111111\n');
  const stopPath = join(folder, 'stop.json');
  writeFileSync(stopPath, '{"stopped":false,"since":"2026-03-02T18:00:00.000Z"}\n');
  const clock = new FakeClock();
  createCount(join(folder, 'limit.json'), clock);
  const log = new ActionLog(join(folder, 'actions.jsonl'), clock);
  const guard = new CalendarGuard(new StopState(stopPath, clock));
  calendar = new FakeCalendar({ beforeRequest: guard.beforeRequest });
  chat = new FakeChat({ clock });
  const undoPath = join(folder, 'undo.json');
  gate = new Gate({ clock, log, guard, calendar, undoPath, config: { policyPath, settingsPath } });
  route = new ChatRoute({ gate, port: chat, clock, log, settingsPath });
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

const create = (guests: string[]) =>
  gate.handle(
    'create_event',
    {
      title: 'Planning',
      start: '2026-03-09T10:00:00-07:00',
      end: '2026-03-09T10:30:00-07:00',
      guests,
    },
    { conversation: 'c' },
  );
const guestLines = () =>
  chat.sent
    .at(-1)!
    .split('\n')
    .filter((line) => line.startsWith('Guest'));

describe('guest names are looked up (R7.9)', () => {
  test.each(['Sam', 'sam rivera', 'SAM RIVERA', ' Sam '])('%j is Sam', async (name) => {
    expect(await create([name])).toMatchObject({ status: 'pending_approval' });
    expect(guestLines()).toEqual(['Guest: «sam@example.com»']);
  });

  test('a full name picks one of two', async () => {
    await create(['Kim Lee']);
    expect(guestLines()).toEqual(['Guest: «kim.lee@example.org»']);
  });

  test('a guest given twice is invited once', async () => {
    await create(['Sam', 'SAM@example.com']);
    expect(guestLines()).toHaveLength(1);
  });

  test('an address outside the list is flagged, one inside is not', async () => {
    await create(['lee@example.net', 'sam@example.com']);
    expect(guestLines()).toEqual([
      'Guest: «lee@example.net» (not in your list)',
      'Guest: «sam@example.com»',
    ]);
  });

  test.each<[string, string]>([
    ['Kim', 'matches several people'],
    ['Pat', 'Nobody in your guest list'],
    ['Rivera', 'Nobody'],
    ['Sa', 'Nobody'],
    // Look-alike and invisible characters never make an address (T2 review).
    ['sam\uFF20example.com', 'Nobody'],
    ['\u3164', 'Nobody'],
    ['Sam\u3164', 'Nobody'],
  ])('%j is a question, never a guess', async (name, words) => {
    const response = await create(['sam@example.com', name]);
    await route.idle();
    expect(response).toMatchObject({
      status: 'needs_input',
      message: expect.stringContaining(words),
    });
    expect(chat.sent).toEqual([(response as { message: string }).message]);
    expect(chat.sent[0]).not.toContain('\u3164');
    expect(calendar.requests).toEqual([]);
    expect(gate.openApprovals()).toEqual([]);
  });

  test('where creating is refused, nobody is asked', async () => {
    writeFileSync(
      join(folder, 'policy.yaml'),
      'version: 1\nlimits: { changes_without_code_per_hour: 20 }\nactions: {}\n',
    );
    expect(await create(['Pat'])).toMatchObject({ status: 'refused', reason: 'policy' });
    expect(chat.sent).toEqual([]);
  });
});
