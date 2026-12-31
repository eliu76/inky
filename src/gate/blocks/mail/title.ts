// The title and the times of an event suggested from a mail, by fixed code and never by the model
// (R74.4, R76.3). The sender's name is the sender's own choice.

import { addDays, atTime, DAY_MS, formatRfc3339 } from '../../../time.ts';
import type { Draft } from '../../block.ts';
import { tappable } from '../../message.ts';
import type { Finding } from './findings.ts';

const MAX_NAME = 60;
/** Of a name, what is looked at: far more than is shown. */
const MAX_CHECKED = 1000;
const HIDDEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const HOUR = DAY_MS / 24;

export type NotAddable = { why: 'no_date' | 'no_time' | 'other_zone' | 'over' };

/** One line of at most `MAX_NAME` characters, with nothing in it that a chat makes tappable. */
function sender(value: string): string {
  const start = value.slice(0, MAX_CHECKED);
  const name = start
    .replace(HIDDEN, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
  const forms = [start, name, name.normalize('NFKC')];
  if (name === '' || forms.some(tappable)) return '(sender not shown)';
  const characters = [...name];
  if (characters.length <= MAX_NAME) return name;
  return `${characters.slice(0, MAX_NAME - 1).join('')}…`;
}

const dueDay = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });

export const isDue = ({ kind }: Finding): boolean => kind === 'bill' || kind === 'deadline';

export const kindName = ({ kind }: Finding): string => `${kind[0]!.toUpperCase()}${kind.slice(1)}`;

/** Nothing if it has none. */
export const amountOf = ({ amount, currency }: Finding): string[] =>
  amount === null ? [] : [`${Number(amount).toFixed(2)} ${currency}`];

export function titleOf(finding: Finding, fromName: string): string {
  const { date } = finding;
  return [
    `${kindName(finding)}: ${sender(fromName)}`,
    ...amountOf(finding),
    ...(isDue(finding) && date !== null ? [`due ${dueDay(date)}`] : []),
  ].join(', ');
}

export function draftOf(
  finding: Finding,
  fromName: string,
  now: Date,
  timeZone: string,
): Draft | NotAddable {
  const { date, start, end, otherZone } = finding;
  if (date === null) return { why: 'no_date' };
  if (otherZone) return { why: 'other_zone' };

  let from: Date;
  let to: Date | undefined;
  if (isDue(finding)) {
    const before = atTime(addDays(date, -1), '09:00', timeZone);
    from = before > now ? before : atTime(date, '09:00', timeZone);
    to = new Date(from.getTime() + HOUR / 4);
  } else {
    if (start === null) return { why: 'no_time' };
    from = atTime(date, start, timeZone);
    to = end === null ? undefined : atTime(date, end, timeZone);
  }
  if (from <= now) return { why: 'over' };

  const assumedEnd = to === undefined || to <= from;
  return {
    title: titleOf(finding, fromName),
    start: formatRfc3339(from, timeZone),
    end: formatRfc3339(assumedEnd ? new Date(from.getTime() + HOUR) : to!, timeZone),
    assumedEnd,
  };
}
