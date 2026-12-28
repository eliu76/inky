// The route between the gate and the user's own chat (plan sections 2.4 and 3.6).
//
// The handler of incoming messages returns at once. Nothing it starts is awaited by it, so a
// "stop" is read while a calendar request or a reply is still in flight.

import { randomUUID } from 'node:crypto';
import type { ChatMessage, ChatPort, Clock } from '../types.ts';
import type { AnswerResult, AskRequest, AskUserResult, Gate, StopOutcome } from './gate.ts';
import { Undeliverable } from './gate.ts';
import type { ActionLog, LogDecision } from './log.ts';
import {
  MAX_MESSAGE_LENGTH,
  summarise,
  tooLongNotice,
  writeQuestion,
  type QuestionContext,
} from './message.ts';
import { lastValidUser, loadSettings, type Settings } from './settings.ts';

/** How long a send may take before the question counts as not delivered (R3.12). */
export const DELIVERY_TIMEOUT_MS = 30_000;

/** How often ignored messages from strangers get a new log entry at most. */
export const STRANGER_SUMMARY_MS = 60_000;

/** How often the user is told that a kind of question was too long, at most. */
export const TOO_LONG_NOTICE_MS = 15 * 60_000;

const ANSWER = /^(yes|no) (\d{6})$/i;
/** One character that may stand before or after a word. */
const EDGE = /[\s\p{P}]/u;
/** For "stop" only: symbols too, with the selector that makes one an emoji. */
const STOP_EDGE = /[\s\p{P}\p{S}\uFE0F]/u;
/**
 * How far the chat's clock and the gate's are taken to differ at most. Generous, because doubt
 * costs the user only a second "start".
 */
export const CLOCK_DOUBT_MS = 5 * 60_000;

// Why a "start" was not taken.
const OLD_START =
  "it looks older than Inky's last restart. If you have just sent it, the clock of the computer Inky runs on may be wrong.";
const BAD_SETTINGS = 'the settings file is invalid. Fix it, then send "start" again.';

const CLOSING = 'Inky is shutting down, so that message was not taken.';
const FORWARDED =
  'That message was not taken, because it is forwarded or quoted. Type the words yourself in a new message.';
/** So that many such messages, or an answer that came back, cannot set off a stream of answers. */
export const FORWARDED_NOTICE_MS = 10_000;

/** How often the console is told of the same fault of the chat connection, at most. */
export const CHAT_FAULT_MS = 60_000;
/** For the console, by what the chat connection reports. */
export const CHAT_FAULTS = {
  unreachable: "Telegram cannot be reached. Check this computer's internet connection.",
  not_authorised: 'Telegram refused the bot. Check TELEGRAM_BOT_TOKEN, then restart Inky.',
  another_poller:
    'Another program is reading the messages of this bot. End it: each Inky needs a bot of its own.',
  too_many_requests: 'Telegram asks Inky to slow down. Wait a few minutes.',
  server_error: 'Telegram has a fault of its own. Wait: Inky keeps trying.',
  bad_reply: 'A reply of Telegram could not be read. If this goes on, restart Inky.',
  bad_update:
    'Something from Telegram could not be read. If Inky did not answer you, send it again.',
  messages_missed: 'Messages were lost. A "stop" may have been missed: send it again.',
  handler_failed: 'A message was not handled. Send it again.',
  offset_unreadable:
    'state/telegram.json cannot be read, so old messages may come again. If this is said at every start, delete that file.',
  offset_not_saved:
    'state/telegram.json cannot be written, so old messages may come again. Check the disk.',
};

const FAULT_WORDS = new Map(Object.entries(CHAT_FAULTS));

/** Tells faults in the words above, the same one seldom, but lost messages every time. */
export function faultReporter(clock: Clock, say: (line: string) => void) {
  const toldAt = new Map<keyof typeof CHAT_FAULTS, number>();
  return (fault: keyof typeof CHAT_FAULTS): void => {
    const now = clock.monotonicMs();
    const last = toldAt.get(fault);
    const soon = last !== undefined && now - last < CHAT_FAULT_MS;
    if (soon && fault !== 'messages_missed') return;
    toldAt.set(fault, now);
    say(FAULT_WORDS.get(fault)!);
  };
}

/** The user by the settings as they are now, else by the last that were valid. */
export function knownUser(settingsPath: string): Readonly<Settings['user']> | undefined {
  const loaded = loadSettings(settingsPath);
  return loaded.ok ? loaded.settings.user : lastValidUser(settingsPath);
}

export class ChatRoute {
  #gate: Gate;
  #port: ChatPort;
  #log: Pick<ActionLog, 'write'>;
  #settingsPath: string;
  #startedAt: number;
  #clock: Clock;
  /** A "start" sent before this is older than a "stop" in the gate chat. */
  #beforeStop = Number.NEGATIVE_INFINITY;
  /** A "start" sent at or after this is newer than every "stop". */
  #afterStop = Number.NEGATIVE_INFINITY;
  /** When the last "start" was sent whose order against the last "stop" was in doubt. */
  #doubtedStart?: number;
  /**
   * Set when the gate comes up stopped, until a "start" gets through. The order of older messages
   * is then unknown, so no date is enough by itself: only one later than a "start" already
   * answered counts (R5.7).
   */
  #restarted: boolean;
  #strangersLoggedAt?: number;
  #strangersUnlogged = 0;
  #forwardedToldAt?: number;
  /** By action: when the user was last told that its question was too long. */
  #tooLongAt = new Map<string, number>();
  /** By code: what each question is about, in gate words only. */
  #summaries = new Map<string, string>();
  #running = new Set<Promise<unknown>>();
  /** Set for the end of the gate process. */
  #closing = false;

  constructor(parts: {
    gate: Gate;
    port: ChatPort;
    clock: Clock;
    log: Pick<ActionLog, 'write'>;
    settingsPath: string;
  }) {
    this.#gate = parts.gate;
    this.#port = parts.port;
    this.#log = parts.log;
    this.#settingsPath = parts.settingsPath;
    parts.gate.connectChat({
      ask: (request, context) => this.ask(request, context),
      tell: (text) => this.#start(this.say(text)),
    });
    parts.gate.onLateResult((what, response) => {
      // A failure may mean that it was never sent, so it gets no claim of its own.
      const text =
        response.status === 'ok'
          ? `Sent before "stop": ${what}. Done.`
          : `${what}: ${'message' in response ? response.message : 'No result.'}`;
      this.#start(this.say(text));
    });
    this.#clock = parts.clock;
    // So that the user is remembered even if the file breaks before the first message.
    loadSettings(parts.settingsPath);
    this.#startedAt = parts.clock.now().getTime();
    this.#restarted = parts.gate.stopped;
    parts.port.onMessage(async (message) => this.#receive(message));
  }

  /**
   * Asks the user about one exact action. `ok` only once the question is delivered and still
   * open (R3.12).
   */
  async ask(request: AskRequest, context: QuestionContext): Promise<AskUserResult> {
    // No answer would be taken any more, so nothing is asked.
    if (this.#closing) {
      this.#note(request.proposal.action, 'refuse', 'shutting_down', request.actionId);
      return { ok: false, reason: 'shutting_down' };
    }
    const loaded = loadSettings(this.#settingsPath);
    if (!loaded.ok) {
      this.#note(request.proposal.action, 'refuse', 'settings_invalid', request.actionId);
      return { ok: false, reason: 'chat_unavailable' };
    }
    const { timezone } = loaded.settings;
    let sent = false;
    let tooLong = false;
    const result = await this.#gate.askUser(request, async (approval) => {
      let question: string;
      try {
        question = writeQuestion(approval, context, timezone);
        this.#summaries.set(approval.code, summarise(approval.proposal, context, timezone));
      } catch {
        throw new Undeliverable('message_not_written');
      }
      if (question.length > MAX_MESSAGE_LENGTH) {
        tooLong = true;
        throw new Undeliverable('message_too_long');
      }
      await this.#deliver(question);
      sent = true;
    });
    // The question may have arrived after the reply to "stop", and would look open.
    if (sent && !result.ok && this.#gate.stopped) {
      await this.say('Inky is stopped, so the question just sent can no longer be answered.');
    }
    if (!tooLong) return result;
    this.#tellTooLong(request.proposal.action);
    return { ok: false, reason: 'message_too_long' };
  }

  /** The assistant can cause this again and again, so it is not said each time. */
  #tellTooLong(action: AskRequest['proposal']['action']): void {
    const now = this.#clock.monotonicMs();
    const last = this.#tooLongAt.get(action);
    if (last !== undefined && now - last < TOO_LONG_NOTICE_MS) return;
    this.#tooLongAt.set(action, now);
    this.#start(
      this.say(tooLongNotice(action)).then((delivered) => {
        // Not told, so the next one is.
        if (!delivered) this.#tooLongAt.delete(action);
      }),
    );
  }

  /**
   * The only thing the relay from the assistant chat may call (T15). It can only stop, and needs
   * no settings. False if a restart might not come up stopped.
   */
  stopFromRelay(): boolean {
    this.#noteStop();
    return this.#turnOff('relay');
  }

  /**
   * From now on only "stop" is taken from the chat: it starts nothing, and it must hold after a
   * restart. What is already under way is still told.
   */
  close(): void {
    this.#closing = true;
  }

  /** Saves a "stop" that is still unsaved, and counts strangers. Call it now and then. */
  tick(): void {
    if (this.#gate.retryStopSave()) {
      this.#start(this.say('The "stop" is now saved. Inky will stay stopped if it restarts.'));
    }
    this.#countStrangers();
  }

  /** Writes the count of ignored strangers once it is due. */
  #countStrangers(): void {
    const now = this.#clock.monotonicMs();
    if (this.#strangersUnlogged === 0 || now - this.#strangersLoggedAt! < STRANGER_SUMMARY_MS) {
      return;
    }
    this.#note('chat_ignored', 'refuse', 'strangers', randomUUID(), `${this.#strangersUnlogged}`);
    this.#strangersUnlogged = 0;
    this.#strangersLoggedAt = now;
  }

  /** Sends the user a message of the gate's own. False if it was not confirmed. */
  async say(text: string): Promise<boolean> {
    try {
      await this.#deliver(text);
      return true;
    } catch {
      return false;
    }
  }

  /** Resolves when everything that incoming messages started has finished. */
  async idle(): Promise<void> {
    while (this.#running.size > 0) await Promise.all(this.#running);
  }

  async #deliver(text: string): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('the send timed out')), DELIVERY_TIMEOUT_MS);
    });
    try {
      await Promise.race([this.#port.send(text), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  #start(work: Promise<unknown>): void {
    const running: Promise<void> = work
      .then(
        () => {},
        () => {
          this.#note('chat_message', 'refuse', 'internal_error');
        },
      )
      .finally(() => this.#running.delete(running));
    this.#running.add(running);
  }

  #receive(message: ChatMessage): void {
    const loaded = loadSettings(this.#settingsPath);
    // With no valid settings ever read, nobody is known to be the user.
    const user = knownUser(this.#settingsPath);
    const ignored = user ? reasonToIgnore(message, user) : 'settings_invalid';
    if (ignored) {
      const stranger = !user || ignored === 'other_sender' || ignored === 'other_chat';
      if (stranger) return this.#ignoreStranger(ignored);
      // Not typed by the user in this chat (R4.4), so it does nothing. Why is said for a
      // forwarded one only, which the user may have meant to count.
      this.#note('chat_ignored', 'refuse', ignored);
      if (ignored === 'forwarded') this.#tellForwarded();
      return;
    }

    if (trimmed(message.text, STOP_EDGE).toLowerCase() === 'stop') {
      this.#noteStop(message.sentAt);
      this.#turnOff('user');
      return;
    }
    if (this.#closing) {
      this.#note('chat_ignored', 'refuse', 'shutting_down');
      return this.#start(this.say(CLOSING));
    }
    // Without valid settings "stop" is all that is taken.
    if (!loaded.ok) {
      this.#note('chat_ignored', 'refuse', 'settings_invalid');
      if (isStart(message.text)) this.#refuseStart(BAD_SETTINGS);
      return;
    }
    // Answers and "start" from before this process began are stale. NaN is stale too.
    const current = message.sentAt >= this.#startedAt;
    if (isStart(message.text)) {
      // After such a restart the first is answered whatever its date. It starts nothing.
      const first = this.#restarted && this.#doubtedStart === undefined;
      if (!current && !first) {
        this.#note('chat_ignored', 'refuse', 'old');
        return this.#refuseStart(OLD_START);
      }
      return this.#startIfNewer(message.sentAt);
    }
    if (!current) return this.#note('chat_ignored', 'refuse', 'old');

    const answer = ANSWER.exec(message.text.trim());
    if (answer) {
      const verdict = answer[1].toLowerCase() as 'yes' | 'no';
      this.#start(this.#answer(answer[2], verdict));
      return;
    }
    this.#note('chat_message', 'refuse', 'not_an_answer');
    this.#start(this.say(this.#openQuestions()));
  }

  /**
   * Remembers when a "stop" was sent. Only the chat's own times can be compared exactly, in
   * whole seconds, because a chat may give no finer time. Without one (the relay), or with one
   * that the gate's clock cannot believe, a "start" may be in doubt, but is never refused for good.
   */
  #noteStop(sentAt?: number): void {
    const latest = this.#clock.now().getTime() + CLOCK_DOUBT_MS;
    let after = latest + 1;
    if (sentAt !== undefined) {
      const second = Math.floor(sentAt / 1000) * 1000;
      if (second <= latest) this.#beforeStop = Math.max(this.#beforeStop, second);
      after = Number.isNaN(second) ? Number.POSITIVE_INFINITY : second;
    }
    this.#afterStop = Math.max(this.#afterStop, after);
    this.#doubtedStart = undefined;
  }

  #tellForwarded(): void {
    const now = this.#clock.monotonicMs();
    const last = this.#forwardedToldAt;
    if (last !== undefined && now - last < FORWARDED_NOTICE_MS) return;
    this.#forwardedToldAt = now;
    this.#start(this.say(FORWARDED));
  }

  /** A "start" the user typed is answered also when it is not accepted. */
  #refuseStart(why: string): void {
    const still = this.#gate.stopped ? ' Inky is still stopped.' : '';
    this.#start(this.say(`That "start" was not taken: ${why}${still}`));
  }

  /** Starts only if the "start" is known to have been sent after the last "stop" (R5.7). */
  #startIfNewer(sentAt: number): void {
    if (sentAt < this.#beforeStop) {
      this.#note('chat_ignored', 'refuse', 'before_stop');
      this.#start(this.say('That "start" was sent before the last "stop". Send it again.'));
      return;
    }
    // One sent later than a doubtful one answers the request to send it again.
    const again = this.#doubtedStart !== undefined && sentAt > this.#doubtedStart;
    const newer = !this.#restarted && sentAt >= this.#afterStop;
    if (newer || again) return this.#start(this.#turnOn());
    // The latest of them counts, so that none sent before it can pass by coming again. A date
    // the gate's clock cannot believe is not held against what follows.
    const latest = this.#clock.now().getTime() + CLOCK_DOUBT_MS;
    const known = Math.max(sentAt, this.#doubtedStart ?? sentAt);
    // Nothing is later than NaN, so it is not kept: it would lock the user out.
    if (!Number.isNaN(sentAt)) this.#doubtedStart = known > latest ? sentAt : known;
    this.#note('chat_ignored', 'refuse', this.#restarted ? 'after_restart' : 'maybe_before_stop');
    const why = this.#restarted
      ? 'Inky was restarted while stopped, so it cannot tell whether that "start" is an old message.'
      : 'that "start" may have been sent before the last "stop".';
    this.#start(this.say(`Not started: ${why} Send "start" again.`));
  }

  /** The first gets an entry, later ones are counted, so that they cannot flood the log. */
  #ignoreStranger(rule: string): void {
    if (this.#strangersLoggedAt === undefined) {
      this.#strangersLoggedAt = this.#clock.monotonicMs();
      return this.#note('chat_ignored', 'refuse', rule);
    }
    this.#strangersUnlogged++;
    this.#countStrangers();
  }

  /** Stops at once, then tells the user. False if the "stop" could not be saved. */
  #turnOff(source: 'user' | 'relay'): boolean {
    try {
      const outcome = this.#gate.stop(source);
      this.#start(this.#tellStopped(outcome));
      return outcome.saved;
    } catch {
      this.#note('chat_message', 'refuse', 'internal_error');
      return false;
    }
  }

  async #tellStopped({ saved, logged, sent, direct }: StopOutcome): Promise<void> {
    const names = [
      ...sent.map(({ code }) => this.#summaries.get(code) ?? 'an approved action'),
      ...direct,
    ];
    const lines = [
      'Stopped. Inky will not read or change anything until you send "start" here. Open approvals are cancelled.',
    ];
    if (!saved) {
      lines.push(
        'Warning: this could not be saved. Inky is stopped now, but if it restarts it might come back on. Fix its disk, then send "stop" again.',
      );
    }
    if (names.length === 0) lines.push('No change to your calendar was being sent.');
    else {
      lines.push('Already being sent, and may not be recalled. Check your calendar:', ...names);
    }
    if (!logged) lines.push('The "stop" could not be written to the log.');
    await this.say(lines.join('\n'));
  }

  async #turnOn(): Promise<void> {
    const result = this.#gate.start();
    if (result.outcome === 'started' || result.outcome === 'already_on') this.#restarted = false;
    let text: string;
    switch (result.outcome) {
      case 'started':
        text = 'Started. Inky can act again. Earlier approvals stay cancelled.';
        break;
      case 'already_on':
        text = 'Inky was not stopped. Nothing changed.';
        break;
      case 'log_unavailable':
        text = this.#gate.stopped
          ? 'Still stopped: "start" could not be written to the log. Fix the log, then send "start" again.'
          : 'Inky was not stopped. The log cannot be written, so actions are refused.';
        break;
      case 'restart_needed':
        text =
          'Still stopped: the folder that holds the stop state is missing or was replaced. Restart Inky, then send "start".' +
          (result.staysStopped ? '' : ' Warning: if Inky restarts, it might come back on.');
        break;
      case 'unreadable':
        text =
          'Still stopped: the stop state could not be read just now. Send "start" again in a moment. If this goes on, restart Inky.' +
          (result.staysStopped ? '' : ' Warning: if Inky restarts, it might come back on.');
        break;
      case 'not_saved':
        text =
          'Still stopped: "start" could not be saved. Fix its disk, then send "start" again.' +
          (result.staysStopped ? '' : ' Warning: if Inky restarts, it might come back on.');
        break;
    }
    await this.say(text);
  }

  async #answer(code: string, verdict: 'yes' | 'no'): Promise<void> {
    const summary = this.#summaries.get(code);
    // `answer` claims the approval before it first awaits.
    const result = await this.#gate.answer(code, verdict);
    await this.say(this.#reply(result, summary));
  }

  #reply(result: AnswerResult, summary = 'your request'): string {
    switch (result.outcome) {
      case 'not_open':
        return this.#openQuestions();
      case 'not_delivered':
        return 'That question is still being sent, so your answer did not count. Send it again.';
      case 'declined':
        return `Declined: ${summary}. Nothing was changed.`;
      case 'expired':
        return `That question has expired: ${summary}. Nothing was changed.`;
      case 'not_run':
        return result.reason === 'log_unavailable'
          ? `Not done: ${summary}. The log could not be written. Nothing was changed, and the approval is used up.`
          : `Not done: ${summary}. The approval ended before the action could start. Nothing was changed.`;
      default: {
        const { response } = result;
        const lines =
          response.status === 'ok'
            ? [`Done: ${summary}.`, ...(response.note ? [response.note] : [])]
            : [`${summary}: ${response.message}`];
        if (!result.logged) lines.push('The result could not be written to the log.');
        return lines.join('\n');
      }
    }
  }

  #openQuestions(): string {
    const open = this.#gate
      .openQuestions()
      .map(({ code }) => `${code}: ${this.#summaries.get(code) ?? 'a question'}`);
    const lines = ['That did not answer a question, so nothing was changed.'];
    if (this.#gate.stopped) lines.push('Inky is stopped. Send "start" to turn it on.');
    if (open.length === 0) return [...lines, 'There is no open question.'].join('\n');
    const reply = (listed: number) =>
      [
        ...lines,
        'Open questions:',
        ...open.slice(0, listed),
        ...(listed < open.length ? [`Not listed: ${open.length - listed} more.`] : []),
        'To answer, send "yes" or "no", one space and one code.',
      ].join('\n');
    let listed = open.length;
    while (listed > 0 && reply(listed).length > MAX_MESSAGE_LENGTH) listed--;
    return reply(listed);
  }

  /** Never holds the text of a message (R6.1). */
  #note(
    action: string,
    decision: LogDecision,
    rule: string,
    actionId: string = randomUUID(),
    result?: string,
  ): void {
    try {
      this.#log.write({ action, decision, rule, actionId, result });
    } catch {
      // Nothing runs on this entry: it records something that was refused.
    }
  }
}

/** `text` without the characters of `edge` at its two ends. Takes time in step with its length. */
function trimmed(text: string, edge: RegExp): string {
  // Not one pattern for the end: on a long run inside a text it takes quadratically long.
  const characters = [...text];
  const inside = (one: string) => !edge.test(one);
  const from = characters.findIndex(inside);
  return from < 0 ? '' : characters.slice(from, characters.findLastIndex(inside) + 1).join('');
}

/** Telegram sends "/start" by itself when a bot is opened, so that is not one (R5.7). */
function isStart(text: unknown): boolean {
  if (typeof text !== 'string' || /^[\s\p{P}]*[/／]/u.test(text)) return false;
  return trimmed(text, EDGE).toLowerCase() === 'start';
}

function reasonToIgnore(message: ChatMessage, user: Readonly<Settings['user']>): string | null {
  if (message.senderId !== user.senderId) return 'other_sender';
  if (message.chatId !== user.chatId) return 'other_chat';
  if (message.isPrivate !== true) return 'not_private';
  if (message.forwarded !== false) return 'forwarded';
  if (message.edited !== false) return 'edited';
  if (typeof message.text !== 'string') return 'not_text';
  return null;
}
