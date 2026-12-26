// The route between the gate and the user's own chat (plan sections 2.4 and 3.6).
//
// The handler of incoming messages returns at once. Nothing it starts is awaited by it, so a
// "stop" is read while a calendar request or a reply is still in flight.

import { randomUUID } from 'node:crypto';
import type { ChatMessage, ChatPort, Clock } from '../types.ts';
import type { AnswerResult, AskRequest, AskUserResult, Gate } from './gate.ts';
import { Undeliverable } from './gate.ts';
import type { ActionLog, LogDecision } from './log.ts';
import { MAX_MESSAGE_LENGTH, summarise, writeQuestion, type QuestionContext } from './message.ts';
import { loadSettings } from './settings.ts';

/** How long a send may take before the question counts as not delivered (R3.12). */
export const DELIVERY_TIMEOUT_MS = 30_000;

/**
 * "stop" and "start" (T6). Each must take effect before it first awaits, and tells the user the
 * outcome itself.
 */
export type Switches = { stop(): Promise<void>; start(): Promise<void> };

const ANSWER = /^(yes|no) (\d{6})$/i;
const EDGES = /^[\s\p{P}]+|[\s\p{P}]+$/gu;

export class ChatRoute {
  #gate: Gate;
  #port: ChatPort;
  #log: Pick<ActionLog, 'write'>;
  #settingsPath: string;
  #switches?: Switches;
  #startedAt: number;
  /** By code: what each question is about, in gate words only. */
  #summaries = new Map<string, string>();
  #running = new Set<Promise<unknown>>();

  constructor(parts: {
    gate: Gate;
    port: ChatPort;
    clock: Clock;
    log: Pick<ActionLog, 'write'>;
    settingsPath: string;
    switches?: Switches;
  }) {
    this.#gate = parts.gate;
    this.#port = parts.port;
    this.#log = parts.log;
    this.#settingsPath = parts.settingsPath;
    this.#switches = parts.switches;
    this.#startedAt = parts.clock.now().getTime();
    parts.port.onMessage(async (message) => this.#receive(message));
  }

  /**
   * Asks the user about one exact action. `ok` only once the question is delivered and still
   * open (R3.12).
   */
  async ask(request: AskRequest, context: QuestionContext): Promise<AskUserResult> {
    const loaded = loadSettings(this.#settingsPath);
    if (!loaded.ok) {
      this.#note(request.proposal.action, 'refuse', 'settings_invalid', request.actionId);
      return { ok: false, reason: 'chat_unavailable' };
    }
    const { timezone } = loaded.settings;
    return this.#gate.askUser(request, async (approval) => {
      let question: string;
      try {
        question = writeQuestion(approval, context, timezone);
        this.#summaries.set(approval.code, summarise(approval.proposal, context, timezone));
      } catch {
        throw new Undeliverable('message_not_written');
      }
      if (question.length > MAX_MESSAGE_LENGTH) throw new Undeliverable('message_too_long');
      await this.#deliver(question);
    });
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
    // Without valid settings nobody is known to be the user.
    const ignored = !loaded.ok ? 'settings_invalid' : reasonToIgnore(message, loaded.settings.user);
    if (ignored) {
      this.#note('chat_ignored', 'refuse', ignored);
      return;
    }

    const word = message.text.replace(EDGES, '').toLowerCase();
    if (word === 'stop') return this.#switch('stop');
    // Answers and "start" from before this process began are stale. NaN is stale too.
    const current = message.sentAt >= this.#startedAt;
    // Telegram sends "/start" by itself when a bot is opened (R5.7).
    const command = /^[\s\p{P}]*[/／]/u.test(message.text);
    if (word === 'start' && !command) {
      if (current) return this.#switch('start');
      return this.#note('chat_ignored', 'refuse', 'old');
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

  #switch(name: 'stop' | 'start'): void {
    if (this.#switches) return this.#start(this.#switches[name]());
    this.#note(name, 'refuse', 'not_available');
    this.#start(this.say(`"${name}" does not work yet. Nothing was switched on or off.`));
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
    if (open.length === 0) return [...lines, 'There is no open question.'].join('\n');
    return [
      ...lines,
      'Open questions:',
      ...open,
      'To answer, send "yes" or "no", one space and one code.',
    ].join('\n');
  }

  /** Never holds the text of a message (R6.1). */
  #note(
    action: string,
    decision: LogDecision,
    rule: string,
    actionId: string = randomUUID(),
  ): void {
    try {
      this.#log.write({ action, decision, rule, actionId });
    } catch {
      // Nothing runs on this entry: it records something that was refused.
    }
  }
}

function reasonToIgnore(
  message: ChatMessage,
  user: { senderId: string; chatId: string },
): string | null {
  if (message.senderId !== user.senderId) return 'other_sender';
  if (message.chatId !== user.chatId) return 'other_chat';
  if (message.isPrivate !== true) return 'not_private';
  if (message.forwarded !== false) return 'forwarded';
  if (message.edited !== false) return 'edited';
  return null;
}
