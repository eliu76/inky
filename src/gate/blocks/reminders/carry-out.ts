// A change or an undo, from what it proposes to what is saved: checked, ruled on, then saved at once
// or asked, and checked again after "yes". What a reminder says is outside text: it is in no log
// entry and no error.

import { localDate } from '../../../time.ts';
import type { GateResponse } from '../../../types.ts';
import { notAsked, PENDING } from '../../asked.ts';
import { UNCHANGED, type BlockContext } from '../../block.ts';
import { decide } from '../../decide.ts';
import type { Approved, Prepared } from '../../gate.ts';
import { limitRule, type Limited, type Place } from '../../limit.ts';
import { limitReason } from '../../message.ts';
import { loadSettings } from '../../settings.ts';
import { about } from './list.ts';
import type { ReminderParts, ReminderProposal } from './operations.ts';
import { MAX_STANDING, refusal, refuse, type Rule } from './problems.ts';
import { comingAt, isNight, whenInWords } from './times.ts';
import type { Content, Reminder, Saved } from './types.ts';
import { noteText, words, type ReminderContext } from './words.ts';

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

/** Asks the user about a change or an undo. Nothing is changed by this. */
async function askFor(
  context: BlockContext<never, never>,
  proposal: ReminderProposal,
  rule: string,
  asking: ReminderContext,
): Promise<GateResponse> {
  const { actionId, conversation } = context;
  const { limited } = asking;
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
  if (!asked) context.log({ action: proposal.action, decision: 'refuse', rule: 'no_chat' });
  const problem = notAsked(asked?.reason ?? 'chat_unavailable', context.stopped());
  const message = withWhy("This needs the user's approval", problem.message);
  return { actionId, ...problem, message };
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
  const { actionId } = context;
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
    return askFor(context, proposal, ruled.rule, { next, oldNext, limited: ruled.limited });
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
