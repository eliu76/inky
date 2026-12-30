// The second look at an event, right before it is changed (R3.4, R8.4), and tries to get a change
// out although it should not go.

import { writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CalendarError, type CalEvent } from '../src/calendar/types.ts';
import type { GateResponse } from '../src/types.ts';
import { readLog, shipped } from './support/gate-folder.ts';
import { at, calendarGate, LATER, type CalendarGate } from './support/calendar-gate.ts';

const CHANGED = 'The event was changed just before, so nothing was changed.';

let g: CalendarGate;
beforeEach(() => (g = calendarGate()));
afterEach(() => g.remove());

/** What happens between the first read and the second. */
const between = (change: () => void) => g.calendar.afterNextRead(change);

const UNREACHABLE = 'Your calendar could not be reached. Nothing was changed.';

type Kind = 'move' | 'cancel' | 'undo of a create' | 'undo of a move';
type Ready = { id: string; request: () => ReturnType<CalendarGate['handle']> };

const lenient = shipped.replace(/(cancel_event:\s*\{\s*solo: )ask/, '$1allow');

const withSam: Partial<CalEvent> = { attendees: [{ email: 'sam@example.com' }] };

/** An event and the request that changes it: at once if solo, else after a "yes". */
async function ready(kind: Kind, asked: boolean): Promise<Ready> {
  // As shipped, every cancel is asked about. An owner may allow it.
  if (!asked) writeFileSync(g.policyPath, lenient);
  const extra = asked ? withSam : {};
  if (kind === 'move' || kind === 'cancel') {
    g.seed('mine', extra);
    const args = kind === 'move' ? { eventId: 'mine', ...LATER } : { eventId: 'mine' };
    return { id: 'mine', request: () => g.handle(`${kind}_event`, args) };
  }
  let id = 'mine';
  if (kind === 'undo of a create') {
    const made = await g.create(asked ? { guests: ['Sam'] } : {});
    if (asked) await g.yes();
    id = asked ? g.calendar.events()[0]!.id : g.eventIdOf(made);
  } else {
    g.seed(id, extra);
    await g.handle('move_event', { eventId: id, ...LATER });
    if (asked) await g.yes();
  }
  return { id, request: () => g.handle('undo', {}) };
}

const KINDS: Kind[] = ['move', 'cancel', 'undo of a create', 'undo of a move'];

const CHANGES: [string, (id: string) => void, string, string][] = [
  [
    'changed',
    (id) => void g.calendar.externalEdit(id, { summary: 'Edited meanwhile' }),
    'conflict',
    CHANGED,
  ],
  ['gone', (id) => void g.calendar.externalEdit(id, { status: 'cancelled' }), 'conflict', CHANGED],
  [
    'unreadable',
    () => void (g.calendar.getEvent = () => unreachable()),
    'unreachable',
    UNREACHABLE,
  ],
];
const unreachable = () => Promise.reject(new CalendarError('unreachable'));

describe.each(KINDS)('%s', (kind) => {
  test.each(CHANGES)(
    'without a code, an event %s meanwhile: nothing is sent',
    async (_, change, reason, message) => {
      const { id, request } = await ready(kind, false);
      const sent = g.writes().length;
      const counted = g.counted().length;
      const get = g.calendar.getEvent;
      between(() => change(id));
      expect(await request()).toMatchObject({ status: 'failed', reason, message });
      expect(g.writes()).toHaveLength(sent);
      expect(g.counted()).toHaveLength(counted);
      g.calendar.getEvent = get;
    },
  );

  test.each(CHANGES)('after "yes", an event %s meanwhile: nothing is sent', async (...row) => {
    const [, change, , message] = row;
    const { id, request } = await ready(kind, true);
    expect(await request()).toMatchObject({ status: 'pending_approval' });
    const sent = g.writes().length;
    between(() => change(id));
    await g.yes();
    expect(g.writes()).toHaveLength(sent);
    expect(g.chat.sent.at(-1)).toContain(message);
    expect(g.chat.sent.at(-1)).toContain('Its approval is used up.');
  });
});

describe('what else the second look holds to', () => {
  const move = () => g.handle('move_event', { eventId: 'mine', ...LATER });

  test('an undo that was not sent can be asked for again', async () => {
    const { id, request } = await ready('undo of a move', false);
    between(() => g.calendar.externalEdit(id, { summary: 'Edited meanwhile' }));
    expect(await request()).toMatchObject({ reason: 'conflict' });
    g.calendar.externalEdit(id, { summary: 'Review' });
    expect(await request()).toMatchObject({ status: 'ok' });
  });

  test.each([
    ['auth_expired', 'Access to your calendar has expired. It has to be connected again.'],
    ['try_again', 'Your calendar did not take the request just now.'],
  ] as const)('a second look that fails with %s says so', async (kind, words) => {
    g.seed('mine');
    between(() => {
      g.calendar.getEvent = () => Promise.reject(new CalendarError(kind));
    });
    expect(await move()).toMatchObject({
      status: 'failed',
      reason: kind,
      message: expect.stringContaining(`${words} Nothing was changed.`),
    });
    expect(g.writes()).toEqual([]);
    expect(g.counted()).toEqual([]);
  });

  test('a "stop" while the second look fails is what is said', async () => {
    g.seed('mine');
    between(() => {
      g.calendar.getEvent = () => {
        g.gate.stop('user');
        return unreachable();
      };
    });
    expect(await move()).toMatchObject({ status: 'failed', reason: 'stopped' });
    expect(g.writes()).toEqual([]);
  });

  /** Runs `during` while the second read of the next request is on its way. */
  async function inSecondLook(during: () => unknown): Promise<GateResponse> {
    const first = g.calendar.holdReply('getEvent');
    const request = g.handle('undo', {});
    await first.received;
    const second = g.calendar.holdReply('getEvent');
    first.release();
    await second.received;
    await during();
    second.release();
    return request;
  }

  test.each(['undo of a create', 'undo of a move'] as const)(
    'a gate that ends in the second look of a direct %s has claimed nothing',
    async (kind) => {
      await ready(kind, false);
      const sent = g.writes().length;
      const first = g.calendar.holdReply('getEvent');
      void g.handle('undo', {});
      await first.received;
      const second = g.calendar.holdReply('getEvent');
      first.release();
      await second.received;
      expect(g.records().map((r) => r.state)).toEqual(['done']);
      g.boot();
      expect(await g.handle('undo', {})).toMatchObject({ status: 'ok' });
      expect(g.writes()).toHaveLength(sent + 1);
    },
  );

  test('another undo during the second look of one: one goes', async () => {
    await ready('undo of a move', false);
    const sent = g.writes().length;
    let other: GateResponse | undefined;
    const held = await inSecondLook(async () => (other = await g.handle('undo', {})));
    expect(other).toMatchObject({ status: 'ok' });
    expect(held).toMatchObject({ status: 'refused', reason: 'already_undone' });
    expect(g.writes()).toHaveLength(sent + 1);
    // The claim of the one that went is not given back by the one that did not.
    expect(g.records().map((r) => r.state)).toEqual(['undone']);
    expect(g.counted()).toHaveLength(2);
  });

  test('a second undo while the first is being sent leaves its claim alone', async () => {
    await ready('undo of a move', false);
    const sent = g.writes().length;
    const reading = g.calendar.holdReply('getEvent');
    const late = g.handle('undo', {});
    await reading.received;
    const sending = g.calendar.holdReply('patchEventTime');
    const first = g.handle('undo', {});
    await sending.received;
    reading.release();
    expect(await late).toMatchObject({ status: expect.not.stringMatching(/^ok$/) });
    expect(g.records().map((r) => r.state)).toEqual(['undoing']);
    sending.release();
    expect(await first).toMatchObject({ status: 'ok' });
    expect(g.writes()).toHaveLength(sent + 1);
  });

  test('the same words but now with others: nothing is sent', async () => {
    const me = { email: g.calendar.userEmail, self: true };
    g.seed('mine', { attendees: [me] });
    between(() => g.calendar.externalEdit('mine', { attendees: [{ ...me, self: false }] }));
    expect(await move()).toMatchObject({ reason: 'conflict' });
    expect(g.writes()).toEqual([]);
  });

  test.each([false, true])(
    'a policy broken during it stops the write, asked: %s',
    async (asked) => {
      g.seed('mine', asked ? withSam : {});
      if (asked) await move();
      // After the check that reads the event first.
      between(() => between(() => writeFileSync(g.policyPath, 'actions: [')));
      if (asked) await g.yes();
      else expect(await move()).toMatchObject({ status: 'refused', reason: 'policy_invalid' });
      expect(g.writes()).toEqual([]);
      expect(g.logged()).toContainEqual(expect.stringMatching(/:refuse:policy_invalid/));
    },
  );

  test('a policy that now refuses, broken during it', async () => {
    g.seed('mine');
    const refusing = shipped.replace(/(move_event:\s*\{\s*solo: )allow/, '$1refuse');
    expect(refusing).not.toBe(shipped);
    between(() => between(() => writeFileSync(g.policyPath, refusing)));
    expect(await move()).toMatchObject({ status: 'refused', reason: 'policy' });
    expect(g.writes()).toEqual([]);
  });

  test('"stop" during it: nothing is sent, and it is not named as under way', async () => {
    g.seed('mine');
    let named: string[] | undefined;
    between(() => between(() => (named = g.gate.stop('user').direct)));
    expect(await move()).toMatchObject({ status: 'failed', reason: 'stopped' });
    expect(named).toEqual([]);
    expect(g.writes()).toEqual([]);
    expect(g.counted()).toEqual([]);
  });

  test('"stop" during it after "yes": nothing is sent, and it is not named as sent', async () => {
    g.seed('mine', withSam);
    await move();
    let named: unknown[] | undefined;
    between(() => between(() => (named = g.gate.stop('user').sent)));
    await g.yes();
    expect(named).toEqual([]);
    expect(g.writes()).toEqual([]);
  });

  test('an approval that runs out during it is not sent', async () => {
    g.seed('mine', withSam);
    await move();
    between(() => between(() => g.clock.advance(15 * 60_000)));
    await g.yes();
    expect(g.writes()).toEqual([]);
  });

  test('a place is given back if the write then could not even be tried', async () => {
    g.seed('mine');
    g.calendar.patchEventTime = () => Promise.reject(new CalendarError('auth_expired'));
    expect(await move()).toMatchObject({ reason: 'auth_expired' });
    expect(g.counted()).toEqual([]);
  });

  test('a "stop" during it also holds for a write that asks the guard nothing', async () => {
    const guard = g.guard;
    const send = vi.fn();
    const again = async () => {
      g.gate.stop('user');
      return null;
    };
    const ruled = { action: 'move_event', subject: 'solo', within: () => true, again } as const;
    const write = { actionId: 'a', what: 'w', ruled };
    expect(await g.gate.sendDirect(guard.operation(), write, send)).toMatchObject({
      reason: 'stopped',
    });
    expect(send).not.toHaveBeenCalled();
  });

  test('a calendar that wants its own confirmation changes nothing, and says so', async () => {
    g.calendar.insertEvent = () => Promise.reject(new CalendarError('needs_approval'));
    expect(await g.create()).toMatchObject({
      status: 'failed',
      reason: 'needs_approval',
      message:
        'Google wants its own confirmation for this, so nothing was changed. Do it in your calendar yourself.',
    });
    expect(g.records()).toEqual([]);
  });

  test('a change of the times alone is seen', async () => {
    g.seed('mine');
    between(() => g.calendar.externalEdit('mine', { end: { dateTime: at('11:00') } }));
    expect(await move()).toMatchObject({ reason: 'conflict' });
    expect(g.writes()).toEqual([]);
  });
});

describe('a calendar that gives its own IDs', () => {
  beforeEach(() => {
    g.remove();
    g = calendarGate({ ownIds: true });
  });

  const results = (action: string) =>
    readLog(g.folder).filter((entry) => entry.action === action && entry.decision === 'result');

  test('the log of an approved undo of a cancel names the ID of the copy', async () => {
    g.seed('mine', { attendees: [{ email: 'sam@example.com' }] });
    await g.handle('cancel_event', { eventId: 'mine' });
    await g.yes();
    await g.handle('undo', {});
    await g.yes();
    expect(results('undo_cancel')).toMatchObject([{ eventId: g.calendar.events()[1]!.id }]);
  });

  test('the answer and the record take the ID from the reply, and undo uses it', async () => {
    const made = await g.create();
    const [event] = g.calendar.events();
    expect(g.eventIdOf(made)).toBe(event!.id);
    expect(g.records()).toMatchObject([{ eventId: event!.id, state: 'done' }]);
    expect(await g.handle('undo', {})).toMatchObject({ status: 'ok' });
    expect(g.stored(event!.id).status).toBe('cancelled');
  });

  test('the log of an approved create names the ID the calendar gave', async () => {
    await g.create({ guests: ['Sam'] });
    await g.yes();
    const [event] = g.calendar.events();
    expect(results('create_event').map((entry) => entry.eventId)).toEqual([event!.id]);
  });

  test('so does the copy that undoes a cancel', async () => {
    g.seed('mine');
    await g.handle('cancel_event', { eventId: 'mine' });
    await g.yes();
    const copy = await g.handle('undo', {});
    expect(g.eventIdOf(copy)).toBe(g.calendar.events()[1]!.id);
  });
});

test('a write that no user approved carries no `confirmed`, whatever the block passes', async () => {
  const event = g.seed('mine');
  const passed = vi.spyOn(g.calendar, 'deleteEvent');
  const own = { sendUpdates: 'none' as const, ifMatch: event.etag, confirmed: () => {} };
  const what = { actionId: 'claimed', what: 'Delete' };
  await g.gate.sendDirect(g.guard.operation(), what, async (writer) => {
    await writer.deleteEvent('mine', own);
    return { status: 'ok', actionId: 'claimed', result: {} };
  });
  expect(passed.mock.calls[0]![1]).toHaveProperty('confirmed', undefined);
});
