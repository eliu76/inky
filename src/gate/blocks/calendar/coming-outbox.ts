// Reminders of coming events, as messages of the calendar block (R63, R65, R66). When to look, what
// is due from the latest look, and what is saved before it goes out. The checks of "stop" and the
// policy, the send and the log are the gate's.

import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { formatRfc3339, isNight, localDate } from '../../../time.ts';
import { NotRead, type Message, type OpenParts, type Outbox, type Outcome } from '../../block.ts';
import { loadSettings } from '../../settings.ts';
import { ComingStore, MAX_MESSAGES, type Saved } from './coming-store.ts';
import { comingText } from './coming-text.ts';
import { due, qualifying, type Coming } from './coming.ts';
import { notRead, readAll, type Source } from './read.ts';

const MINUTE_MS = 60_000;
/** Read beyond the time of the reminder, so that the next looks need not be on the second. */
const AHEAD_MINUTES = 10;
const LOOK_MS = 5 * MINUTE_MS;
/** What is sent was read less than this long ago (R63.4). */
const FRESH_MS = MINUTE_MS;
const UNREAD_MS = 30 * MINUTE_MS;
/** Longer without being asked what is due, and Inky was not running. */
const GAP_MS = 2 * MINUTE_MS;
const MAX_A_DAY = 2;
const LAST =
  'This was the last event reminder today: Inky sends at most 5 a day. Look at your calendar for the rest.';
const CANNOT_READ = 'I cannot read your calendar, so event reminders may be missing.';

/** A moment on both clocks: the monotonic one may stand still while the computer sleeps. */
type Stamp = { mono: number; wall: number };

/** What a message marks as used, and how that is taken back. `mark` is false if it may not go. */
type Use = {
  mark(saved: Saved, now: number): boolean;
  unmark(saved: Saved): void;
};

const night = (now: Date, zone: string) => isNight(formatRfc3339(now, zone).slice(11, 16));

const sameAs = (one: Coming) => (entry: Saved['sent'][number]) =>
  entry.event === one.event && entry.start === one.start;

const unused = (saved: Saved, one: Coming) =>
  !saved.sent.some(sameAs(one)) &&
  saved.sent.filter(({ event, on }) => event === one.event && on === saved.day).length < MAX_A_DAY;

const announce = (events: Coming[]): Use => ({
  mark(saved, now) {
    if (!events.every((one) => one.start > now && unused(saved, one))) return false;
    saved.sent.push(...events.map(({ event, start }) => ({ event, start, on: saved.day })));
    return true;
  },
  unmark(saved) {
    saved.sent = saved.sent.filter((entry) => !events.some((one) => sameAs(one)(entry)));
  },
});

const cannotRead: Use = {
  mark(saved) {
    if (saved.unreadSaid) return false;
    saved.unreadSaid = true;
    return true;
  },
  unmark(saved) {
    saved.unreadSaid = false;
  },
};

export function comingOutbox(parts: OpenParts): Outbox {
  const { clock, config, undoPath } = parts;
  const path = undoPath === undefined ? undefined : join(dirname(undoPath), 'event-reminders.json');
  const store = new ComingStore(path, (line) => parts.say(line));
  /** The latest look that succeeded. In memory only. */
  let looked: { at: Stamp; events: Coming[] } | undefined;
  let tried: Stamp | undefined;
  /** The latest try failed: the next comes after a minute, not after 5 (R65.1). */
  let retry = false;
  /** Since the last success, or the first try after a break. */
  let unread: { since: Stamp; failed: boolean } | undefined;
  let asked: { at: Stamp; startedAt: number | undefined } | undefined;
  /** Stays until a message may have arrived, so that the gate's wait after a failure holds. */
  let actionId: string | undefined;

  const stamp = (): Stamp => ({ mono: clock.monotonicMs(), wall: clock.now().getTime() });
  const age = ({ mono, wall }: Stamp) =>
    Math.max(clock.monotonicMs() - mono, Math.abs(clock.now().getTime() - wall));

  function minutesSet(): number | undefined {
    const loaded = config && loadSettings(config.settingsPath);
    return loaded?.ok ? loaded.settings.eventReminderMinutes : undefined;
  }

  /** Of the latest look, however old, what is due and not used up. One of each event. */
  function pending(saved: Saved, now: Date, minutes: number, zone: string): Coming[] {
    const found = due(looked?.events ?? [], now, minutes, zone, parts.startedAt());
    const each = new Map(found.toReversed().map((one) => [one.event, one]));
    return found.filter((one) => each.get(one.event) === one && unused(saved, one));
  }

  /**
   * Night, "stop", the switch off and a time in which Inky did not run count as no time without a
   * look. Asked before a look begins and before anything is due. True while nothing may be sent.
   * After such a time, or once the clock was set, the next look waits for nothing.
   */
  function resting(now: Date, zone: string): boolean {
    const startedAt = parts.startedAt();
    const off = minutesSet() === undefined || startedAt === undefined || night(now, zone);
    const broken = asked && (age(asked.at) > GAP_MS || asked.startedAt !== startedAt);
    if (off || broken) unread = undefined;
    if (broken) tried = undefined;
    asked = { at: stamp(), startedAt };
    return off;
  }

  function wanted(now: Date, zone: string): boolean {
    try {
      const off = resting(now, zone);
      const minutes = minutesSet();
      if (off || minutes === undefined || !parts.hasChat()) return false;
      const since = tried ? age(tried) : Infinity;
      if (since < FRESH_MS) return false;
      const saved = store.read(localDate(now, zone));
      if (!saved || saved.count >= MAX_MESSAGES) return false;
      return retry || since >= LOOK_MS || pending(saved, now, minutes, zone).length > 0;
    } catch {
      return false;
    }
  }

  async function run(source: Source | undefined, now: Date, zone: string): Promise<void> {
    const minutes = minutesSet();
    if (minutes === undefined) return;
    const at = stamp();
    // Also after a time in which no look was wanted.
    if (!tried || age(tried) > 2 * LOOK_MS) unread = undefined;
    unread ??= { since: at, failed: false };
    tried = at;
    try {
      if (!source) throw new NotRead('not_connected');
      const until = new Date(now.getTime() + (minutes + AHEAD_MINUTES) * MINUTE_MS);
      const events = await readAll(source, now.toISOString(), until.toISOString()).catch(notRead);
      looked = { at, events: qualifying(events, zone) };
      unread = { since: stamp(), failed: false };
      retry = false;
    } catch (error) {
      retry = true;
      if (unread) unread.failed = true;
      throw error;
    }
  }

  function message(text: string, use: Use, counted: number, zone: string): Message {
    let day = '';
    return {
      actionId: (actionId ??= randomUUID()),
      text: counted === MAX_MESSAGES - 1 ? `${text}\n${LAST}` : text,
      claim() {
        const now = clock.now();
        if (night(now, zone) || minutesSet() === undefined) return false;
        return store.update(localDate(now, zone), (saved) => {
          // The count says whether the text is right to call itself the last.
          if (saved.count !== counted || !use.mark(saved, now.getTime())) return false;
          saved.count++;
          day = saved.day;
          return true;
        });
      },
      done(outcome: Outcome) {
        if (outcome !== 'not_sent') {
          actionId = undefined;
          return;
        }
        // If this cannot be saved, it stays used.
        store.update(localDate(clock.now(), zone), (saved) => {
          use.unmark(saved);
          if (saved.day === day) saved.count = Math.max(0, saved.count - 1);
          return true;
        });
      },
    };
  }

  function messages(now: Date, zone: string): Message[] {
    const saved = store.read(localDate(now, zone));
    const off = resting(now, zone);
    const minutes = minutesSet();
    if (off || minutes === undefined || !saved || saved.count >= MAX_MESSAGES) return [];
    const events = looked && age(looked.at) < FRESH_MS ? pending(saved, now, minutes, zone) : [];
    if (events.length > 0) {
      return [message(comingText(events, zone), announce(events), saved.count, zone)];
    }
    if (saved.unreadSaid || !unread?.failed || age(unread.since) < UNREAD_MS) return [];
    return [message(CANNOT_READ, cannotRead, saved.count, zone)];
  }

  return {
    action: 'send_event_reminder',
    look: { reads: 'read_calendar', wanted, run },
    due(now, zone) {
      try {
        return messages(now, zone);
      } catch {
        return [];
      }
    },
    // Nothing is to be dropped: `startedAt` does that. But a read erases what is old (R68.3).
    drop(now, zone) {
      store.read(localDate(now, zone));
    },
    note: () => undefined,
  };
}
