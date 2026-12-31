// A gate over the fake calendar, chat and clock, for the tests of what it looks at before a write.

import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { FakeCalendar } from '../../fakes/calendar.ts';
import { FakeChat } from '../../fakes/chat.ts';
import { FakeClock } from '../../fakes/clock.ts';
import type { CalEvent } from '../../src/calendar/types.ts';
import type { AnyBlock } from '../../src/gate/blocks/index.ts';
import { CalendarGuard } from '../../src/gate/calendar-guard.ts';
import { ChatRoute } from '../../src/gate/chat.ts';
import { Gate } from '../../src/gate/gate.ts';
import { createCount } from '../../src/gate/limit.ts';
import { StopState } from '../../src/gate/stop.ts';
import type { GateResponse } from '../../src/types.ts';
import { gateFolder, logUnless, readLog } from './gate-folder.ts';

export const at = (time: string) => `2026-03-09T${time}:00-07:00`;
export const TIMES = { start: at('10:00'), end: at('10:30') };
export const LATER = { start: at('14:00'), end: at('14:30') };

export function calendarGate(options: { ownIds?: boolean; blocks?: readonly AnyBlock[] } = {}) {
  const made = gateFolder('again');
  const { folder, policyPath, settingsPath } = made;
  const clock = new FakeClock();
  createCount(join(folder, 'limit.json'), clock);
  const log = logUnless(() => false, folder, clock);
  const calendar = new FakeCalendar(options);
  let chat: FakeChat;
  let gate: Gate;
  let guard: CalendarGuard;
  let route: ChatRoute;

  /** A new gate on the same folder and calendar, as after a restart. */
  function boot(): void {
    guard = new CalendarGuard(new StopState(made.stopPath, clock));
    calendar.beforeRequest = guard.beforeRequest;
    chat = new FakeChat({ clock });
    gate = new Gate({
      clock,
      log,
      guard,
      calendar,
      blocks: options.blocks,
      config: { policyPath, settingsPath },
      undoPath: join(folder, 'undo.json'),
    });
    route = new ChatRoute({ gate, port: chat, clock, log, settingsPath });
  }
  boot();

  const handle = (name: string, args: object) =>
    gate.handle(name, args, { conversation: 'conversation-1' });
  const question = () => chat.sent.findLast((text) => text.startsWith('Inky asks'))!;
  const say = async (text: string) => {
    await chat.asUser(text);
    await route.idle();
  };
  const read = (file: string) => JSON.parse(readFileSync(join(folder, file), 'utf8'));

  return {
    folder,
    policyPath,
    clock,
    calendar,
    boot,
    handle,
    say,
    question,
    get chat() {
      return chat;
    },
    get gate() {
      return gate;
    },
    get guard() {
      return guard;
    },
    create: (more: object = {}) =>
      handle('create_event', { title: 'Planning', ...LATER, guests: [], ...more }),
    yes: () => say(`yes ${/"yes (\d{6})"/.exec(question())![1]}`),
    seed: (id: string, extra: Partial<CalEvent> = {}) =>
      calendar.seed({
        id,
        summary: 'Review',
        start: { dateTime: TIMES.start },
        end: { dateTime: TIMES.end },
        ...extra,
      }),
    stored: (id: string) => calendar.events().find((event) => event.id === id)!,
    writes: () => calendar.requests.filter((r) => !/^(get|list)/.test(r.method)),
    records: (): { eventId: string; state: string; asked?: object }[] => read('undo.json').records,
    counted: (): unknown[] => read('limit.json').changes,
    logged: () => readLog(folder).map((e) => `${e.action}:${e.decision}:${e.rule}`),
    /** The ID in the answer to a request. */
    eventIdOf: (response: GateResponse) =>
      (response as unknown as { result: { eventId: string } }).result.eventId,
    remove: () => rmSync(folder, { recursive: true, force: true }),
  };
}

export type CalendarGate = ReturnType<typeof calendarGate>;
