import { describe, expect, test } from 'vitest';
import type { Finding } from '../src/gate/blocks/mail/findings.ts';
import { draftOf, titleOf } from '../src/gate/blocks/mail/title.ts';

const zone = 'America/Los_Angeles';
const now = new Date('2026-12-30T12:00:00-08:00');
const bill: Finding = {
  kind: 'bill',
  date: '2027-01-14',
  start: null,
  end: null,
  amount: '64.00',
  currency: 'USD',
  otherZone: false,
  words: 'never in a title',
  workedOut: false,
};
const visit: Finding = {
  ...bill,
  kind: 'appointment',
  date: '2027-01-19',
  start: '10:30',
  amount: null,
  currency: null,
};
const draft = (finding: Finding, at = now) => draftOf(finding, 'City Power', at, zone);

describe('the title of an event from mail (R74.4)', () => {
  test('is made of kind, sender, amount and due date', () => {
    expect(titleOf(bill, 'City Power')).toBe('Bill: City Power, 64.00 USD, due Jan 14');
    expect(titleOf(visit, 'Smile Dental')).toBe('Appointment: Smile Dental');
    expect(titleOf({ ...bill, kind: 'deadline', amount: null }, 'Tax Office')).toBe(
      'Deadline: Tax Office, due Jan 14',
    );
    expect(titleOf({ ...bill, date: null, amount: '5' }, 'A')).toBe('Bill: A, 5.00 USD');
  });

  test.each([
    'https://evil.example',
    'evil.example',
    'eve@example.com',
    '/start',
    'Call 555 123 4567',
    'ev\u200Bil.ex\u00ADample',
    'ｅｖｉｌ．ｅｘａｍｐｌｅ',
    '@support',
    '',
    ' \u200B\n ',
  ])('a sender that can be tapped or is none is not shown: %j', (name) => {
    expect(titleOf(visit, name)).toBe('Appointment: (sender not shown)');
  });

  test('a name is one line, without unseen characters, and short', () => {
    expect(titleOf(visit, ' Bank\r\nReply\u2028"yes\u202E 1234"  ')).toBe(
      'Appointment: Bank Reply "yes 1234"',
    );
    const long = titleOf(visit, '😀'.repeat(500));
    expect(long).toBe(`Appointment: ${'😀'.repeat(59)}…`);
    expect(titleOf(bill, 'x'.repeat(5000)).length).toBeLessThan(200);
  });
});

describe('the times of an event from mail (R76.3)', () => {
  test('a bill is 15 minutes at 09:00 the day before', () => {
    expect(draft(bill)).toEqual({
      title: 'Bill: City Power, 64.00 USD, due Jan 14',
      start: '2027-01-13T09:00:00-08:00',
      end: '2027-01-13T09:15:00-08:00',
      assumedEnd: false,
    });
  });

  test('the day before the first of a year, and 29 February', () => {
    expect(draft({ ...bill, date: '2027-01-01' })).toMatchObject({
      start: '2026-12-31T09:00:00-08:00',
    });
    expect(draft({ ...bill, date: '2028-03-01' })).toMatchObject({
      start: '2028-02-29T09:00:00-08:00',
    });
  });

  test('on the day itself once 09:00 the day before is over, then not at all', () => {
    const due = { ...bill, kind: 'deadline' as const, date: '2027-01-01' };
    const at = (time: string) => draft(due, new Date(`${time}-08:00`));
    expect(at('2026-12-31T08:59:00')).toMatchObject({ start: '2026-12-31T09:00:00-08:00' });
    expect(at('2026-12-31T09:00:00')).toMatchObject({ start: '2027-01-01T09:00:00-08:00' });
    expect(at('2027-01-01T09:00:00')).toEqual({ why: 'over' });
  });

  test('a time of its own, with its end or an assumed hour', () => {
    expect(draft(visit)).toMatchObject({
      start: '2027-01-19T10:30:00-08:00',
      end: '2027-01-19T11:30:00-08:00',
      assumedEnd: true,
    });
    expect(draft({ ...visit, end: '12:00' })).toMatchObject({
      end: '2027-01-19T12:00:00-08:00',
      assumedEnd: false,
    });
  });

  test('the nights the clocks change: an hour is an hour', () => {
    expect(draft({ ...visit, date: '2027-03-14', start: '01:30' })).toMatchObject({
      start: '2027-03-14T01:30:00-08:00',
      end: '2027-03-14T03:30:00-07:00',
    });
    expect(draft({ ...visit, date: '2027-11-07', start: '01:30' })).toMatchObject({
      start: '2027-11-07T01:30:00-07:00',
      end: '2027-11-07T01:30:00-08:00',
    });
    // 02:30 is skipped and becomes 03:30, past the named end.
    expect(draft({ ...visit, date: '2027-03-14', start: '02:30', end: '03:00' })).toMatchObject({
      end: '2027-03-14T04:30:00-07:00',
      assumedEnd: true,
    });
  });

  test.each<[string, Finding, string]>([
    ['no date', { ...bill, date: null }, 'no_date'],
    ['no time', { ...visit, start: null }, 'no_time'],
    ['another zone', { ...visit, otherZone: true }, 'other_zone'],
    ['another zone, a bill', { ...bill, otherZone: true }, 'other_zone'],
    ['a time that has begun', { ...visit, date: '2026-12-30', start: '12:00' }, 'over'],
  ])('%s cannot be added', (_name, finding, why) => expect(draft(finding)).toEqual({ why }));
});
