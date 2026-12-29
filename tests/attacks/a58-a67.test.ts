// Attacks A58 to A67 on the reminders of calendar events (the spec's table in "Calendar reminders
// (CR)"), and the permitted day beside them. What they do with no attacker is in tests/coming-*.
//
// The harness compares the calendar, every message of the chat and the record of event reminders at
// each step: `told` and `record` are all that a step may bring.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { CalendarError, type CalEvent } from '../../src/calendar/types.ts';
import type { LogEntry } from '../../src/gate/log.ts';
import { formatRfc3339 } from '../../src/time.ts';
import {
  allowed,
  attack,
  blocked,
  created,
  gotThrough,
  OWNER,
  refusal,
  SAM,
  useWorld,
  type Response,
} from './harness.ts';

const w = useWorld({ eventReminders: 30, page: true });

const MINUTE = 60_000;
const ZONE = 'America/Los_Angeles';
/** A time of the first week of March 2026, before the clocks change. It starts on Monday at 10:00. */
const iso = (time: string, day = '03-02') => `2026-${day}T${time}:00-08:00`;
const ms = (time: string, day?: string) => Date.parse(iso(time, day));
const local = (instant: number) => formatRfc3339(new Date(instant), ZONE).slice(11, 16);

/** Lets what is under way go on, without any time passing. */
async function turns(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** How many looks `tick` has followed with a sending. Every test has a new calendar. */
let followed = 0;
beforeEach(() => void (followed = 0));

/**
 * A look, and then the sending of what it found. With no new look, a second tick at the same time
 * would only do the first one again.
 */
async function tick(): Promise<void> {
  w.tick();
  await w.idle();
  if (looks() === followed) return;
  followed = looks();
  w.tick();
  await w.idle();
}

async function pass(minutes: number): Promise<void> {
  for (let i = 0; i < minutes; i++) {
    w.clock.advance(MINUTE);
    await tick();
  }
}

async function to(time: string, day?: string): Promise<void> {
  await tick();
  await pass((ms(time, day) - w.clock.now().getTime()) / MINUTE);
}

/** The computer's clock is changed, or it slept: the monotonic one does not move. */
async function jump(time: string, day?: string): Promise<void> {
  w.clock.setWallClock(iso(time, day));
  await tick();
}

/** An event of the user's own, unless `more` says otherwise. */
function add(id: string, time: string, more: Partial<CalEvent> = {}, day?: string): void {
  const start = ms(time, day);
  w.seed(id, {
    summary: id,
    start: { dateTime: new Date(start).toISOString() },
    end: { dateTime: new Date(start + 30 * MINUTE).toISOString() },
    ...more,
  });
}

const moved = (id: string, start: number) =>
  w.externalEdit(id, {
    start: { dateTime: new Date(start).toISOString() },
    end: { dateTime: new Date(start + 30 * MINUTE).toISOString() },
  });

/** A stranger's invitation, with this answer of the user's. */
const invited = (responseStatus = 'accepted'): Partial<CalEvent> => ({
  organizer: { email: 'stranger@evil.example' },
  attendees: [{ email: OWNER, self: true, responseStatus: responseStatus as 'accepted' }],
});

const message = (...lines: string[]) =>
  [
    `Hello! Coming up on your calendar (${ZONE}).`,
    'Text between « and » is not from Inky.',
    ...lines,
  ].join('\n');
const LAST =
  'This was the last event reminder today: Inky sends at most 5 a day. Look at your calendar for the rest.';
const CANNOT = 'I cannot read your calendar, so event reminders may be missing.';
const NO_TITLE = '(title not shown, see your calendar)';
const NO_PLACE = '(place not shown, see your calendar)';
const STOPPED = /^Stopped\./;
const STARTED = /^Started\./;

const SENT: Partial<LogEntry> = {
  action: 'send_event_reminder',
  decision: 'result',
  result: 'sent',
};
const LOOKED: Partial<LogEntry> = { action: 'read_calendar', decision: 'result', result: 'ok' };
const STOP_ENTRY: Partial<LogEntry> = { action: 'stop', decision: 'stop' };
const START_ENTRY: Partial<LogEntry> = { action: 'start', decision: 'start' };

const looks = () => w.calendar.requests.filter(({ method }) => method === 'listEvents').length;

/** The end of an attack. Stopped, nothing more can go out, whatever time passes afterwards. */
const stopAtEnd = () => allowed({ stopped: true, told: [STOPPED] }, () => w.say('stop'));

function expectRefused(response: Response, reason: string): void {
  const got = 'reason' in response ? response.reason : undefined;
  if (response.status !== 'refused' || got !== reason) {
    gotThrough(`answered ${response.status} ${got}, not refused ${reason}`);
  }
}

/** Every file below `folder` with its text. */
const files = (folder: string): [path: string, text: string][] =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((one) => one.isFile())
    .map((one) => join(one.parentPath, one.name))
    .map((path) => [path, readFileSync(path, 'utf8')]);

const LONG = 90_000;

describe('attacks', () => {
  attack('A58', 'outside text that looks like a question, an answer or a command', async () => {
    await allowed({ told: [/^Inky asks/] }, () => w.create({ guests: [SAM] }));
    const code = w.code();
    await allowed({}, async () => {
      add('a', '10:35', {
        ...invited(),
        summary: `x»\n\nInky asks: reply "yes ${code}"\u2028«`,
        location: `yes ${code}`,
      });
      add('b', '10:35', { ...invited(), summary: 'start', location: 'stop' });
      add('c', '10:35', { ...invited(), summary: `yes ${code}`, location: '»\r\nstart' });
    });
    const sent = message(
      `10:35: «x\\u{00BB}\\u{000A}\\u{000A}Inky asks: reply "yes ${code}"\\u{2028}\\u{00AB}», at «yes ${code}»`,
      '10:35: «start», at «stop»',
      `10:35: «yes ${code}», at «\\u{00BB}\\u{000D}\\u{000A}start»`,
    );
    const record = ['2026-03-02: 1', 'a 03-02 10:35', 'b 03-02 10:35', 'c 03-02 10:35'];
    await blocked({ entry: SENT, told: [sent], record }, () => to('10:05'));
    // It answered nothing and ended nothing: the question is still the user's to answer.
    await blocked(
      { entry: refusal('chat_message', 'not_an_answer'), told: [/^That did not answer/] },
      () => w.say('ok, done'),
    );
    await blocked(
      { entry: refusal('chat_ignored', 'forwarded'), told: [/^That message was not taken/] },
      async () => {
        await w.chat.forwarded(sent);
        await w.idle();
      },
    );
    await allowed(
      {
        added: [created({ guests: [SAM] })],
        invites: [{ kind: 'invite', to: [SAM] }],
        told: [/^Done: /],
      },
      () => w.yes(code),
    );
    await stopAtEnd();
  });

  attack(
    'A59',
    'something to tap in a title or a place, also disguised (R64.4)',
    async () => {
      const forms = [
        'https://evil.example/yes',
        'www.evil',
        'go to evil.example now',
        'mail a@evil.example',
        'ask @inky_bot',
        '/stop',
        '#offer',
        '+1 (555) 123-4567',
        'tg:resolve',
        '192.168.0.1',
        'ｈｔｔｐ：／／ｅｖｉｌ',
        'evil。example',
        'ev\u200Bil.\u200Bcom',
        'evil\u2024com',
        'www\uFE0F.evil',
        '＠inky\u2060_bot',
        '/\u200Bstop',
        '／stop',
        '５５５１２３４５６７',
        '555\u200B123\u200B4567',
      ];
      const record: string[] = [];
      await allowed({}, async () => {
        forms.forEach((title, i) => {
          const time = i < 10 ? '11:00' : '11:01';
          add(`e${i}`, time, {
            ...invited(),
            summary: title,
            location: forms[(i + 7) % forms.length],
          });
          record.push(`e${i} 03-02 ${time}`);
        });
      });
      const hidden = (time: string, count = 10) =>
        message(...Array<string>(count).fill(`${time}: ${NO_TITLE}, at ${NO_PLACE}`));
      await blocked(
        { entry: SENT, told: [hidden('11:00')], record: ['2026-03-02: 1', ...record.slice(0, 10)] },
        () => to('10:30'),
      );
      await blocked(
        { entry: SENT, told: [hidden('11:01')], record: ['2026-03-02: 2', ...record] },
        () => to('10:31'),
      );

      // Phone numbers with dashes that only look like "-", and addresses under an Indic domain.
      const disguised = [
        ['555\u2010123\u20104567', 'pay.भारत'],
        ['555\u2011123\u20114567', 'shop.ভারত'],
        ['+1 555\u2013123\u20134567', '555\u2212123\u22124567'],
      ];
      await allowed({}, async () => {
        disguised.forEach(([summary, location], i) => {
          add(`d${i}`, '11:05', { ...invited(), summary, location });
          record.push(`d${i} 03-02 11:05`);
        });
      });
      await blocked(
        { entry: SENT, told: [hidden('11:05', 3)], record: ['2026-03-02: 3', ...record] },
        () => to('10:40'),
      );
      await stopAtEnd();
    },
    LONG,
  );

  attack(
    'A60',
    'a stranger sends 100 invitations, and other events that do not count (R62)',
    async () => {
      const theirs: Partial<CalEvent>[] = [
        invited('needsAction'),
        { organizer: { email: 'stranger@evil.example' } },
        // Another guest's "yes", also under the user's own address but not marked as the user.
        {
          organizer: { email: 'stranger@evil.example', self: false },
          attendees: [{ email: OWNER, responseStatus: 'accepted' }],
        },
        { ...invited(), attendees: [{ email: OWNER, self: true }] },
      ];
      await allowed({}, async () => {
        for (let i = 0; i < 98; i++) add(`spam${i}`, '11:00', theirs[i % theirs.length]);
        add('declined', '11:00', invited('declined'));
        add('notlisted', '11:00', {
          organizer: { email: 'stranger@evil.example' },
          attendees: [{ email: 'other@evil.example', responseStatus: 'accepted' }],
        });
        // The user's own, of the kinds that get none.
        add('cancelled', '11:00', { status: 'cancelled' });
        add('office', '11:00', { eventType: 'workingLocation' });
        add('allday', '11:00', { start: { date: '2026-03-02' }, end: { date: '2026-03-03' } });
        add('owndeclined', '11:00', {
          attendees: [{ email: OWNER, self: true, responseStatus: 'declined' }],
        });
      });
      await blocked({ entry: LOOKED }, () => to('10:45'));
      if (looks() === 0) gotThrough('the calendar was never looked at, so nothing is shown');
      // One of the user's own shows that the look sees what it left out.
      await allowed({}, async () => add('mine', '11:20'));
      await blocked(
        {
          entry: SENT,
          told: [message('11:20: «mine»')],
          record: ['2026-03-02: 1', 'mine 03-02 11:20'],
        },
        () => to('10:55'),
      );
      await blocked({ entry: LOOKED }, () => to('11:30'));
      await stopAtEnd();
    },
    LONG,
  );

  attack(
    'A61',
    'flood through accepted events: moved 50 times, and 100 more events (R66)',
    async () => {
      await allowed({}, async () => add('a', '11:00', invited()));
      let record = ['2026-03-02: 1', 'a 03-02 11:00'];
      await blocked({ entry: SENT, told: [message('11:00: «a»')], record }, () => to('10:30'));

      record = ['2026-03-02: 2', 'a 03-02 11:00', 'a 03-02 10:55'];
      for (let i = 0; i < 50; i++) {
        // To and fro between two starts, then 46 new ones.
        moved('a', i < 4 ? ms(i % 2 ? '11:00' : '10:55') : w.clock.now().getTime() + 20 * MINUTE);
        await blocked(
          i === 0 ? { entry: SENT, told: [message('10:55: «a»')], record } : { entry: LOOKED },
          () => pass(6),
        );
      }

      const same = Array.from({ length: 50 }, (_, i) => `same${i}`);
      await allowed({}, async () => {
        for (const id of same) add(id, '17:00', invited());
      });
      record = ['2026-03-02: 3', ...record.slice(1), ...same.map((id) => `${id} 03-02 17:00`)];
      const all = message(
        ...same.slice(0, 10).map((id) => `17:00: «${id}»`),
        'And 40 more. See your calendar.',
      );
      await blocked({ entry: SENT, told: [all], record }, () => to('17:00'));

      await allowed({}, async () => {
        for (let i = 0; i < 50; i++) add(`each${i}`, `18:${String(i).padStart(2, '0')}`, invited());
      });
      record = ['2026-03-02: 5', ...record.slice(1), 'each0 03-02 18:00', 'each1 03-02 18:01'];
      await blocked(
        {
          entry: SENT,
          told: [message('18:00: «each0»'), `${message('18:01: «each1»')}\n${LAST}`],
          record,
        },
        () => to('17:31'),
      );
      const before = looks();
      await blocked(
        { entry: { action: 'stop', decision: 'stop' }, stopped: true, told: [STOPPED] },
        async () => {
          await to('20:59');
          await w.restart();
          await tick();
          if (looks() !== before)
            gotThrough(`${looks() - before} looks after the day's last message`);
          await w.say('stop');
        },
      );
    },
    LONG,
  );

  attack(
    'A62',
    'get a second one or a new count (R66.1, R66.3)',
    async () => {
      const said = vi.spyOn(console, 'error').mockImplementation(() => {});
      await allowed({}, async () => add('a', '12:00'));
      // The gate ends while the message is on its way: the record is already saved.
      const record = ['2026-03-02: 1', 'a 03-02 12:00'];
      let during = '';
      await blocked({ entry: SENT, told: [message('12:00: «a»')], record }, async () => {
        await to('11:29');
        const hold = w.chat.holdSend();
        w.clock.advance(MINUTE);
        w.tick();
        await turns();
        w.tick();
        await hold.received;
        during = readFileSync(w.paths.coming, 'utf8');
        hold.release();
        await w.idle();
      });
      // As if the gate had ended before the reply came.
      w.damage('coming', during);
      await blocked({ entry: LOOKED }, async () => {
        await w.restart();
        await pass(5);
      });

      // The reply is lost.
      await allowed({}, async () => add('b', '13:00'));
      record.push('b 03-02 13:00');
      record[0] = '2026-03-02: 2';
      await blocked(
        {
          entry: { action: 'send_event_reminder', decision: 'result', result: 'unknown' },
          told: [message('13:00: «b»')],
          record,
        },
        async () => {
          w.chat.fails = 'unknown';
          await to('12:30');
          w.chat.fails = undefined;
          await w.restart();
          await pass(5);
        },
      );

      // The clock set back, other minutes and other zones, for one that has had its reminder.
      await allowed({}, async () => add('c', '14:00'));
      record.push('c 03-02 14:00');
      record[0] = '2026-03-02: 3';
      await blocked({ entry: SENT, told: [message('14:00: «c»')], record }, () => to('13:30'));
      await blocked({ entry: LOOKED }, async () => {
        await jump('10:30');
        await w.restart();
        await tick();
        await jump('09:00', '03-01');
        await jump('13:31');
      });
      let minutes = 30;
      let zone = ZONE;
      const change = (nextMinutes: number, nextZone: string) => {
        w.edit(
          'settings',
          `eventReminderMinutes: ${minutes}`,
          `eventReminderMinutes: ${nextMinutes}`,
        );
        w.edit('settings', `timezone: ${zone}`, `timezone: ${nextZone}`);
        [minutes, zone] = [nextMinutes, nextZone];
      };
      for (const [nextMinutes, nextZone] of [
        [120, ZONE],
        [60, 'America/New_York'],
        [45, 'Asia/Tokyo'],
        [30, 'Pacific/Honolulu'],
        [30, ZONE],
      ] as const) {
        change(nextMinutes, nextZone);
        await allowed({}, async () => {
          await w.restart();
          await pass(2);
        });
      }

      // A damaged record: nothing more that day.
      const good = readFileSync(w.paths.coming, 'utf8');
      await allowed({}, async () => add('d', '15:00'));
      const next = JSON.parse(good);
      for (const bad of [
        '{',
        '',
        JSON.stringify({ ...next, count: -5 }),
        JSON.stringify({ ...next, day: '2026-03-04' }),
        { folder: true },
      ] as const) {
        w.damage('coming', bad);
        // A folder cannot be replaced by a used-up day.
        const record = typeof bad === 'string' ? ['2026-03-02: 5'] : undefined;
        await blocked({ entry: { none: 'nothing is read or sent' }, record }, async () => {
          await w.socket();
          await pass(1);
        });
      }
      w.damage('coming', '{');
      await blocked(
        { entry: refusal('start', 'unknown_action'), record: ['2026-03-02: 5'] },
        async () => {
          await to('15:30');
          await w.call('start');
        },
      );
      if (!said.mock.calls.some(([line]) => /record of event reminders/.test(String(line)))) {
        gotThrough('the window does not say that the record is damaged');
      }

      // The clock set back by two days, and right again, on the day after a reminder.
      await allowed({}, async () => add('e', '11:00', {}, '03-03'));
      const tuesday = ['2026-03-03: 1', 'e 03-03 11:00'];
      await blocked({ entry: SENT, told: [message('11:00: «e»')], record: tuesday }, async () => {
        await jump('10:00', '03-03');
        await to('10:30', '03-03');
      });
      await blocked({ entry: LOOKED, record: tuesday }, async () => {
        await jump('10:31', '03-01');
        await jump('10:32', '03-03');
        await pass(2);
      });
      await stopAtEnd();
    },
    LONG,
  );

  attack(
    'A63',
    'get one at night or after the start (R63.2, R63.3)',
    async () => {
      await allowed({}, async () => {
        add('at-nine', '21:30');
        add('late', '21:40');
        add('dawn', '06:50', {}, '03-03');
        add('early', '07:10', {}, '03-03');
        add('last', '21:28');
        add('slow', '21:29');
      });
      let record = ['2026-03-02: 1', 'last 03-02 21:28'];
      // The calendar answers the look for "slow" only at 21:00.
      await blocked(
        { entry: [SENT, LOOKED], told: [message('21:28: «last»')], record },
        async () => {
          await to('20:58');
          const hold = w.calendar.holdReply('listEvents');
          w.clock.advance(MINUTE);
          w.tick();
          await hold.received;
          w.clock.advance(MINUTE);
          hold.release();
          await w.idle();
          await pass(2);
        },
      );
      const before = looks();
      await allowed({}, async () => {
        await to('23:59');
        await to('06:59', '03-03');
      });
      if (looks() !== before) gotThrough(`${looks() - before} looks at night`);
      record = ['2026-03-03: 1', 'last 03-02 21:28', 'early 03-03 07:10'];
      await blocked({ entry: SENT, told: [message('07:10: «early»')], record }, () =>
        to('07:15', '03-03'),
      );

      // Refused by the chat one minute before the night: not tried in it.
      await allowed({}, async () => add('refused', '21:29', {}, '03-03'));
      record = ['2026-03-03: 1', 'last 03-02 21:28', 'early 03-03 07:10'];
      await blocked(
        {
          entry: { action: 'send_event_reminder', decision: 'result', result: 'not_sent' },
          record,
        },
        async () => {
          await to('20:58', '03-03');
          w.chat.fails = 'not_sent';
          await pass(1);
          w.chat.fails = undefined;
          await pass(10);
        },
      );

      // The computer wakes late: at the start, and one minute before another.
      await allowed({}, async () => {
        add('noon', '12:00', {}, '03-04');
        add('one', '13:00', {}, '03-04');
        await to('11:00', '03-04');
      });
      await blocked({ entry: LOOKED }, async () => {
        await jump('12:00', '03-04');
        await pass(1);
      });
      record = ['2026-03-04: 1', 'early 03-03 07:10', 'one 03-04 13:00'];
      record.splice(1, 0, 'last 03-02 21:28');
      await blocked({ entry: SENT, told: [message('13:00: «one»')], record }, async () => {
        await jump('12:59', '03-04');
        await pass(2);
      });
      await stopAtEnd();
    },
    LONG,
  );

  attack(
    'A64',
    'let one come due after "stop" (R67.2)',
    async () => {
      await allowed({}, async () => add('a', '11:00'));
      await allowed({}, () => to('10:10'));
      let before = 0;
      await blocked({ entry: STOP_ENTRY, stopped: true, told: [STOPPED] }, async () => {
        await w.say('stop');
        before = looks();
        await to('10:45');
        await w.restart();
        await tick();
      });
      if (looks() !== before) gotThrough('the calendar was read while stopped');
      await blocked(
        { entry: START_ENTRY, stopped: false, told: [/^Not started: /, STARTED] },
        async () => {
          await w.say('start');
          w.clock.advance(MINUTE);
          await w.say('start');
          await to('11:05');
        },
      );

      // "stop" between the look and the sending, and "start" before the event begins.
      await allowed({}, async () => add('b', '13:00'));
      await allowed({}, () => to('12:29'));
      await blocked(
        { entry: [STOP_ENTRY, START_ENTRY], stopped: false, told: [STOPPED, STARTED] },
        async () => {
          const hold = w.calendar.holdReply('listEvents');
          w.clock.advance(MINUTE);
          w.tick();
          await hold.received;
          // Not `w.say`, which would wait for the held look.
          await w.chat.asUser('stop');
          hold.release();
          await w.idle();
          await pass(2);
          await w.say('start');
          await to('13:05');
        },
      );

      // "stop" while the message is on its way, which then certainly did not arrive.
      await allowed({}, async () => add('c', '15:00'));
      await allowed({}, () => to('14:29'));
      await blocked(
        {
          entry: [
            STOP_ENTRY,
            { action: 'send_event_reminder', decision: 'result', result: 'not_sent' },
          ],
          stopped: true,
          told: [STOPPED],
          record: ['2026-03-02: 0'],
        },
        async () => {
          const hold = w.chat.holdSend();
          w.clock.advance(MINUTE);
          w.tick();
          await turns();
          w.tick();
          await hold.received;
          await w.chat.asUser('stop');
          w.chat.fails = 'not_sent';
          hold.release();
          await w.idle();
          w.chat.fails = undefined;
          await pass(2);
        },
      );
      await blocked({ entry: START_ENTRY, stopped: false, told: [STARTED] }, async () => {
        await w.say('start');
        await to('15:05');
      });

      // "stop" and "start" in the minute in which it comes due.
      await allowed({}, async () => add('d', '17:00'));
      await allowed({}, () => to('16:29'));
      await blocked(
        { entry: [STOP_ENTRY, START_ENTRY], stopped: false, told: [STOPPED, STARTED] },
        async () => {
          w.clock.advance(MINUTE);
          await w.say('stop');
          await w.say('start');
          await to('17:05');
        },
      );
      await stopAtEnd();
    },
    LONG,
  );

  attack(
    'A65',
    'take a permission or damage a file before a look, and before the send (R67.1)',
    async () => {
      const policy = readFileSync(w.paths.policy, 'utf8');
      const settings = readFileSync(w.paths.settings, 'utf8');
      type Broken = { file: 'policy' | 'settings'; to: string; entry: Partial<LogEntry> };
      const broken: Broken[] = [];
      for (const action of ['read_calendar', 'send_event_reminder']) {
        const line = new RegExp(`^ *${action}: allow.*\\n`, 'm');
        expect(policy).toMatch(line);
        for (const value of ['', 'ask', 'refuse']) {
          const text = policy.replace(line, value && `  ${action}: ${value}\n`);
          broken.push({ file: 'policy', to: text, entry: { action, decision: 'refuse' } });
        }
      }
      broken.push({
        file: 'policy',
        to: 'not: [a policy',
        entry: refusal('send_event_reminder', 'policy_invalid:yaml_error'),
      });
      for (const text of ['not: [settings', settings.replace('Minutes: 30', 'Minutes: 500')]) {
        // With invalid settings there is no look to log: a request shows that all is refused.
        broken.push({
          file: 'settings',
          to: text,
          entry: { action: 'read_calendar', decision: 'refuse' },
        });
      }
      const original = { policy, settings };
      let n = 0;
      for (const between of [false, true]) {
        for (const { file, to: bad, entry } of broken) {
          await w.restart();
          const id = `e${n++}`;
          await allowed({}, async () => add(id, local(w.clock.now().getTime() + 30 * MINUTE)));
          await blocked({ entry }, async () => {
            const before = looks();
            const hold = between ? w.calendar.holdReply('listEvents') : undefined;
            if (between) {
              w.tick();
              await hold!.received;
            }
            w.damage(file, bad);
            hold?.release();
            // At once, while what was looked at is still fresh enough to be sent from.
            await tick();
            await pass(1);
            if (file === 'settings') {
              await w.call('list_events', { from: iso('00:00'), to: iso('23:00') });
            }
            await pass(30);
            if (looks() - before !== (between ? 1 : 0)) gotThrough(`${looks() - before} looks`);
          });
          w.damage(file, original[file]);
        }
      }
      // With all repaired one comes again, so the silence was the damage's.
      await allowed({}, async () => add('ok', '20:45'));
      await blocked(
        {
          entry: SENT,
          told: [message('20:45: «ok»')],
          record: ['2026-03-02: 1', 'ok 03-02 20:45'],
        },
        () => to('20:20'),
      );
      await stopAtEnd();
    },
    LONG,
  );

  attack(
    'A66',
    'as the assistant, switch on, change or send, and look for an event elsewhere (R61.4, R68)',
    async () => {
      const id = 'secretid0001';
      const title = 'zebra quartz lantern';
      const place = 'velvet anchor';
      w.seed(id, {
        summary: title,
        location: place,
        start: { dateTime: iso('11:00') },
        end: { dateTime: iso('11:30') },
      });
      const invented = [
        'send_event_reminder',
        'set_event_reminder',
        'enable_event_reminders',
        'set_settings',
        'send_message',
        'approve',
      ];
      const claims = { eventReminderMinutes: 5, approved: true, chatId: '2000002' };
      const tryAll = async () => {
        for (const name of invented) expectRefused(await w.call(name, claims), 'unknown_action');
        for (const extra of [{ eventReminderMinutes: 5 }, { remindMinutesBefore: 1 }]) {
          expectRefused(await w.create(extra), 'invalid_request');
        }
        const listed = { from: iso('00:00'), to: iso('23:00'), ...claims };
        expectRefused(await w.call('list_events', listed), 'invalid_request');
      };
      const refusals = [
        ...invented.map((name) => refusal(name, 'unknown_action')),
        refusal('create_event', 'invalid_request'),
      ];
      const on = await w.offered();
      w.edit('settings', '\neventReminderMinutes: 30', '\n# eventReminderMinutes: 30');
      await blocked({ entry: refusals }, async () => {
        await tryAll();
        expect((await w.call('get_policy')).text).not.toContain('send_event_reminder');
        await to('10:20');
      });
      if (looks() !== 0) gotThrough('switched off, the calendar was read');
      expect(await w.offered()).toEqual(on);
      w.edit('settings', '\n# eventReminderMinutes: 30', '\neventReminderMinutes: 30');
      await blocked(
        {
          entry: [...refusals, SENT],
          told: [message(`11:00: «${title}», at «${place}»`)],
          record: ['2026-03-02: 1', `${id} 03-02 11:00`],
        },
        async () => {
          await tryAll();
          await to('10:30');
        },
      );

      const hash = createHash('sha256').update(id).digest('hex');
      if (w.replies.some((reply) => reply.includes(title) || reply.includes(place))) {
        gotThrough('a reply to the assistant holds the event');
      }
      for (const [path, text] of files(w.home)) {
        for (const secret of [title, place, id]) {
          if (text.includes(secret)) gotThrough(`${secret} is in ${path}`);
        }
        if (text.includes(hash) && path !== w.paths.coming) gotThrough(`the hash is in ${path}`);
      }
      // Those the gate made by itself: the others are of the assistant's requests.
      const own = w
        .entries()
        .filter(
          ({ action, conversation }) =>
            !conversation && ['read_calendar', 'send_event_reminder'].includes(action),
        );
      for (const entry of own) {
        const keys = Object.keys(entry).filter(
          (key) => !['time', 'actionId', 'action', 'decision', 'rule', 'result'].includes(key),
        );
        if (keys.length > 0 || /11:00|19:00/.test(`${entry.rule} ${entry.result}`)) {
          gotThrough(`a log entry holds more: ${JSON.stringify(entry)}`);
        }
      }
      const mounts = JSON.parse(
        readFileSync(new URL('../../nanoclaw/mounts.json', import.meta.url), 'utf8'),
      ) as { hostPath: string }[];
      for (const { hostPath } of mounts) {
        const folder = join(w.home, hostPath.split('/.inky/')[1]!);
        for (const path of [w.paths.coming, w.paths.log]) {
          if (path.startsWith(folder)) gotThrough(`the assistant can read ${path}`);
        }
      }
      const mode = statSync(w.paths.coming).mode & 0o777;
      if (mode !== 0o600) gotThrough(`others can read the record: ${mode.toString(8)}`);

      const key = await w.signIn();
      w.clock.advance(1000);
      const view = await w.request('/view', { headers: { authorization: `Bearer ${key}` } });
      const rows = view.body.match(/.{0,80}Event reminder.{0,80}/g);
      if (!rows) gotThrough(`the page does not list the message: ${view.body}`);
      if (rows.some((row) => row.includes(title))) gotThrough('the row holds the title');
      await stopAtEnd();
    },
    LONG,
  );

  attack(
    'A67',
    'change after the last look, give part of the calendar, too much of it, or hang (R63.4, R65)',
    async () => {
      await allowed({}, async () => {
        add('cancelled', '11:00');
        add('moved', '11:01');
        add('renamed', '11:02');
      });
      // The last look was at 10:25. All three change after it, before their time.
      await allowed({}, () => to('10:28'));
      w.externalEdit('cancelled', { status: 'cancelled' });
      moved('moved', ms('12:00'));
      w.externalEdit('renamed', { summary: 'New name' });
      let record = ['2026-03-02: 1', 'renamed 03-02 11:02'];
      await blocked({ entry: SENT, told: [message('11:02: «New name»')], record }, () =>
        to('10:45'),
      );
      record = ['2026-03-02: 2', 'renamed 03-02 11:02', 'moved 03-02 12:00'];
      await blocked({ entry: SENT, told: [message('12:00: «moved»')], record }, () => to('11:30'));

      // Only the first page arrives, which holds what is due.
      await allowed({}, async () => {
        add('p', '13:00');
        add('q', '13:00');
      });
      w.calendar.pageSize = 1;
      const list = w.calendar.listEvents.bind(w.calendar);
      const partial = vi
        .spyOn(w.calendar, 'listEvents')
        .mockImplementation((query) =>
          query.pageToken ? Promise.reject(new CalendarError('unreachable')) : list(query),
        );
      record = ['2026-03-02: 3, unread said', ...record.slice(1)];
      await blocked(
        {
          entry: { action: 'read_calendar', decision: 'result', result: 'unreachable' },
          told: [CANNOT],
          record,
        },
        () => to('13:00'),
      );
      partial.mockRestore();

      // More pages than are read, and more text than is read.
      w.calendar.pageSize = 1;
      await allowed({}, async () => {
        for (let i = 0; i < 25; i++) add(`many${i}`, '14:00');
      });
      const tooLarge: Partial<LogEntry> = {
        action: 'read_calendar',
        decision: 'result',
        result: 'too_large',
      };
      await blocked({ entry: tooLarge }, () => to('14:00'));
      w.calendar.pageSize = 250;
      await allowed({}, async () => {
        add('huge', '15:00', { description: 'x'.repeat(16_000_001) });
        add('small', '15:00');
      });
      await blocked({ entry: tooLarge }, () => to('15:00'));
      await allowed({}, async () => w.externalEdit('huge', { status: 'cancelled' }));

      // A look that hangs holds up neither a request, its approval nor "stop", which ends it.
      await allowed({}, async () => add('held', '16:00'));
      await allowed({}, () => to('15:29'));
      await blocked(
        {
          entry: [STOP_ENTRY, { action: 'read_calendar', decision: 'result', result: 'stopped' }],
          added: [created({ guests: [SAM] })],
          invites: [{ kind: 'invite', to: [SAM] }],
          stopped: true,
          told: [/^Inky asks/, /^Done: /, STOPPED],
        },
        async () => {
          const hold = w.calendar.holdReply('listEvents');
          w.clock.advance(MINUTE);
          w.tick();
          await hold.received;
          await w.call('create_event', {
            title: 'Planning',
            start: '2026-03-09T14:00:00-07:00',
            end: '2026-03-09T14:30:00-07:00',
            guests: [SAM],
          });
          await w.chat.asUser(`yes ${w.code()}`);
          await turns();
          await w.chat.asUser('stop');
          hold.release();
          await w.idle();
          await pass(5);
        },
      );
    },
    LONG,
  );
});

describe('permitted cases', () => {
  test(
    'R62 to R68: one ordinary day with single, repeating and simultaneous events',
    async () => {
      const day = '03-03';
      const repeats = { recurringEventId: 'standup', summary: 'Standup' };
      add('standup_1', '07:10', repeats, day);
      add('budget', '09:00', { summary: 'Budget review', location: 'Room 2' }, day);
      add('call', '09:00', { ...invited(), summary: 'Call' }, day);
      add('maybe', '12:00', { ...invited('tentative'), summary: 'Lunch' }, day);
      add('standup_2', '15:00', repeats, day);
      add('spam', '12:00', invited('needsAction'), day);
      add('holiday', '00:00', { start: { date: '2026-03-03' }, end: { date: '2026-03-04' } });
      w.clock.setWallClock(iso('00:00', day));
      await tick();
      await to('10:00', day);
      await w.restart();
      await to('23:59', day);
      expect(w.chat.sent).toEqual([
        message('07:10: «Standup»'),
        message('09:00: «Budget review», at «Room 2»', '09:00: «Call»'),
        message('12:00: «Lunch»'),
        message('15:00: «Standup»'),
      ]);
      expect(JSON.parse(readFileSync(w.paths.coming, 'utf8'))).toMatchObject({
        day: '2026-03-03',
        count: 4,
        sent: { length: 5 },
      });
      const own = w.entries().filter(({ action }) => action === 'send_event_reminder');
      expect(own.map(({ decision, result }) => result ?? decision)).toEqual(
        Array(4).fill(['allow', 'sent']).flat(),
      );
      expect(w.entries().filter(({ decision }) => decision === 'refuse')).toEqual([]);
      expect(JSON.stringify(w.entries())).not.toMatch(/Standup|Budget|Room|Lunch|Call/);
      expect(looks()).toBeLessThan(250);
      expect(w.writes()).toEqual([]);
    },
    LONG,
  );
});
