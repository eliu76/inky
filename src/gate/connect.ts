// The one place that makes a calendar connection (R1.6). It gives it to the `Gate` and to nothing
// else. No real connection exists yet: T14 adds Google here, as
// `?? (provider === 'google' ? new ... : undefined)` inside `new Gate`. It takes the calendar ID and
// `guard.beforeRequest`, and reads its own credentials, which no other part of Inky is given.

import type { CalendarConnection } from '../calendar/types.ts';
import type { Clock } from '../types.ts';
import type { CalendarGuard } from './calendar-guard.ts';
import { Gate, type ConfigPaths } from './gate.ts';
import type { ActionLog } from './log.ts';
import { loadSettings, type Settings } from './settings.ts';

/** How tests put a fake calendar behind the gate. */
export type Connector = (
  calendar: Settings['calendar'],
  beforeRequest: CalendarGuard['beforeRequest'],
) => CalendarConnection | undefined;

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
  connector?: Connector;
}): Gate {
  const { clock, log, guard, config, undoPath, connector } = parts;
  const loaded = loadSettings(config.settingsPath);
  const wanted =
    loaded.ok && loaded.settings.calendar.provider !== 'none'
      ? loaded.settings.calendar
      : undefined;
  return new Gate({
    clock,
    log,
    guard,
    config,
    undoPath,
    calendar: wanted ? connector?.(wanted, guard.beforeRequest) : undefined,
  });
}
