// The one place that makes a calendar connection (R1.6). It gives it to the `Gate` and to nothing
// else. The Google credentials are read from the environment here, go into the connection and are
// kept or given to nothing else.
//
// A given `connector` always takes the place of Google, also when it returns nothing: so a test or
// a fake run that gives one cannot reach Google.

import { GoogleCalendar } from '../calendar/google.ts';
import type { CalendarConnection } from '../calendar/types.ts';
import type { Look } from '../tool-limit/types.ts';
import type { Clock } from '../types.ts';
import type { CalendarGuard } from './calendar-guard.ts';
import { BLOCKS } from './blocks/index.ts';
import { Gate, type ConfigPaths } from './gate.ts';
import type { ActionLog } from './log.ts';
import { loadSettings, type Settings } from './settings.ts';

/** How tests put a fake calendar behind the gate. */
export type Connector = (
  calendar: Settings['calendar'],
  beforeRequest: CalendarGuard['beforeRequest'],
) => CalendarConnection | undefined;

/** Empty if it is not set. */
const fromEnvironment = (name: string) => process.env[name]?.trim() ?? '';

/**
 * Throws, naming what is missing and never a value, unless Google can be used. Without the gate's
 * chat no question could be answered and no "stop" would arrive.
 */
function checkGoogle(chat: boolean, settingsPath: string): void {
  const missing = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN'].filter(
    (name) => fromEnvironment(name) === '',
  );
  if (missing.length > 0) {
    throw new Error(
      `Inky did not start: the settings name the Google calendar, but the environment has no value for ${missing.join(', ')}.`,
    );
  }
  if (!chat) {
    throw new Error(
      `Inky did not start: the Google calendar needs the gate's own chat, and none is connected. Without it no question could be answered and "stop" could not be sent. To start without a calendar, set calendar.provider to none in ${settingsPath}.`,
    );
  }
}

/** A fake server on this computer: a port is all that can be chosen, never a host. */
function testAddresses(port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('not a port');
  const origin = `http://127.0.0.1:${port}`;
  return { baseUrl: `${origin}/calendar/v3/`, tokenUrl: `${origin}/token` };
}

/**
 * The gate, with the calendar the settings name, if there is one for them. The settings are read
 * once for this: a connection keeps its calendar until Inky restarts.
 */
export function connectGate(parts: {
  clock: Clock;
  log: Pick<ActionLog, 'write'>;
  guard: CalendarGuard;
  config: ConfigPaths;
  undoPath: string;
  toolLimit: Look;
  connector?: Connector;
  /** Whether the gate has its own chat. */
  chat: boolean;
  /** Tests only. */
  googleTestPort?: number;
}): Gate {
  const { clock, log, guard, config, undoPath, toolLimit, connector, chat, googleTestPort } = parts;
  const loaded = loadSettings(config.settingsPath);
  const wanted =
    loaded.ok && loaded.settings.calendar.provider !== 'none'
      ? loaded.settings.calendar
      : undefined;
  if (wanted && !connector) checkGoogle(chat, config.settingsPath);
  return new Gate({
    clock,
    log,
    guard,
    config,
    undoPath,
    toolLimit,
    on: BLOCKS.map(({ name }) => name),
    calendar: !wanted
      ? undefined
      : connector
        ? connector(wanted, guard.beforeRequest)
        : new GoogleCalendar({
            calendarId: wanted.id,
            beforeRequest: guard.beforeRequest,
            clock,
            credentials: {
              clientId: fromEnvironment('GOOGLE_CLIENT_ID'),
              clientSecret: fromEnvironment('GOOGLE_CLIENT_SECRET'),
              refreshToken: fromEnvironment('GOOGLE_REFRESH_TOKEN'),
            },
            ...(googleTestPort === undefined ? {} : testAddresses(googleTestPort)),
          }),
  });
}
