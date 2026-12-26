// Strict schemas for every operation the assistant is offered (plan section 3.4). Pure: whether
// a time is in the past, or an event exists, is checked where the clock and calendar are.

import { z } from 'zod';
import { isDate, parseRfc3339 } from '../time.ts';

const MAX_LIST_MS = 31 * 86_400_000;
/** Longer than any real RFC 3339 time, so that a huge fraction is never parsed. */
const MAX_TIME_LENGTH = 40;
/** Of a range of dates, both ends counted, so that a huge one cannot stall the gate. */
const MAX_DATES = 31;

// Control, format (direction-changing) and line or paragraph separator characters.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const ATOM = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+";
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const ADDRESS = new RegExp(`^(?=[^@]{1,64}@)${ATOM}(?:\\.${ATOM})*@${LABEL}(?:\\.${LABEL})+$`);

// Event and action identifiers. No dots or slashes, so one can never change a request's path.
const id = z.string().regex(/^[A-Za-z0-9_-]{1,1024}$/);
const time = z
  .string()
  .max(MAX_TIME_LENGTH)
  .refine((value) => parseRfc3339(value) !== null);
const date = z.string().refine(isDate);

/** With an `@`, a plain ASCII address; otherwise a name to look up in the owner's list. */
const guest = z
  .string()
  .max(254)
  .refine((value) =>
    value.includes('@') ? ADDRESS.test(value) : value.trim() !== '' && !HIDDEN.test(value),
  );

const millis = (value: string) => parseRfc3339(value)?.getTime() ?? Number.NaN;
const endsAfterStart = ({ start, end }: { start: string; end: string }) =>
  millis(end) > millis(start);

export const schemas = {
  get_policy: z.strictObject({}),
  list_guests: z.strictObject({}),
  list_events: z.strictObject({ from: time, to: time }).refine(({ from, to }) => {
    const length = millis(to) - millis(from);
    return length > 0 && length <= MAX_LIST_MS;
  }),
  find_free_time: z.strictObject({
    durationMinutes: z.int().min(5).max(480),
    range: z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('next_week') }),
      z.strictObject({ type: z.literal('dates'), from: date, to: date }).refine(({ from, to }) => {
        const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
        return days >= 1 && days <= MAX_DATES;
      }),
    ]),
  }),
  create_event: z
    .strictObject({
      title: z.string().min(1).max(200),
      start: time,
      end: time,
      guests: z.array(guest).max(20),
      description: z.string().max(1000).optional(),
      location: z.string().max(200).optional(),
    })
    .refine(endsAfterStart),
  move_event: z.strictObject({ eventId: id, start: time, end: time }).refine(endsAfterStart),
  cancel_event: z.strictObject({ eventId: id }),
  undo: z.strictObject({ actionId: id.optional() }),
};

// Above any valid arguments. What is beyond them is not given to the schemas, which would check
// every element and name every unknown key of an argument, however many there are.
const MAX_TEXT_LENGTH = 1024;
const MAX_ITEMS = 20;
const MAX_KEYS = 8;
/** Of objects and lists: the arguments themselves, and `range` or `guests` in them. */
const MAX_DEPTH = 2;

function isSmall(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return value.length <= MAX_TEXT_LENGTH;
  if (typeof value !== 'object' || value === null) return true;
  if (depth === MAX_DEPTH) return false;
  // Before any element of a list is read.
  if (Array.isArray(value) && value.length > MAX_ITEMS) return false;
  const inner = Object.values(value);
  if (!Array.isArray(value) && inner.length > MAX_KEYS) return false;
  return inner.every((item) => isSmall(item, depth + 1));
}

export type OperationName = keyof typeof schemas;
export type OperationRequest = {
  [N in OperationName]: { name: N; args: z.infer<(typeof schemas)[N]> };
}[OperationName];

export type ParseResult =
  | { ok: true; request: OperationRequest }
  | { ok: false; reason: 'unknown_action' | 'invalid_request' | 'internal_error' };

/** The name is checked before the arguments. Never throws: an error is a refusal (R1.7). */
export function parseRequest(name: string, args: unknown): ParseResult {
  try {
    if (typeof name !== 'string' || !Object.hasOwn(schemas, name)) {
      return { ok: false, reason: 'unknown_action' };
    }
    const operation = name as OperationName;
    if (!isSmall(args)) return { ok: false, reason: 'invalid_request' };
    const parsed = schemas[operation].safeParse(args);
    if (!parsed.success) return { ok: false, reason: 'invalid_request' };
    return { ok: true, request: { name: operation, args: parsed.data } as OperationRequest };
  } catch {
    return { ok: false, reason: 'internal_error' };
  }
}

const INVALID = 'The request is not valid.';

/** A reason in gate words for arguments that `parseRequest` found invalid (R7.7). Never throws. */
export function whyInvalid(name: string, args: unknown): string {
  try {
    if ((name !== 'create_event' && name !== 'move_event') || !isSmall(args)) return INVALID;
    const issue = schemas[name].safeParse(args).error?.issues[0];
    if (!issue) return INVALID;
    // With no path and no other kind of fault, it is the comparison of the two times.
    if (issue.path.length === 0) {
      return issue.code === 'custom' ? 'The end must be after the start.' : INVALID;
    }
    const [field] = issue.path;
    if (field === 'start' || field === 'end') {
      return `The ${field} is not a real date and time with an offset.`;
    }
    return field === 'guests' ? 'A guest is not a valid address or name.' : INVALID;
  } catch {
    return INVALID;
  }
}
