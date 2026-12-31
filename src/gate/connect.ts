// The one place that makes the connections to outside services (R1.6). It gives them to the `Gate`
// and to nothing else. The Google credentials of the calendar are read from the environment here,
// those for mail from their sealed file; each goes into its connection and nowhere else.
//
// A given `connector` always takes the place of Google, also when it returns nothing: so a test or
// a fake run that gives one cannot reach Google. It gets mail only from fakes on this computer.

import { dirname } from 'node:path';
import { GoogleCalendar } from '../calendar/google.ts';
import type { CalendarConnection } from '../calendar/types.ts';
import { AnthropicReader } from '../mail/anthropic.ts';
import { GmailBox } from '../mail/gmail.ts';
import { loadMail } from '../mail/secrets.ts';
import type { MailService } from '../mail/types.ts';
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
function loopback(port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('not a port');
  return `http://127.0.0.1:${port}`;
}

function testAddresses(port: number) {
  const origin = loopback(port);
  return { baseUrl: `${origin}/calendar/v3/`, tokenUrl: `${origin}/token` };
}

type MailTestPorts = { gmail: number; reader: number };

/**
 * The connections for reading email. Nothing if they cannot be made, which is said: only mail is
 * then without. The addresses are those of `src/mail/`, unless a test names fakes.
 */
function connectMail(
  address: string,
  stateFolder: string,
  { clock, guard, keyFolder, say, testPorts }: MailParts,
): MailService | undefined {
  try {
    const { secrets, records } = loadMail(stateFolder, keyFolder);
    const { apiKey, ...credentials } = secrets;
    const { beforeRequest } = guard;
    const gmail = testPorts && loopback(testPorts.gmail);
    const box = new GmailBox({
      address,
      credentials,
      clock,
      beforeRequest,
      ...(gmail ? { url: `${gmail}/mcp/v1`, tokenUrl: `${gmail}/token` } : {}),
    });
    const reader = new AnthropicReader({
      apiKey,
      beforeRequest,
      ...(testPorts ? { url: `${loopback(testPorts.reader)}/v1/messages` } : {}),
    });
    return { address, box, reader, ...records };
  } catch (error) {
    // Of these errors none holds a value.
    say(`Mail is not connected, so none is read: ${(error as Error).message}`);
    return undefined;
  }
}

type MailParts = {
  clock: Clock;
  guard: CalendarGuard;
  keyFolder: string;
  say(line: string): void;
  testPorts?: MailTestPorts;
};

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
  /** Where the key of the sealed mail files is, outside Inky's folder. Without it, no mail. */
  keyFolder?: string;
  /** Writes one line to the gate's window. */
  say?: (line: string) => void;
  /** Tests only. */
  mailTestPorts?: MailTestPorts;
}): Gate {
  const { clock, log, guard, config, undoPath, toolLimit, connector, chat, googleTestPort } = parts;
  const loaded = loadSettings(config.settingsPath);
  const wanted =
    loaded.ok && loaded.settings.calendar.provider !== 'none'
      ? loaded.settings.calendar
      : undefined;
  if (wanted && !connector) checkGoogle(chat, config.settingsPath);
  const address = loaded.ok ? loaded.settings.mail?.address : undefined;
  const { keyFolder, say = console.error, mailTestPorts: testPorts } = parts;
  const mail =
    address !== undefined && keyFolder !== undefined && (!connector || testPorts)
      ? connectMail(address, dirname(undoPath), { clock, guard, keyFolder, say, testPorts })
      : undefined;
  return new Gate({
    clock,
    log,
    guard,
    config,
    undoPath,
    toolLimit,
    on: BLOCKS.map(({ name }) => name),
    mail,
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
