// Loading and checking settings.yaml (plan section 3.8). Like the policy, anything doubtful makes
// the whole file invalid, and nothing is cached. Invalid settings refuse everything.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseDocument, visit } from 'yaml';
import { z } from 'zod';

// Control, format (direction-changing) and line or paragraph separator characters.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const ATOM = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+";
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const ADDRESS = new RegExp(`^(?=[^@]{1,64}@)${ATOM}(?:\\.${ATOM})*@${LABEL}(?:\\.${LABEL})+$`);

const chatIdentity = z.string().regex(/^\d{1,20}$/);
const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const text = z
  .string()
  .max(254)
  .refine((value) => value.trim() !== '' && !HIDDEN.test(value));
/** With an `@`, a plain ASCII address; otherwise a name to look up in the owner's list. */
export const guest = z
  .string()
  .max(254)
  .refine((value) =>
    value.includes('@') ? ADDRESS.test(value) : value.trim() !== '' && !HIDDEN.test(value),
  );

const address = guest.refine((value) => value.includes('@'));

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const settings = z.strictObject({
  timezone: z.string().refine(isTimeZone),
  // In a private chat with a bot both are the user's own number (assumed for Telegram).
  user: z
    .strictObject({ senderId: chatIdentity, chatId: chatIdentity })
    .refine(({ senderId, chatId }) => senderId === chatId),
  calendar: z.strictObject({ provider: z.enum(['none', 'google']), id: text }),
  workHours: z
    .strictObject({
      days: z
        .array(z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']))
        .min(1)
        .refine((days) => new Set(days).size === days.length),
      start: clockTime,
      end: clockTime,
    })
    .refine(({ start, end }) => start < end),
  guests: z.array(z.strictObject({ name: text, email: address })),
  // Never in quiet hours: 07:00 to 20:59.
  summaryTime: z
    .string()
    .regex(/^(0[7-9]|1\d|20):[0-5]\d$/)
    .optional(),
  // Reminders of events are on only with this.
  eventReminderMinutes: z.number().int().min(5).max(120).optional(),
  // Own reminders are on only with `true`.
  reminders: z.boolean().optional(),
  // Reading email is on only with this: the one mailbox it may open.
  mail: z.strictObject({ address }).optional(),
  // The web page is on only with this.
  webPage: z.strictObject({ port: z.number().int().min(1024).max(65535) }).optional(),
});

export type Settings = z.infer<typeof settings>;

/** Reasons are fixed words: they are logged, so they never quote the file. */
export type SettingsError =
  'unreadable' | 'yaml_error' | 'bad_structure' | 'bad_summary_time' | 'bad_reminder_minutes';
export type SettingsResult =
  { ok: true; settings: Settings } | { ok: false; reason: SettingsError };

export function parseSettings(source: string): SettingsResult {
  try {
    const document = parseDocument(source, { uniqueKeys: true, resolveKnownTags: false });
    if (document.errors.length > 0 || document.warnings.length > 0) {
      return { ok: false, reason: 'yaml_error' };
    }
    let aliases = false;
    visit(document, {
      Alias: () => {
        aliases = true;
      },
    });
    if (aliases) return { ok: false, reason: 'yaml_error' };
    const parsed = settings.safeParse(document.toJS());
    if (parsed.success) return { ok: true, settings: parsed.data };
    // A reason of its own where one entry is all that is wrong.
    const only = (key: string) => parsed.error.issues.every(({ path }) => path[0] === key);
    if (only('summaryTime')) return { ok: false, reason: 'bad_summary_time' };
    if (only('eventReminderMinutes')) return { ok: false, reason: 'bad_reminder_minutes' };
    return { ok: false, reason: 'bad_structure' };
  } catch {
    return { ok: false, reason: 'yaml_error' };
  }
}

// By path. Kept here so that no load of the settings, by any caller, can leave it out of date.
const users = new Map<string, Readonly<Settings['user']>>();

/**
 * The user in `loaded`, which was read from `path`. While the file is broken, the user of the last
 * valid settings that this process read there, so that "stop" is still taken and answered.
 */
export function userOf(
  loaded: SettingsResult,
  path: string,
): Readonly<Settings['user']> | undefined {
  return loaded.ok ? loaded.settings.user : users.get(resolve(path));
}

export function loadSettings(path: string): SettingsResult {
  let source: string;
  try {
    source = readFileSync(path, 'utf8');
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  const result = parseSettings(source);
  if (result.ok) users.set(resolve(path), Object.freeze({ ...result.settings.user }));
  return result;
}
