// Listing, setting, changing and deleting reminders. What a reminder says is outside text: it is
// in no log entry and no error.

import { randomUUID } from 'node:crypto';
import { isDate, localDate } from '../../../time.ts';
import type { GateResponse, Refusal } from '../../../types.ts';
import { notAsked, PENDING } from '../../asked.ts';
import { UNCHANGED, type Answer, type BlockContext, type ReadContext } from '../../block.ts';
import { decide } from '../../decide.ts';
import type { Approved, Prepared } from '../../gate.ts';
import { limitRule, type Limited, type Place } from '../../limit.ts';
import { limitReason } from '../../message.ts';
import { loadSettings } from '../../settings.ts';
import type { ChangeRequest, ReminderParts } from './operations.ts';
import { comingAt, isNight, onceAt, repeatInWords, whenInWords } from './times.ts';
import type { Content, Reminder, Saved, Schedule } from './types.ts';
import { noteText, words, type ReminderContext } from './words.ts';

/** A change as it is asked and saved. What does not apply is left out, never `undefined`. */
export type ReminderProposal = {
  action: 'set_reminder' | 'change_reminder' | 'delete_reminder' | 'undo_reminder';
  reminderId: string;
  /** The reminder as it stands. Missing if none does. */
  before?: Content;
  /** As it is to stand. Missing if it is to be deleted. */
  after?: Content;
  /** The change that is taken back. */
  undoes?: string;
};

const MAX_TEXT = 200;
const MAX_STANDING = 20;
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

type Rule =
  | 'no_chat'
  | 'reminders_damaged'
  | 'reminder_unknown'
  | 'reminder_text'
  | 'reminder_address'
  | 'reminder_time'
  | 'reminder_same'
  | 'reminder_past'
  | 'reminder_far'
  | 'reminder_full'
  | 'reminder_duplicate'
  | 'reminder_changed'
  | 'nothing_to_undo'
  | 'already_undone'
  | 'internal_error';

const REFUSALS = new Map<Rule, readonly [Refusal, string]>([
  ['no_chat', ['chat_unavailable', 'No chat is connected, so no reminder could reach the user.']],
  ['reminders_damaged', ['internal_error', 'The saved reminders are damaged or cannot be read.']],
  ['reminder_unknown', ['invalid_request', 'There is no reminder with this ID.']],
  ['reminder_text', ['invalid_request', `The text must have 1 to ${MAX_TEXT} characters.`]],
  [
    'reminder_address',
    [
      'invalid_request',
      'The text holds something that a chat can make tappable, such as a web or mail address, an @name, a #tag, a /command, a file name, a date in digits or a long number. Write it without.',
    ],
  ],
  [
    'reminder_time',
    [
      'invalid_request',
      'This is not a time for this repeat. `once` takes `date` (YYYY-MM-DD) and `time` (HH:MM), or only `inMinutes`; daily takes `time`; weekly `days` and `time`; monthly `dayOfMonth` and `time`.',
    ],
  ],
  ['reminder_same', ['invalid_request', 'The reminder is like this already.']],
  ['reminder_past', ['invalid_request', 'That time has passed.']],
  ['reminder_far', ['invalid_request', 'That date is more than a year ahead.']],
  [
    'reminder_full',
    [
      'invalid_request',
      `${MAX_STANDING} reminders are set, which is the most. One has to be deleted first.`,
    ],
  ],
  ['reminder_duplicate', ['invalid_request', 'The same reminder is set already.']],
  ['reminder_changed', ['event_changed', 'The reminder was changed, sent or deleted meanwhile.']],
  ['nothing_to_undo', ['nothing_to_undo', 'There is nothing to undo.']],
  ['already_undone', ['already_undone', 'That change was already undone.']],
  [
    'internal_error',
    [
      'internal_error',
      "That change is dated later than the computer's clock now reads, so Inky does not undo it. Check the clock.",
    ],
  ],
]);

const refusal = (actionId: string, rule: Rule) => {
  const [reason, message] = REFUSALS.get(rule)!;
  return { status: 'refused' as const, actionId, reason, message: `${message} ${UNCHANGED}` };
};

export function refuse(
  context: BlockContext<never, never>,
  action: string,
  rule: Rule,
): GateResponse {
  context.log({ action, decision: 'refuse', rule });
  return refusal(context.actionId, rule);
}

export const standing = (saved: Saved, id: string): Reminder | undefined =>
  saved.reminders.find((one) => one.id === id && !one.ended);

/** The same for two that say and do the same. */
export const key = (content: Content | undefined) =>
  content && JSON.stringify([content.text, Object.entries(content.schedule).sort()]);

/** Why the reminders as they are now do not take this change. */
function unfit(
  saved: Saved,
  { reminderId, before, after, undoes }: ReminderProposal,
  now: number,
  zone: string,
): Rule | undefined {
  const found = standing(saved, reminderId);
  if (key(found) !== key(before)) return 'reminder_changed';
  if (undoes && !saved.changes.some((one) => one.actionId === undoes && !one.undone)) {
    return 'reminder_changed';
  }
  const due = found?.schedule.every === 'once' && comingAt(found.schedule, now, zone) <= now;
  if (undoes && due) return 'reminder_past';
  if (!after) return undefined;
  const { schedule } = after;
  if (schedule.every === 'once') {
    if (comingAt(schedule, now, zone) <= now) return 'reminder_past';
    const today = localDate(new Date(now), zone);
    const inAYear = `${Number(today.slice(0, 4)) + 1}${today.slice(4)}`;
    if (schedule.date > inAYear) return 'reminder_far';
  }
  const others = saved.reminders.filter((one) => !one.ended && one.id !== reminderId);
  if (!found && others.length >= MAX_STANDING) return 'reminder_full';
  return others.some((one) => key(one) === key(after)) ? 'reminder_duplicate' : undefined;
}

/** What the assistant is told of one reminder. */
function about(id: string, { text, schedule }: Content, next: number, zone: string) {
  return {
    reminderId: id,
    repeat: repeatInWords(schedule),
    next: whenInWords(next, zone),
    untrusted: { text },
  };
}

export async function listReminders(
  parts: ReminderParts,
  { actionId, settings }: ReadContext<never>,
): Promise<Answer> {
  let saved: Saved;
  try {
    saved = parts.store.read();
  } catch {
    return { response: refusal(actionId, 'reminders_damaged'), why: 'reminders_damaged' };
  }
  const zone = settings.timezone;
  const now = parts.clock.now().getTime();
  const reminders = saved.reminders
    .filter((one) => !one.ended)
    .map((one) => ({ one, next: comingAt(one.schedule, now, zone, one.used) }))
    .sort((a, b) => a.next - b.next)
    .map(({ one, next }) => ({
      ...about(one.id, one, next, zone),
      ...(one.lastMissed === undefined ? {} : { lastNotSent: whenInWords(one.lastMissed, zone) }),
    }));
  const finished = saved.reminders
    .flatMap(({ ended, ...one }) => (ended ? [{ ...one, ...ended }] : []))
    .sort((a, b) => b.at - a.at)
    .map(({ id, how, at, schedule, text }) => ({
      reminderId: id,
      how,
      when: whenInWords(at, zone),
      repeat: repeatInWords(schedule),
      untrusted: { text },
    }));
  const result = { timeZone: zone, reminders, finished };
  const note = reminders.length === 0 ? { note: 'No reminder is set.' } : {};
  return { response: { status: 'ok', actionId, result, ...note } };
}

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

type Ruling =
  | { kind: 'refuse'; rule: string }
  | { kind: 'ask'; rule: string; limited?: Limited }
  | { kind: 'run'; rule: string; place: Extract<Place, { ok: true }> };

/** The policy decides first. What follows can only turn "allow" into "ask", never the reverse. */
function ruling(
  context: BlockContext<never, never>,
  action: string,
  after: Content | undefined,
): Ruling {
  const { verdict, rule } = decide(context.policy, action, 'none');
  if (verdict === 'refuse') return { kind: 'refuse', rule };
  if (verdict === 'ask') return { kind: 'ask', rule };
  if (after && isNight(after.schedule.time)) return { kind: 'ask', rule: 'reminders.night' };
  const place = context.take(); // shared with the calendar (R1A)
  if (!place.ok) return { kind: 'ask', rule: limitRule(place.limited), limited: place.limited };
  return { kind: 'run', rule, place };
}

/** False if the reminders were not saved, or may not have been. */
function save(
  parts: ReminderParts,
  { reminderId, before, after, undoes }: ReminderProposal,
  actionId: string,
  note?: string,
): boolean {
  const now = parts.clock.now().getTime();
  try {
    parts.store.update((saved) => {
      const found = saved.reminders.find((one) => one.id === reminderId);
      if (!after) {
        found!.ended = { at: now, how: 'deleted' };
        delete found!.open;
      } else if (!found) {
        saved.reminders.push({ id: reminderId, since: now, ...after });
      } else {
        const moved = found.ended || key({ ...found, text: after.text }) !== key(after);
        Object.assign(found, after);
        delete found.ended;
        if (moved) {
          found.since = now;
          delete found.open;
        }
        // An undo keeps it, so that it cannot bring a time that was used.
        if (moved && !undoes) delete found.used;
      }
      if (undoes) saved.changes.find((one) => one.actionId === undoes)!.undone = true;
      else saved.changes.push({ actionId, at: now, reminderId, before, after });
      if (note) saved.notes.push({ id: actionId, text: note });
    }, true);
    return true;
  } catch {
    return false;
  }
}

const notSaved = (actionId: string): GateResponse => ({
  status: 'failed',
  actionId,
  reason: 'internal_error',
  message: 'The reminders could not be saved. List them to see what is saved now.',
});

/** The dates used already, which an undo keeps: the next time is none of them. */
const usedBy = (saved: Saved, { reminderId, undoes }: ReminderProposal) =>
  undoes ? saved.reminders.find((one) => one.id === reminderId)?.used : undefined;

/** What the assistant is told of a change that was saved. */
function done(
  actionId: string,
  { reminderId, before, after, undoes }: ReminderProposal,
  now: number,
  zone: string,
  used: string[] | undefined,
): GateResponse {
  const content = (after ?? before)!;
  const result = {
    ...about(reminderId, content, comingAt(content.schedule, now, zone, used), zone),
    timeZone: zone,
    ...(after ? {} : { deleted: true }),
    ...(undoes ? { undone: true } : {}),
  };
  return { status: 'ok', actionId, result };
}

/**
 * A change or an undo: refused if it does not fit what is saved or the policy says so, asked, or
 * saved at once, and the user told of it.
 */
export async function carryOut(
  parts: ReminderParts,
  context: BlockContext<never, never>,
  proposal: ReminderProposal,
): Promise<GateResponse> {
  const { actionId, conversation } = context;
  const { action, before, after } = proposal;
  const zone = context.settings.timezone;
  const now = context.clock.now().getTime();
  let saved: Saved;
  try {
    saved = parts.store.read();
  } catch {
    return refuse(context, action, 'reminders_damaged');
  }
  const why = unfit(saved, proposal, now, zone);
  if (why) return refuse(context, action, why);

  const used = usedBy(saved, proposal);
  const nextOf = ({ schedule }: Content) => whenInWords(comingAt(schedule, now, zone, used), zone);
  const next = nextOf((after ?? before)!);
  const oldNext = before && after ? nextOf(before) : undefined;
  const what = words.summary(proposal, { next }, zone);

  // No `await` from the policy's decision to the place taken under the limit (R1A.7).
  const ruled = ruling(context, action, after);
  if (ruled.kind === 'refuse') {
    context.log({ action, decision: 'refuse', rule: ruled.rule });
    const message = `The policy does not allow this. ${UNCHANGED}`;
    return { status: 'refused', actionId, reason: 'policy', message };
  }

  if (ruled.kind === 'ask') {
    const { rule, limited } = ruled;
    const asking: ReminderContext = { next, oldNext, limited };
    const asked = await context.ask({ actionId, conversation, rule, proposal }, asking);
    const because = limited
      ? limitReason(limited)
      : rule === 'reminders.night' && 'its time is from 21:00 to 07:00';
    const withWhy = (start: string, message: string) =>
      because ? `${start} because ${because}. ${message}` : message;
    if (asked?.ok) {
      const message = withWhy('The user is being asked', PENDING);
      const { expiresAt } = asked.approval;
      return { status: 'pending_approval', actionId, expiresAt, message };
    }
    // The gate has logged why a question it created did not stay open.
    if (!asked) context.log({ action, decision: 'refuse', rule: 'no_chat' });
    const problem = notAsked(asked?.reason ?? 'chat_unavailable', context.stopped());
    const message = withWhy("This needs the user's approval", problem.message);
    return { actionId, ...problem, message };
  }

  const { place, rule } = ruled;
  if (!context.log({ action, decision: 'allow', rule })) {
    place.giveBack();
    const message = `The action log cannot be written, so this is refused. ${UNCHANGED}`;
    return { status: 'refused', actionId, reason: 'log_unavailable', message };
  }
  const note = noteText(proposal, next, oldNext);
  const reply = done(actionId, proposal, now, zone, used);
  let failed = false;
  const { within } = place;
  const response = await context.send(what, { action, subject: 'solo', within }, async () => {
    failed = !save(parts, proposal, actionId, note);
    return failed ? notSaved(actionId) : reply;
  });
  const result = failed ? 'not_saved' : 'reason' in response ? response.reason : response.status;
  const logged = context.log({ action, decision: 'result', rule: response.status, result });
  if (logged || response.status !== 'ok') return response;
  return { ...response, note: 'The result could not be written to the log.' };
}

/** After "yes", for a change and for an undo. */
export async function approveChange(
  parts: ReminderParts,
  { actionId, proposal }: Approved,
): Promise<Prepared> {
  const loaded = loadSettings(parts.config!.settingsPath);
  if (!loaded.ok) {
    const message = `The settings file is missing or invalid. ${UNCHANGED}`;
    return {
      kind: 'stop',
      response: { status: 'refused', actionId, reason: 'settings_invalid', message },
    };
  }
  const zone = loaded.settings.timezone;
  // A copy, as the gate's own is frozen.
  const approved = structuredClone(proposal) as ReminderProposal;
  return {
    kind: 'send',
    // Looked at right before the save, with nothing between the two.
    claim: () => {
      let why: Rule | undefined;
      try {
        why = unfit(parts.store.read(), approved, parts.clock.now().getTime(), zone);
      } catch {
        why = 'reminders_damaged';
      }
      if (!why) return null;
      const response = refusal(actionId, why);
      return { ...response, message: `${response.message} Its approval is used up.` };
    },
    send: async () => {
      const now = parts.clock.now().getTime();
      const used = usedBy(parts.store.read(), approved);
      const reply = done(actionId, approved, now, zone, used);
      return save(parts, approved, actionId) ? reply : notSaved(actionId);
    },
  };
}
