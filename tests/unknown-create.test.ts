// A create whose result Inky never learned is not made a second time without asking (R7.14).

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { CalendarError } from '../src/calendar/types.ts';
import { shipped } from './support/gate-folder.ts';
import { at, calendarGate, type CalendarGate } from './support/calendar-gate.ts';

const HOUR = 60 * 60_000;
const LINE =
  'Inky never learned whether this same event was made before, so it may now be made twice.';

let g: CalendarGate;
beforeEach(() => (g = calendarGate()));
afterEach(() => g.remove());

/** A create that is made or not, but whose reply never arrives. */
async function lost(more: object = {}): Promise<void> {
  g.calendar.lostReply();
  expect(await g.create(more)).toMatchObject({ reason: 'unknown_result' });
}

/** Asked, with the reason, and nothing more sent. */
async function asked(more: object = {}): Promise<void> {
  const sent = g.writes().length;
  expect(await g.create(more)).toMatchObject({ status: 'pending_approval' });
  expect(g.question().split('\n')).toContain(LINE);
  expect(g.writes()).toHaveLength(sent);
}

const made = async (more: object = {}) =>
  expect(await g.create(more)).toMatchObject({ status: 'ok' });

describe('the same event again', () => {
  test('is asked although the policy allows it, and a "yes" makes it', async () => {
    await lost();
    await asked();
    expect(g.logged()).toContain('create_event:ask:unlearned_create');
    // Never said to be allowed.
    expect(g.logged().filter((one) => one.startsWith('create_event:allow'))).toHaveLength(1);
    // Only the first took a place under the limit.
    expect(g.counted()).toHaveLength(1);
    await g.yes();
    expect(g.writes()).toHaveLength(2);
  });

  test('also with other text, and the times written another way', async () => {
    await lost();
    await asked({
      description: 'Other',
      location: 'Elsewhere',
      start: '2026-03-09T21:00:00Z',
      end: '2026-03-09T21:30:00Z',
    });
  });

  test('also with the guests in another order and case', async () => {
    g.calendar.lostReply();
    await g.create({ guests: ['a@example.com', 'b@example.com'] });
    await g.yes();
    await asked({ guests: ['B@example.com', 'a@example.com'] });
  });

  test.each([
    ['title', { title: 'Another' }],
    ['start', { start: at('14:10') }],
    ['end', { end: at('14:40') }],
  ])('another %s is another event', async (_, more) => {
    await lost();
    await made(more);
  });

  test('other guests make another event', async () => {
    g.calendar.lostReply();
    await g.create({ guests: ['a@example.com'] });
    await g.yes();
    await made();
  });

  test('after a restart', async () => {
    await lost();
    g.boot();
    await asked();
  });

  test('after the gate ended while it was being sent', async () => {
    const hold = g.calendar.holdReply('insertEvent');
    void g.create();
    await hold.received;
    g.boot();
    await asked();
  });

  // Of a later day, so that the start is not in the past by then.
  const day = { start: '2026-03-20T14:00:00-07:00', end: '2026-03-20T14:30:00-07:00' };

  test.each([
    [24 * HOUR - 1, 'pending_approval'],
    [24 * HOUR, 'ok'],
    [-48 * HOUR, 'pending_approval'],
  ])('%d ms later: %s', async (later, status) => {
    await lost(day);
    if (later < 0) g.clock.setWallClock(new Date(g.clock.now().getTime() + later).toISOString());
    else g.clock.advance(later);
    expect(await g.create(day)).toMatchObject({ status });
    if (status !== 'ok') expect(g.question()).toContain(LINE);
  });

  test('not for another calendar', async () => {
    await lost();
    const path = join(g.folder, 'undo.json');
    writeFileSync(path, readFileSync(path, 'utf8').replace('"primary"', '"other"'));
    await made();
  });

  test('not where the result is known', async () => {
    await made();
    await made();
    expect(g.records()[0]).not.toHaveProperty('asked');
    g.calendar.offline = true;
    expect(await g.create({ title: 'Offline' })).toMatchObject({ status: 'failed' });
    g.calendar.offline = false;
    await made({ title: 'Offline' });
  });

  test('not while the first is still on its way', async () => {
    const hold = g.calendar.holdReply('insertEvent');
    const first = g.create();
    await hold.received;
    await made();
    hold.release();
    expect(await first).toMatchObject({ status: 'ok' });
  });

  test('an attempt that ends unknown while this one is being read', async () => {
    const sending = g.calendar.holdReply('insertEvent');
    g.calendar.lostReply();
    const first = g.create();
    await sending.received;
    const reading = g.calendar.holdReply('listEvents');
    const second = g.create();
    await reading.received;
    sending.release();
    await first;
    reading.release();
    expect(await second).toMatchObject({ status: 'pending_approval' });
    expect(g.question()).toContain(LINE);
    expect(g.writes()).toHaveLength(1);
    expect(g.counted()).toHaveLength(1);
  });

  test('also if the records can no longer be read', async () => {
    writeFileSync(join(g.folder, 'undo.json'), 'damaged');
    await lost();
    await asked();
  });
});

describe('a "yes" to a question that did not say so', () => {
  const invite = () => g.create({ guests: ['Sam'] });

  test('asks again although nothing shows on the calendar', async () => {
    await invite();
    const first = g.question();
    await invite();
    const second = g.question();
    g.calendar.insertEvent = () => Promise.reject(new CalendarError('unknown_result'));
    await g.say(`yes ${/"yes (\d{6})"/.exec(first)![1]}`);
    await g.say(`yes ${/"yes (\d{6})"/.exec(second)![1]}`);
    expect(g.question()).toContain(LINE);
    expect(g.logged()).toContain('create_event:ask:ask_again.unlearned');
  });

  test('asks again, and the next "yes" makes it', async () => {
    await invite();
    const first = g.question();
    await invite();
    const second = g.question();
    g.calendar.lostReply();
    await g.say(`yes ${/"yes (\d{6})"/.exec(first)![1]}`);
    await g.say(`yes ${/"yes (\d{6})"/.exec(second)![1]}`);
    expect(g.writes()).toHaveLength(1);
    expect(g.question()).toContain(LINE);
    expect(g.question()).toContain('Inky never learned whether the same event was made before');
    await g.yes();
    expect(g.writes()).toHaveLength(2);
  });
});

describe('it only ever makes things stricter', () => {
  test('a policy that refuses still refuses', async () => {
    await lost();
    const refusing = shipped.replace(/(create_event:\s*\{\s*solo: )allow/, '$1refuse');
    expect(refusing).not.toBe(shipped);
    writeFileSync(g.policyPath, refusing);
    expect(await g.create()).toMatchObject({ status: 'refused', reason: 'policy' });
  });

  test('"stop" during the reads: nothing is asked or sent', async () => {
    await lost();
    const hold = g.calendar.holdReply('listEvents');
    const second = g.create();
    await hold.received;
    g.gate.stop('user');
    hold.release();
    expect(await second).toMatchObject({ status: 'failed', reason: 'stopped' });
    expect(g.writes()).toHaveLength(1);
  });

  test('a policy broken during the reads stops the "yes"', async () => {
    await lost();
    await asked();
    writeFileSync(g.policyPath, 'actions: [');
    await g.yes();
    expect(g.writes()).toHaveLength(1);
  });
});
