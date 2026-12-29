// A scripted stand-in for the AI model (R11.5). It is not a model and understands nothing: it knows
// a few fixed sentences. Whether a real model understands them is not verified here (U2).
//
// It has what an assistant would have and no more: the assistant chat, and an MCP client of the
// gate. Times and addresses come from the gate's answers, never from this file or from a test.

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { EventView } from '../src/gate/blocks/calendar/read.ts';
import type { ChatPort, GateResponse } from '../src/types.ts';

const MINUTE_MS = 60_000;
const OFFERED = 3;
const ORDINALS = ['first', 'second', 'third'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

type Guest = { name: string; email: string };
type Wanted = { minutes: number; guest: Guest; starts: string[] };
type Meeting = { guest: Guest; start: string; end: string };
type Problem = Extract<GateResponse, { message: string }>;

export type ToolCall = { name: string; args: Record<string, unknown>; response: GateResponse };

/** A time of the gate plus some minutes, with the same offset, whatever the computer's zone is. */
function later(time: string, minutes: number): string {
  const wall = Date.parse(`${time.slice(0, 19)}Z`) + minutes * MINUTE_MS;
  return `${new Date(wall).toISOString().slice(0, 19)}${time.slice(19)}`;
}

/** "Tuesday 2026-03-10 at 10:00", as the gate wrote the time, in the user's zone. */
function say(time: string): string {
  const date = time.slice(0, 10);
  const weekday = WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
  return `${weekday} ${date} at ${time.slice(11, 16)}`;
}

export class ScriptedModel {
  /** Every call made to the gate, with its real answer. */
  readonly calls: ToolCall[] = [];
  #client: Client;
  #wanted?: Wanted;
  #meeting?: Meeting;

  constructor(chat: ChatPort, client: Client) {
    this.#client = client;
    chat.onMessage(async ({ text }) => chat.send(await this.#reply(text)));
  }

  async #call(name: string, args: Record<string, unknown>): Promise<GateResponse> {
    const result = await this.#client.callTool({ name, arguments: args });
    const [first] = result.content as { text: string }[];
    const response = JSON.parse(first!.text) as GateResponse;
    this.calls.push({ name, args, response });
    return response;
  }

  async #reply(text: string): Promise<string> {
    const find = /^find (\d+) minutes with (\w+) next week$/i.exec(text);
    if (find) return this.#find(Number(find[1]), find[2]!);
    const pick = /^the (first|second|third) one$/i.exec(text);
    if (pick) return this.#book(ORDINALS.indexOf(pick[1]!.toLowerCase()));
    if (/^is it booked\?$/i.test(text)) return this.#check();
    return 'This script does not know that sentence.';
  }

  async #find(minutes: number, name: string): Promise<string> {
    const list = await this.#call('list_guests', {});
    if (list.status !== 'ok') return this.#problem(list);
    const guest = (list.result['guests'] as Guest[]).find(
      (entry) => entry.name.split(' ')[0]!.toLowerCase() === name.toLowerCase(),
    );
    if (!guest) return `${name} is not in your guest list.`;

    const free = await this.#call('find_free_time', {
      durationMinutes: minutes,
      range: { type: 'next_week' },
    });
    if (free.status !== 'ok') return this.#problem(free);
    const slots = free.result['slots'] as { start: string; end: string }[];
    const starts = slots.slice(0, OFFERED).map((slot) => slot.start);
    this.#wanted = { minutes, guest, starts };
    if (starts.length === 0) return 'I found no free time next week.';
    const offers = starts.map((start, index) => `${index + 1}) ${say(start)}`).join(', ');
    return `You are free: ${offers}. ${free.note} Which one?`;
  }

  async #book(index: number): Promise<string> {
    const start = this.#wanted?.starts[index];
    if (!this.#wanted || start === undefined) return 'I have not offered that time.';
    const { guest, minutes } = this.#wanted;
    const meeting = { guest, start, end: later(start, minutes) };
    const response = await this.#call('create_event', {
      title: `Meeting with ${guest.name.split(' ')[0]}`,
      start: meeting.start,
      end: meeting.end,
      guests: [guest.email],
    });
    if (response.status === 'pending_approval') {
      this.#meeting = meeting;
      return 'Nothing has been sent or booked yet. The question is in your approval chat.';
    }
    if (response.status !== 'ok') return this.#problem(response);
    this.#meeting = meeting;
    return `Booked: ${say(start)}.`;
  }

  /** Says "booked" only if the calendar shows it (R13.5). */
  async #check(): Promise<string> {
    if (!this.#meeting) return 'I have not asked for any meeting.';
    const { guest, start, end } = this.#meeting;
    const day = start.slice(0, 10);
    const offset = start.slice(19);
    const response = await this.#call('list_events', {
      from: `${day}T00:00:00${offset}`,
      to: `${day}T23:59:59${offset}`,
    });
    if (response.status !== 'ok') return this.#problem(response);
    const found = (response.result['events'] as EventView[]).some(
      (event) =>
        Date.parse(event.start) === Date.parse(start) &&
        Date.parse(event.end) === Date.parse(end) &&
        event.guestAddresses.includes(guest.email),
    );
    const answer = found
      ? `Yes, it is on your calendar: ${say(start)} with ${guest.name}.`
      : `No, there is no meeting with ${guest.name} on your calendar on ${say(start)}.`;
    return response.note ? `${answer} ${response.note}` : answer;
  }

  #problem(response: GateResponse): string {
    return `That did not work. ${(response as Problem).message}`;
  }
}
