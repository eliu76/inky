// What the web page is given (plan section 14.3): the state, the open questions, the day, the log's
// rows and the blocks' tabs, and nothing by which anything could be done. It only looks. What it
// starts is reading: of the day, and of what a block reads while the page is open. The gate and the
// policy decide each like any read.

import { formatRfc3339, localDate } from '../time.ts';
import type { Verdict } from '../tool-limit/types.ts';
import type { Clock } from '../types.ts';
import type { Day, PageApi, View } from '../web/types.ts';
import type { ChatRoute } from './chat.ts';
import type { ConfigPaths, DayRead, Gate } from './gate.ts';
import { recentActions } from './page-log.ts';
import { loadPolicy } from './policy.ts';
import { loadSettings } from './settings.ts';

/** How long one answer serves all that ask, so that a flood costs next to nothing. */
const ANSWER_MS = 1000;
/** R38.2: the day is read at most this often, and again after so long while the page is open. */
const APART_MS = 60_000;
const AGAIN_MS = 5 * 60_000;
const LOADING_MS = 20_000;

const UNREAD = 'I could not read your calendar, so I do not know what is on today.';
const SOON = 'Inky reads your calendar again within a minute.';

/** For a part that can fail by itself. The error is not repeated (R37.5). */
function attempt<T, F>(work: () => T, otherwise: F): T | F {
  try {
    return work();
  } catch {
    return otherwise;
  }
}

/** Such as "Monday 28 December". */
function dateInWords(date: Date, timeZone: string): string {
  const part = (options: Intl.DateTimeFormatOptions) =>
    date.toLocaleDateString('en-US', { ...options, timeZone });
  return `${part({ weekday: 'long' })} ${part({ day: 'numeric' })} ${part({ month: 'long' })}`;
}

export function pageApi(parts: {
  clock: Clock;
  gate: Gate;
  /** Missing if no chat is connected. */
  chat?: Pick<ChatRoute, 'pageQuestions'>;
  config: ConfigPaths;
  logPath: string;
  /** True if the last log entry could not be written. */
  logFailing(): boolean;
  /** What the last look at the assistant's tool limit found. The page starts none. */
  toolLimit(): Verdict | undefined;
  /** A number that every "stop" changes. */
  stops?(): number;
}): PageApi {
  const { clock, gate, chat, config } = parts;
  const actions = recentActions(parts.logPath);
  /** The one reading of the day, shared by all pages. */
  let reading: DayRead | undefined;
  /** When the last read began, on the monotonic clock. */
  let began = -Infinity;
  let underWay = false;
  /** Set when there is no reading to go on with: the next need not wait five minutes. */
  let givenUp = false;
  let answer: { view: View; at: number; stopped: boolean } | undefined;

  const mayRead = () => !gate.stopped && !underWay && clock.monotonicMs() - began >= APART_MS;

  function day(opened: boolean, date: string, timeZone: string): Day {
    // Nothing old passes for today's: not after "stop", midnight or a change of the time zone.
    const current = reading?.live() && reading.date === date && reading.timeZone === timeZone;
    if (gate.stopped || (reading && !current)) {
      reading = undefined;
      givenUp = true;
    }
    if (mayRead() && (opened || givenUp || clock.monotonicMs() - began >= AGAIN_MS)) {
      began = clock.monotonicMs();
      underWay = true;
      givenUp = false;
      const stops = parts.stops?.();
      void gate.readDay().then((read) => {
        reading = read;
        // One that "stop" ended did not fail: after "start" it need not wait five minutes.
        givenUp ||= !read && parts.stops?.() !== stops;
        underWay = false;
        answer = undefined;
      });
    }
    const say = gate.dayRefused();
    if (say !== undefined) return { kind: 'none', say };
    if (reading) {
      const { events, more } = reading;
      const readAt = formatRfc3339(new Date(reading.readAt), timeZone).slice(11, 16);
      const empty = 'Nothing is on your calendar today.';
      return { kind: 'read', readAt, events, more, empty };
    }
    const loading = underWay && clock.monotonicMs() - began < LOADING_MS;
    if (loading) return { kind: 'loading' };
    // Given up and not yet read again: nothing failed, the minute is not over (R38.2).
    return { kind: 'none', say: givenUp && !underWay ? SOON : UNREAD };
  }

  function build(opened: boolean): View {
    const policy = loadPolicy(config.policyPath);
    const settings = loadSettings(config.settingsPath);
    const timeZone = settings.ok ? settings.settings.timezone : 'UTC';
    const now = clock.now();
    const stopped = gate.stopped;
    const time = (ms: number) => formatRfc3339(new Date(ms), timeZone).slice(11, 16);
    const limit = parts.toolLimit();
    const warnings = [
      !policy.ok && 'The policy file is missing or invalid, so everything is refused.',
      !settings.ok && 'The settings file is missing or invalid, so everything is refused.',
      parts.logFailing() && 'The action log cannot be written, so actions are refused.',
      !gate.calendarConnected && 'No calendar is connected.',
      !chat && 'No chat is connected.',
      limit && limit.result !== 'in_place' && "The assistant's tool limit is not confirmed.",
    ].filter((warning) => typeof warning === 'string');

    const asked = attempt(() => chat?.pageQuestions() ?? [], undefined);
    let none = 'No question is open.';
    if (stopped) none += ' "Stop" cancels them all.';
    else if (!chat) none = 'No chat is connected, so Inky cannot ask you anything.';
    const questions: View['questions'] = attempt(
      () => {
        const list = asked!
          .filter(({ delivered }) => delivered)
          .sort((a, b) => a.expiresAt - b.expiresAt)
          .map(({ what, askedAt, expiresAt }) => ({
            what,
            asked: time(askedAt),
            expires: time(expiresAt),
            expiresMs: expiresAt,
          }));
        return { ok: true as const, value: { list, none } };
      },
      { ok: false as const, say: 'I could not read the open questions.' },
    );

    // Also those still being sent, whose rows would otherwise say "no longer open".
    const open = new Set(asked?.map(({ actionId }) => actionId));
    const off = gate.offTabs();
    return {
      now: now.getTime(),
      timeZone,
      date: attempt(() => dateInWords(now, timeZone), ''),
      utcNote: !settings.ok,
      state: { on: !stopped, warnings },
      questions,
      day: attempt(() => day(opened, localDate(now, timeZone), timeZone), {
        kind: 'none' as const,
        say: UNREAD,
      }),
      actions: actions(gate.pageWords(), now, timeZone, open),
      tabs: gate.tabs(),
      ...(off.length > 0 ? { off } : {}),
    };
  }

  return Object.freeze({
    view(opened: boolean): View {
      gate.lookTabs(opened);
      const at = clock.monotonicMs();
      // Not one from before a "stop", also if "start" has followed.
      const fresh = answer && at - answer.at < ANSWER_MS && answer.stopped === gate.stopped;
      const held = fresh && reading?.live() !== false;
      // A page just opened does not wait for a held answer if the day can be read for it.
      if (held && !(opened && mayRead())) return answer!.view;
      const view = build(opened);
      answer = { view, at, stopped: gate.stopped };
      return view;
    },
  });
}
