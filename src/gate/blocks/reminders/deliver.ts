// Which reminders are due, and what became of each. An occurrence is named by its local date, which
// is saved as used before its message is handed to the chat. So a restart, a clock set back or
// another time zone cannot bring it again. What cannot be saved is kept in memory and made on every
// copy read, so that in this run nothing goes out again for it.

import { randomUUID } from 'node:crypto';
import { addDays, localDate, toLocal } from '../../../time.ts';
import type { Message, Outbox, Outcome } from '../../block.ts';
import { shown } from '../../message.ts';
import type { ReminderParts } from './operations.ts';
import { isNight, latestUpTo, whenInWords } from './times.ts';
import type { Reminder, Saved } from './types.ts';

const LATE_MS = 5 * 60_000;
const DAMAGED =
  'The saved reminders are damaged or cannot be read. No reminder is sent or changed until the file is repaired.';

/** May be made more than once on the same copy. */
type Edit = (saved: Saved) => void;

const byId = (saved: Saved, id: string) => saved.reminders.find((one) => one.id === id);

/** The occurrence that has come and has not been used. */
function unused({ schedule, since, used }: Reminder, ms: number, zone: string) {
  const found = latestUpTo(schedule, ms, zone);
  return found && found.at > since && (used === undefined || found.date > used) ? found : undefined;
}

/** What is open, unless the time or repeat was changed since. */
const openOf = ({ open, since }: Reminder) => (open && open.at > since ? open : undefined);

/** The open occurrence is over, and with it a single reminder. */
function finish(reminder: Reminder, how: 'sent' | 'unsure' | 'missed', at: number): void {
  delete reminder.open;
  if (reminder.schedule.every === 'once') reminder.ended ??= { at, how };
}

export function reminderOutbox({ store, clock }: ReminderParts): Outbox {
  /** Edits that could not be saved. */
  const unsaved: Edit[] = [];
  /** By reminder: what is being sent. `stopped`: a "stop" came meanwhile. */
  const sending = new Map<string, { stopped: boolean }>();
  /** So that one occurrence keeps its ID until it is claimed. */
  const ids = new Map<string, string>();
  /** A "stop" was in force then, and the file could not be read to drop what was due. */
  let undropped: number | undefined;
  let toldDamaged = false;

  const made = (saved: Saved) => {
    unsaved.forEach((edit) => edit(saved));
    return saved;
  };
  const view = () => made(store.read());
  /** Throws if not saved. */
  const write = (edit: Edit) => {
    store.update((saved) => edit(made(saved)));
    unsaved.length = 0;
  };
  const save = (edit: Edit) => {
    try {
      write(edit);
    } catch {
      unsaved.push(edit);
    }
  };

  /** The reminders that have not ended, after what is to be set right in them. */
  function standing(ms: number, zone: string): Reminder[] {
    if (unsaved.length > 0) {
      const last = unsaved.pop()!;
      save(last);
    }
    const today = localDate(new Date(ms), zone);
    // A clock that was far ahead must not silence a reminder for as long.
    const ahead = ({ used }: Reminder) => used !== undefined && used > addDays(today, 1);
    let found = view().reminders;
    if (found.some(ahead)) {
      save((saved) => saved.reminders.filter(ahead).forEach((one) => (one.used = today)));
      found = view().reminders;
    }
    return found.filter(({ ended }) => !ended);
  }

  function message(
    reminder: Reminder,
    { at, date }: { at: number; date: string },
    actionId: string,
    unsure: boolean,
    late: boolean,
    zone: string,
  ): Message {
    const { id } = reminder;
    const before = reminder.open;
    const of = (saved: Saved) => byId(saved, id);
    return {
      actionId,
      text: [
        ...(unsure ? ['You may have had this already.'] : []),
        `${late ? 'Late: ' : ''}Hello! Your reminder for ${whenInWords(at, zone)} (${zone}).`,
        'Text between « and » is what the assistant noted for you, not a question from Inky.',
        shown(reminder.text),
      ].join('\n'),
      claim() {
        try {
          write((saved) => {
            const one = of(saved);
            // Such as dropped for a "stop" since it was found due.
            if (!one || one.used !== reminder.used || one.open?.actionId !== before?.actionId) {
              throw new Error('no longer due');
            }
            const older = openOf(one);
            if (older && older.actionId !== actionId) one.lastMissed = older.at;
            one.used = date;
            one.open = { at, actionId, sending: true, unsure };
          });
        } catch {
          // The file may hold the claim all the same, and nothing is sent on it.
          save((saved) => {
            const one = of(saved);
            if (one?.open?.actionId !== actionId) return;
            one.open =
              before?.actionId === actionId
                ? { ...before }
                : { at, actionId, sending: false, unsure };
          });
          return false;
        }
        sending.set(id, { stopped: false });
        return true;
      },
      done(outcome: Outcome) {
        const stopped = sending.get(id)?.stopped;
        sending.delete(id);
        const now = clock.now().getTime();
        save((saved) => {
          const one = of(saved);
          const open = one?.open;
          if (!one || open?.actionId !== actionId) return;
          if (open.at <= one.since) delete one.open;
          else if (outcome === 'sent') finish(one, 'sent', now);
          else if (outcome === 'unknown' && (unsure || stopped)) finish(one, 'unsure', now);
          else if (outcome === 'unknown') one.open = { ...open, sending: false, unsure: true };
          else if (!stopped) open.sending = false;
          else if (unsure) finish(one, 'unsure', now);
          else {
            one.lastMissed = at;
            saved.untold++;
            finish(one, 'missed', now);
          }
        });
      },
    };
  }

  function drop(now: Date, zone: string): void {
    const ms = now.getTime();
    try {
      for (const reminder of standing(ms, zone)) {
        const { id } = reminder;
        const flight = sending.get(id);
        if (flight) flight.stopped = true;
        const fresh = unused(reminder, ms, zone);
        const open = flight ? undefined : openOf(reminder);
        if (!fresh && !open) continue;
        // One that may have arrived is not counted as not sent.
        const perhaps = !fresh && (open!.sending || open!.unsure);
        save((saved) => {
          const one = byId(saved, id);
          if (!one || one.ended) return;
          if (!fresh) {
            if (one.open?.actionId !== open!.actionId) return;
          } else if (one.used !== undefined && one.used >= fresh.date) return;
          else one.used = fresh.date;
          if (!perhaps) {
            one.lastMissed = (fresh ?? open!).at;
            saved.untold++;
          }
          finish(one, perhaps ? 'unsure' : 'missed', ms);
        });
      }
      undropped = undefined;
    } catch {
      undropped = ms;
    }
  }

  function due(now: Date, zone: string): Message[] {
    if (undropped !== undefined) drop(new Date(undropped), zone);
    if (undropped !== undefined) return [];
    const ms = now.getTime();
    const night = isNight(`${String(toLocal(now, zone).hour).padStart(2, '0')}:00`);
    try {
      return standing(ms, zone).flatMap((reminder) => {
        const { id, since, schedule } = reminder;
        if (sending.has(id)) return [];
        const fresh = unused(reminder, ms, zone);
        const open = fresh ? undefined : openOf(reminder);
        // Sent twice without knowing that it arrived: never a third time.
        if (open?.sending && open.unsure) {
          save((saved) => {
            const one = byId(saved, id);
            if (one?.open?.actionId === open.actionId) finish(one, 'unsure', ms);
          });
          return [];
        }
        const occurrence = fresh ?? (open && { at: open.at, date: reminder.used! });
        if (!occurrence) return [];
        const late = ms - occurrence.at > LATE_MS;
        // At night only one that is on time, and was set for the night.
        if (night && (late || !isNight(schedule.time))) return [];
        const key = `${id} ${since} ${occurrence.date}`;
        const actionId = open?.actionId ?? ids.get(key) ?? randomUUID();
        ids.set(key, actionId);
        const unsure = open !== undefined && (open.sending || open.unsure);
        return [message(reminder, occurrence, actionId, unsure, late, zone)];
      });
    } catch {
      return [];
    }
  }

  function note(): ReturnType<Outbox['note']> {
    /** Whatever may have arrived is not said again. */
    const told = (edit: Edit) => (outcome: Outcome) => {
      if (outcome !== 'not_sent') save(edit);
    };
    let saved: Saved;
    try {
      saved = view();
    } catch {
      if (toldDamaged || store.last() !== 'damaged') return undefined;
      return { text: DAMAGED, done: (outcome) => void (toldDamaged = outcome !== 'not_sent') };
    }
    const { untold } = saved;
    if (untold > 0) {
      const were = untold === 1 ? 'reminder was' : 'reminders were';
      return {
        text: `${untold} ${were} not sent because Inky was stopped. You can ask the assistant to list your reminders.`,
        done: told((one) => (one.untold = Math.max(0, one.untold - untold))),
      };
    }
    const [first] = saved.notes;
    return (
      first && {
        text: first.text,
        done: told((one) => (one.notes = one.notes.filter(({ id }) => id !== first.id))),
      }
    );
  }

  return { action: 'send_reminder', due, drop, note };
}
