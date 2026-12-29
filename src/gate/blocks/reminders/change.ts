// What a request to set, change or delete a reminder asks for. What a reminder says is outside
// text: it is in no log entry and no error.

import { randomUUID } from 'node:crypto';
import { isDate } from '../../../time.ts';
import type { GateResponse } from '../../../types.ts';
import type { BlockContext } from '../../block.ts';
import { carryOut, key, standing } from './carry-out.ts';
import type { ChangeRequest, ReminderParts, ReminderProposal } from './operations.ts';
import { MAX_TEXT, refuse, type Rule } from './problems.ts';
import { onceAt } from './times.ts';
import type { Saved, Schedule } from './types.ts';

// What a chat may show as something to tap: addresses, names, tags, commands and numbers (R53.2).
const TAPPABLE = new RegExp(
  [
    ':\\/\\/',
    'www\\.',
    '(mailto|tel|tg|sms):',
    '@',
    // After anything but a word, so also after a bracket or a quote.
    '(?<![\\p{L}\\p{N}]\\p{M}*)[#\\/$]\\p{L}',
    '[\\p{L}\\p{N}-][.。．｡]\\p{L}{2}',
    '\\d{1,3}(\\.\\d{1,3}){3}',
    '\\d([\\s().-]?\\d){6}',
  ].join('|'),
  'iu',
);

type When = Extract<ChangeRequest, { name: 'change_reminder' }>['args'];
type Repeat = NonNullable<When['repeat']>;

const REPEATS = new Map<Schedule['every'], Repeat>([
  ['once', 'once'],
  ['day', 'daily'],
  ['week', 'weekly'],
  ['month', 'monthly'],
]);
/** What each repeat takes to say when. */
const TAKES = new Map<Repeat, readonly string[]>([
  ['once', ['date', 'time', 'inMinutes']],
  ['daily', ['time']],
  ['weekly', ['days', 'time']],
  ['monthly', ['dayOfMonth', 'time']],
]);
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

/** The schedule asked for. What is left out stays as in `old`. Nothing if it is none. */
function scheduleOf(
  args: Omit<When, 'reminderId' | 'text'>,
  old: Schedule | undefined,
  now: number,
  zone: string,
): Schedule | undefined {
  const { repeat = old && REPEATS.get(old.every), ...given } = args;
  if (!repeat || !Object.keys(given).every((name) => TAKES.get(repeat)!.includes(name))) {
    return undefined;
  }
  const { inMinutes, ...said } = given;
  if (inMinutes !== undefined) {
    return Object.keys(said).length === 0 ? onceAt(now + inMinutes * 60_000, zone) : undefined;
  }
  if (old && REPEATS.get(old.every) === repeat && Object.keys(said).length === 0) return old;
  const { date, time, days, dayOfMonth } = {
    ...old,
    ...(old?.every === 'month' ? { dayOfMonth: old.day } : {}),
    ...said,
  } as typeof said;
  if (!time || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return undefined;
  if (repeat === 'daily') return { every: 'day', time };
  if (repeat === 'weekly') {
    return days && { every: 'week', days: WEEK.filter((day) => days.includes(day)), time };
  }
  if (repeat === 'monthly') {
    return dayOfMonth === undefined ? undefined : { every: 'month', day: dayOfMonth, time };
  }
  if (!date || !isDate(date)) return undefined;
  // Kept whole, so that the second of a time that occurs twice stays that one.
  if (old?.every === 'once' && old.date === date && old.time === time) return old;
  return { every: 'once', date, time };
}

/** The change that a request asks for, or why it asks for none. */
function proposed(
  saved: Saved,
  request: ChangeRequest,
  now: number,
  zone: string,
): ReminderProposal | Rule {
  const action = request.name;
  const reminderId = action === 'set_reminder' ? randomUUID() : request.args.reminderId;
  const found = standing(saved, reminderId);
  const before = found && { text: found.text, schedule: found.schedule };
  if (action !== 'set_reminder' && !before) return 'reminder_unknown';
  if (action === 'delete_reminder') return { action, reminderId, before };

  const { reminderId: _, text = before?.text, ...when } = request.args as When;
  const schedule = scheduleOf(when, before?.schedule, now, zone);
  if (!schedule) return 'reminder_time';
  if (text === undefined || !text.trim() || text.length > MAX_TEXT) return 'reminder_text';
  // Also composed: an accent typed after its letter would otherwise end a name before its dot.
  if ([text, text.normalize()].some((one) => TAPPABLE.test(one))) return 'reminder_address';
  const after = { text, schedule };
  if (key(after) === key(before)) return 'reminder_same';
  return { action, reminderId, ...(before ? { before } : {}), after };
}

export async function runChange(
  parts: ReminderParts,
  request: ChangeRequest,
  context: BlockContext<never, never>,
): Promise<GateResponse> {
  const action = request.name;
  if (!parts.hasChat()) return refuse(context, action, 'no_chat');
  let saved: Saved;
  try {
    saved = parts.store.read();
  } catch {
    return refuse(context, action, 'reminders_damaged');
  }
  const now = context.clock.now().getTime();
  const wanted = proposed(saved, request, now, context.settings.timezone);
  if (typeof wanted === 'string') return refuse(context, action, wanted);
  return carryOut(parts, context, wanted);
}
