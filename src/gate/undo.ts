// Undo (R8): the records of what Inky changed, and reversing one of them. A record is on disk before
// its change is sent, or the change is not sent, and the claim of an undo before the undo is sent. So
// a record whose outcome was never learned stays in the way: nothing older is ever taken for the
// latest action. Only a damaged file lets a change go unrecorded, and it refuses every undo.
//
// The file is one whole list, replaced at each save. So that a save stays cheap when it holds a full
// day of records, a file that still has the bytes of the last one read or written is not parsed
// again, and a record that did not change is not serialized again. It is first read at start.
//
// What a record holds of an event is outside text. It goes to the calendar and to the question, and
// never into the log, a message or a response.

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import type { CalEvent } from '../calendar/types.ts';
import { formatRfc3339, parseRfc3339 } from '../time.ts';
import type { Clock, GateResponse } from '../types.ts';
import type { FrozenProposal, Proposal } from './approvals.ts';
import { MAX_UNDO_BYTES, oversized, ownTurn } from './bounds.ts';
import { decide } from './decide.ts';
import type { Ruled } from './gate.ts';
import { limitRule, type Limited, type Place } from './limit.ts';
import { assertRuntimeLocation } from './log.ts';
import {
  NOT_RESTORED,
  VISIBILITY_NOT_RESTORED,
  visibilityLost,
  type Restoring,
} from './message.ts';
import { instant, isSolo } from './read.ts';
import { schemas } from './requests.ts';
import type { Settings } from './settings.ts';
import {
  askFor,
  failed,
  failedUnsent,
  findOverlaps,
  fingerprint,
  logAllowed,
  newEventId,
  perform,
  PAST_MESSAGE,
  POLICY_REFUSES,
  readProblem,
  readTarget,
  refused,
  runDirect,
  storedEvent,
  UNCHANGED,
  unsentSince,
  withNote,
  type ActionContext,
  type OneWrite,
  type Overlaps,
  type Problem,
  type Source,
  type Target,
  type UndoCheck,
  type WriteContext,
} from './write.ts';

/** How long an action can be undone. At exactly this age it no longer can. */
export const UNDO_WINDOW_MS = 24 * 60 * 60_000;

const time = z.string().refine((value) => parseRfc3339(value) !== null);

const snapshot = z.strictObject({
  title: z.string(),
  description: z.string(),
  location: z.string(),
  start: time,
  end: time,
  timeZone: z.string(),
  transparency: z.enum(['opaque', 'transparent']),
  guests: z.array(z.string()),
  /** False if the calendar did not give every guest. */
  guestsComplete: z.boolean(),
  /** As the calendar had it. Records made before it was kept have none. */
  visibility: z.string().optional(),
});

const record = z
  .strictObject({
    actionId: z.string(),
    kind: z.enum(['create', 'move', 'cancel']),
    calendarId: z.string(),
    eventId: z.string(),
    at: z.int(),
    // unknown: the change was sent and its result never learned. unrecorded: it could not be saved
    // in time. undoing: an undo was claimed and its result never learned.
    state: z.enum(['unknown', 'unrecorded', 'done', 'undoing', 'undone']),
    involvedOthers: z.boolean(),
    organizerIsUser: z.boolean(),
    before: snapshot.nullable(),
    /** The fingerprint of the event as the action left it. A cancel leaves none. */
    after: z.string().nullable(),
  })
  .refine(
    ({ state, kind, before, after }) =>
      state !== 'done' ||
      ((kind === 'create' || before !== null) && (kind === 'cancel' || after !== null)),
  );

const records = z.strictObject({ version: z.literal(1), records: z.array(record) });

export type UndoRecord = z.infer<typeof record>;

/** Thrown for a file that is there and cannot be read as records. It is then left as it is. */
export class UndoDamaged extends Error {}

/** A new record would make the file larger than `MAX_UNDO_BYTES`. */
class UndoFull extends Error {}

/** Errors of opening the file that last until someone repairs it. Others may pass by themselves. */
const LASTING = new Set(['EACCES', 'EPERM', 'ELOOP', 'EISDIR']);

/** What became of a change that was being recorded. */
export type Outcome = { sent: 'nothing' | 'unknown' } | { sent: 'done'; written?: CalEvent };

const expired = ({ at }: UndoRecord, now: number) => !(now - at < UNDO_WINDOW_MS);

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = constants;

function withFile<T>(path: string, flags: number, use: (fd: number) => T): T {
  const fd = openSync(path, flags, 0o600);
  try {
    return use(fd);
  } finally {
    try {
      closeSync(fd);
    } catch {
      // What had to reach the disk was synced, or an earlier error is on its way.
    }
  }
}

/** The zone of a stored time if it names one that can be used and shown, or the user's. */
function zoneOf(zone: string | undefined, fallback: string): string {
  if (zone === undefined || !/^[A-Za-z0-9_+\-/]{1,64}$/.test(zone)) return fallback;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return fallback;
  }
}

const text = (value: unknown) => (typeof value === 'string' ? value : '');

/** Throws if a time cannot be written. */
function snapshotOf(event: CalEvent, userZone: string): z.infer<typeof snapshot> {
  const timeZone = zoneOf(event.start.timeZone, userZone);
  const written = (value: CalEvent['start']) => {
    const result = formatRfc3339(new Date(instant(value, userZone)!), timeZone);
    if (!parseRfc3339(result)) throw new Error('not a time');
    return result;
  };
  return {
    title: text(event.summary),
    description: text(event.description),
    location: text(event.location),
    start: written(event.start),
    end: written(event.end),
    timeZone,
    transparency: event.transparency === 'transparent' ? 'transparent' : 'opaque',
    guests: (event.attendees ?? [])
      .filter((guest) => guest.self !== true)
      .map((guest) => String(guest.email)),
    guestsComplete: event.attendeesOmitted !== true,
    // Missing means "default" in the calendar. Anything that is not text is a value not known.
    visibility: event.visibility === undefined ? 'default' : text(event.visibility),
  };
}

/** The visibility of a copy. Where the old one cannot be restored, the copy shows the least. */
function restoring(was: string | undefined): Restoring {
  if (was === 'default') return {};
  if (was === 'public' || was === 'private' || was === 'confidential') return { visibility: was };
  return { visibility: 'private', visibilityLost: { was: was ?? null } };
}

/** A record as kept in memory: never changed in place, so that its JSON can be kept too. */
const frozen = (one: UndoRecord): UndoRecord => Object.freeze(one);

/** `undo.json`. Every method is synchronous. */
export class UndoStore {
  #path: string;
  #clock: Clock;
  /** Changes that could not be saved. They are kept in their place until a save succeeds. */
  #unsaved: UndoRecord[] = [];
  /** Changes that were never made. Their records are left out, also while the file keeps them. */
  #unsent = new Set<string>();
  /** The bytes the file had when last read or written, and the records they hold. */
  #known?: { bytes: Buffer; records: readonly UndoRecord[] };
  #json = new WeakMap<UndoRecord, string>();
  /** True if the last `begin` recorded nothing because the file has no room. */
  full = false;

  constructor(path: string, clock: Clock) {
    this.#path = path;
    this.#clock = clock;
    this.#file();
    this.#load();
  }

  /**
   * Reads, checks and serializes the records at start, so that the first change does not pay for it.
   * A file that cannot be read is left to the request that needs it, which says so then.
   */
  #load(): void {
    try {
      for (const one of this.read()) this.#jsonOf(one);
    } catch {
      // As above. Nothing of this is kept, and the file is read again then.
    }
  }

  #jsonOf(one: UndoRecord): string {
    let json = this.#json.get(one);
    if (json === undefined) this.#json.set(one, (json = JSON.stringify(one)));
    return json;
  }

  /** Oldest first, in the order the changes were sent. */
  read(): UndoRecord[] {
    const made = (all: UndoRecord[]) => all.filter(({ actionId }) => !this.#unsent.has(actionId));
    let bytes: Buffer;
    try {
      bytes = withFile(this.#file(), O_RDONLY | O_NOFOLLOW | O_NONBLOCK, (fd) => {
        const found = fstatSync(fd);
        // Inky never writes one much over the bound, and it is not read: that alone takes long.
        if (!found.isFile() || found.size > 2 * MAX_UNDO_BYTES) throw new UndoDamaged();
        return readFileSync(fd);
      });
    } catch (error) {
      const { code = '' } = error as NodeJS.ErrnoException;
      if (code === 'ENOENT') return made(this.#unsaved);
      if (error instanceof UndoDamaged || LASTING.has(code)) throw new UndoDamaged();
      throw error;
    }
    return made([...this.#parsed(bytes), ...this.#unsaved]);
  }

  /** The records of the file as it is now. Bytes, not times or sizes, tell that it is unchanged. */
  #parsed(bytes: Buffer): readonly UndoRecord[] {
    if (this.#known?.bytes.equals(bytes)) return this.#known.records;
    let parsed: UndoRecord[];
    try {
      parsed = records.parse(JSON.parse(bytes.toString('utf8'))).records.map(frozen);
    } catch {
      throw new UndoDamaged();
    }
    this.#known = { bytes, records: parsed };
    return parsed;
  }

  /**
   * Records a change that is about to be sent. Nothing means that the record could not be saved, and
   * the change must then not be sent. Otherwise the result must be told what became of it; it
   * answers false if a change that was made cannot be undone. Neither ever throws.
   */
  begin(
    actionId: string,
    proposal: FrozenProposal,
    before: CalEvent | undefined,
    userZone: string,
  ): ((outcome: Outcome) => boolean) | undefined {
    const kind =
      proposal.action === 'create_event'
        ? 'create'
        : proposal.action === 'move_event'
          ? 'move'
          : 'cancel';
    let entry: UndoRecord = {
      actionId,
      kind,
      calendarId: proposal.calendarId,
      eventId: proposal.eventId,
      at: this.#clock.now().getTime(),
      state: 'unknown',
      involvedOthers: before ? !isSolo(before) : 'guests' in proposal && proposal.guests.length > 0,
      organizerIsUser: kind === 'create' || before?.organizer?.self === true,
      before: null,
      after: null,
    };
    let saved = false;
    this.full = false;
    try {
      entry = frozen({ ...entry, before: before ? snapshotOf(before, userZone) : null });
      // Only a new record is held to the bound: what is recorded can always be brought up to date.
      this.#change((all) => void all.push(entry), MAX_UNDO_BYTES);
      saved = true;
    } catch (error) {
      if (error instanceof UndoFull) {
        this.full = true;
        return undefined;
      }
      // A damaged file refuses every undo, so the change may go on and be said to stay.
      if (!(error instanceof UndoDamaged)) {
        // The file may have been replaced all the same.
        this.#discard(actionId);
        return undefined;
      }
    }
    return (outcome) => {
      if (outcome.sent === 'nothing') {
        if (saved) this.#discard(actionId);
        return true;
      }
      if (!saved) {
        this.#remember({ ...entry, state: 'unrecorded', before: null });
        return false;
      }
      if (outcome.sent !== 'done') return false;
      try {
        const { written } = outcome;
        // One too large to compare gets a print that nothing matches.
        const after = !written ? null : oversized(written) ? '' : fingerprint(written, userZone);
        return this.#update(actionId, (one) => {
          one.state = 'done';
          one.after = after;
          one.involvedOthers ||= written !== undefined && !isSolo(written);
        });
      } catch {
        // The file may have been replaced all the same. If not, it still says "unknown".
        return this.#saysDone(actionId);
      }
    };
  }

  /**
   * The one record an undo means: the named one, or the latest not yet undone. It is never an older
   * one in place of a latest one that cannot be undone.
   */
  choose(actionId: string | undefined): UndoRecord | Problem {
    let all: UndoRecord[];
    try {
      all = this.read();
    } catch {
      return refused(
        'internal_error',
        `The file with Inky's undo records is damaged or cannot be read, so Inky cannot tell what to undo. It was left as it is. ${UNCHANGED}`,
      );
    }
    const now = this.#clock.now().getTime();
    const found =
      actionId === undefined
        ? all.findLast(({ state }) => state !== 'undone')
        : all.find((one) => one.actionId === actionId);
    // Without a name, any such record puts in doubt which change is the latest.
    const ahead = ({ at }: UndoRecord) => at > now;
    if (actionId === undefined ? all.some(ahead) : found && ahead(found)) {
      const what = actionId === undefined ? 'A change Inky made' : 'That change';
      const so =
        actionId === undefined
          ? 'Inky cannot tell what is recent and undoes nothing without the ID of a change'
          : 'Inky cannot tell how old it is and does not undo it';
      return refused(
        'internal_error',
        `${what} is dated later than the computer's clock now reads: either the clock is wrong now, or it was wrong when the change was made. So ${so}. Check the clock. ${UNCHANGED}`,
      );
    }
    if (!found) {
      const none =
        actionId === undefined
          ? 'There is nothing to undo.'
          : 'Inky has no change with that ID to undo.';
      return refused('nothing_to_undo', `${none} ${UNCHANGED}`);
    }
    if (expired(found, now)) {
      const which = actionId === undefined ? 'The latest change' : 'That change';
      return refused(
        'nothing_to_undo',
        `${which} was made 24 hours ago or more, so there is nothing to undo. ${UNCHANGED}`,
      );
    }
    const which = actionId === undefined ? 'your latest change' : 'that change';
    switch (found.state) {
      case 'done':
        return found;
      case 'undone':
        return refused('already_undone', `That change was already undone. ${UNCHANGED}`);
      case 'undoing':
        return refused(
          'already_undone',
          `An undo of ${which} was already started, and Inky has not learned its result. Check your calendar. ${UNCHANGED}`,
        );
      case 'unknown':
        return refused(
          'cannot_restore',
          `Inky does not know whether ${which} was made, so it cannot undo it. Check your calendar. ${UNCHANGED}`,
        );
      case 'unrecorded':
        return refused(
          'cannot_restore',
          `Inky could not save what is needed to undo ${which}. ${UNCHANGED}`,
        );
    }
  }

  /** Takes the one undo of a record, on disk, for one caller only (R8.5). */
  claim(actionId: string): Problem | null {
    const found = this.choose(actionId);
    if ('status' in found) return found;
    try {
      if (this.#update(actionId, (one) => void (one.state = 'undoing'))) return null;
    } catch {
      // Said below. The file may have been replaced all the same, and nothing was sent.
      this.release(actionId);
    }
    return refused(
      'internal_error',
      `Inky could not save its undo records, so the undo was not sent. ${UNCHANGED}`,
    );
  }

  /** Gives a claim back. Only if it is certain that nothing changed. */
  release(actionId: string): void {
    this.#try(actionId, 'done');
  }

  spend(actionId: string): void {
    this.#try(actionId, 'undone');
  }

  /** A failure leaves the record claimed, which allows no second undo. */
  #try(actionId: string, state: 'done' | 'undone'): void {
    try {
      this.#update(actionId, (one) => void (one.state = state));
    } catch {
      // As above.
    }
  }

  #saysDone(actionId: string): boolean {
    try {
      return this.read().some((one) => one.actionId === actionId && one.state === 'done');
    } catch {
      return false;
    }
  }

  #discard(actionId: string): void {
    this.#unsent.add(actionId);
    try {
      this.#change(() => {});
    } catch {
      // Left out in memory. After a restart it says "unknown", which blocks an unnamed undo.
    }
  }

  #remember(entry: UndoRecord): void {
    this.#unsaved.push(frozen(entry));
    try {
      this.#change(() => {});
    } catch {
      // Kept in memory until a later save.
    }
  }

  /** `edit` gets a copy: what is in memory changes only with the file. */
  #update(actionId: string, edit: (one: UndoRecord) => void): boolean {
    return this.#change((all) => {
      const at = all.findIndex((one) => one.actionId === actionId);
      if (at < 0) return false;
      const copy = { ...all[at]! };
      edit(copy);
      all[at] = frozen(copy);
      return true;
    });
  }

  /**
   * Reads, edits and writes a whole new file, renamed into place. Old records are dropped from the
   * front only, so that none is ever dropped while an older one stays.
   */
  #change<T>(edit: (all: UndoRecord[]) => T, most = Number.POSITIVE_INFINITY): T {
    const all = this.read();
    const result = edit(all);
    const now = this.#clock.now().getTime();
    const kept = all.findIndex((one) => !expired(one, now));
    const left = kept < 0 ? [] : all.slice(kept);
    const each = left.map((one) => this.#jsonOf(one));
    const body = Buffer.from(`{"version":1,"records":[${each.join(',')}]}\n`);
    if (body.length > most) throw new UndoFull();

    const file = this.#file();
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      withFile(temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, (fd) => {
        fchmodSync(fd, 0o600);
        writeFileSync(fd, body);
        fsyncSync(fd);
      });
      renameSync(temporary, file);
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {
        // Never made, or it cannot be removed. It is not read either way.
      }
      throw error;
    }
    this.#unsaved = [];
    this.#known = { bytes: body, records: left };
    withFile(dirname(file), O_RDONLY, fsyncSync);
    return result;
  }

  /** Checked again at each use, because a folder can be replaced by a link. */
  #file(): string {
    assertRuntimeLocation(this.#path);
    return join(assertRuntimeLocation(dirname(this.#path)), basename(this.#path));
  }
}

const changed = (what: string) =>
  refused('event_changed', `${what}, so Inky does not undo this. ${UNCHANGED}`);

const isAddress = (value: string) =>
  value.includes('@') && schemas.create_event.shape.guests.element.safeParse(value).success;

type Inspected = { subject: Ruled['subject']; target?: Target };

/**
 * Whether the calendar still is as the action left it (R8.4), and who it involves. A fixed limit
 * comes first: `policy.yaml` cannot allow what could not truly be restored (R8.3).
 */
async function inspect(
  entry: UndoRecord,
  source: Source,
  settings: Settings,
): Promise<Inspected | Problem> {
  if (entry.calendarId !== settings.calendar.id) {
    return refused(
      'wrong_calendar',
      `That change was made in another calendar than the one in the settings. ${UNCHANGED}`,
    );
  }
  if (entry.kind === 'cancel') {
    if (!entry.organizerIsUser) {
      return refused(
        'cannot_restore',
        `Inky cannot truly restore this event, because you did not organize it or its organizer is unknown. ${UNCHANGED}`,
      );
    }
    if (!entry.before!.guestsComplete || !entry.before!.guests.every(isAddress)) {
      return refused(
        'cannot_restore',
        `Inky cannot truly restore this event, because it does not have the full guest list. ${UNCHANGED}`,
      );
    }
    const { calendar, operation } = source;
    const event = await operation.run(() => calendar.getEvent(entry.eventId));
    operation.assertLive();
    if (event && event.status !== 'cancelled') {
      return changed('The cancelled event is on your calendar again');
    }
    // The copy is a create, so any guest it would invite involves others (R1.5).
    const others = entry.involvedOthers || entry.before!.guests.length > 0;
    return { subject: others ? 'others' : 'solo' };
  }
  const target = await readTarget(source, entry.eventId, settings.timezone);
  if ('status' in target) {
    return target.reason === 'not_found'
      ? changed('The event is no longer on your calendar')
      : target;
  }
  if (fingerprint(target.event, settings.timezone) !== entry.after) {
    return changed(
      "The event was changed after Inky's action (its title, description, location, time, guests, status or organizer)",
    );
  }
  const others = entry.involvedOthers || !isSolo(target.event);
  return { subject: others ? 'others' : 'solo', target };
}

function propose(entry: UndoRecord, found: Inspected, settings: Settings): Proposal {
  const { calendarId, eventId } = entry;
  const sendUpdates = found.subject === 'solo' ? 'none' : 'all';
  if (entry.kind === 'create') {
    return {
      action: 'undo_create',
      calendarId,
      eventId,
      fingerprint: entry.after!,
      sendUpdates,
    };
  }
  const before = entry.before!;
  if (entry.kind === 'move') {
    return {
      action: 'undo_move',
      calendarId,
      eventId,
      oldStart: found.target!.start,
      oldEnd: found.target!.end,
      start: before.start,
      end: before.end,
      timeZone: before.timeZone,
      fingerprint: entry.after!,
      sendUpdates,
    };
  }
  const listed = new Set(settings.guests.map(({ email }) => email.toLowerCase()));
  const { title, description, location, start, end, timeZone, transparency } = before;
  return {
    action: 'undo_cancel',
    calendarId,
    // A new copy: the old event's ID stays taken.
    eventId: newEventId(),
    title,
    description,
    location,
    guests: before.guests.map((email) => ({ email, flagged: !listed.has(email.toLowerCase()) })),
    start,
    end,
    timeZone,
    transparency,
    ...restoring(before.visibility),
    sendUpdates,
  };
}

/** The one write of a claimed undo, and what becomes of the claim. */
async function performUndo(
  store: UndoStore,
  original: string,
  proposal: FrozenProposal,
  etag: string | undefined,
  writer: OneWrite,
  actionId: string,
  requests: () => number,
  /** Called if it is certain that the write was not sent. */
  notSent?: () => void,
): Promise<GateResponse> {
  let response: GateResponse;
  const unsent = unsentSince(requests);
  const gone = requests();
  try {
    response = await perform(proposal, etag, writer, actionId);
    if (failedUnsent(response, requests() === gone)) notSent?.();
  } catch (error) {
    // The guard refused the write itself, so it never went out. Anything else is in doubt.
    if (unsent(error)) {
      store.release(original);
      notSent?.();
    }
    throw error;
  }
  // As for a change: the claim stays taken until this is saved.
  await ownTurn();
  if (response.status !== 'ok') {
    if (response.status === 'failed' && response.reason !== 'unknown_result') {
      store.release(original);
    }
    return response;
  }
  store.spend(original);
  const done = { ...response, result: { ...response.result, undone: original } };
  if (proposal.action !== 'undo_cancel') return done;
  const lost = proposal.visibilityLost;
  const noted = withNote(done, NOT_RESTORED);
  return lost ? withNote(noted, VISIBILITY_NOT_RESTORED) : noted;
}

/** For the check after "yes". `targets` says which action each asked undo means. */
export function undoCheck(
  store: UndoStore,
  targets: ReadonlyMap<string, string>,
  requests: () => number,
): UndoCheck {
  return async (actionId, source, settings) => {
    const original = targets.get(actionId);
    if (original === undefined) throw new Error('an undo that was not asked for');
    const entry = store.choose(original);
    if ('status' in entry) return entry;
    const found = await inspect(entry, source, settings);
    if ('status' in found) return found;
    return {
      ...found,
      claim: () => store.claim(original),
      send: (proposal, etag, writer) =>
        performUndo(store, original, proposal, etag, writer, actionId, requests),
    };
  };
}

/** One request to undo, after the schema, policy, settings and "stop". */
export async function runUndo(
  context: WriteContext,
  named: string | undefined,
  store: UndoStore,
  targets: Map<string, string>,
): Promise<GateResponse> {
  const { actionId, settings, source, clock } = context;
  let action = 'undo';
  let eventId: string | undefined;
  /** Ends a request that changes nothing, with its entry. */
  const end = (problem: Problem, rule: string = problem.reason): GateResponse => {
    context.log({ action, decision: 'refuse', rule, eventId });
    return { actionId, ...problem };
  };

  if (settings.calendar.provider === 'none' || !source) {
    return end(failed('not_connected', `No calendar is connected. ${UNCHANGED}`));
  }
  const entry = store.choose(named);
  if ('status' in entry) return end(entry);
  action = `undo_${entry.kind}`;
  eventId = entry.eventId;

  const { operation } = source;
  let found: Inspected;
  let proposal: Proposal;
  let question: ActionContext;
  let overlaps: Overlaps = { ids: [], listed: [] };
  let rule: string;
  let place: (Place & { ok: true }) | undefined;
  let limited: Limited | undefined;
  try {
    const inspected = await inspect(entry, source, settings);
    if ('status' in inspected) return end(inspected);
    found = inspected;
    const decision = decide(context.policy, action, found.subject);
    if (decision.verdict === 'refuse') return end(POLICY_REFUSES, decision.rule);
    rule = decision.rule;
    proposal = propose(entry, found, settings);
    let times: { from: number; to: number } | undefined;
    if ('start' in proposal) {
      const from = parseRfc3339(proposal.start)!.getTime();
      if (from < clock.now().getTime()) {
        return end(refused('invalid_request', PAST_MESSAGE));
      }
      times = { from, to: parseRfc3339(proposal.end)!.getTime() };
    }
    if (decision.verdict === 'allow') {
      // No `await` between the decision and this (R1A.7).
      const taken = context.take();
      if (taken.ok) {
        place = taken;
        const unlogged = logAllowed(context, action, eventId, rule);
        if (unlogged) {
          place.giveBack();
          return unlogged;
        }
      } else {
        limited = taken.limited;
        rule = limitRule(limited);
      }
    }
    if (times) overlaps = await findOverlaps(source, times, settings.timezone, entry.eventId);
    operation.assertLive();
    question = found.target ? { event: storedEvent(found.target, settings) } : {};
  } catch (error) {
    // Only reads can have failed here, so nothing was sent.
    place?.giveBack();
    const problem = readProblem(error, operation);
    if (!place) return end(problem);
    context.log({ action, decision: 'result', rule: problem.status, eventId });
    return { actionId, ...problem };
  }

  if (!place) {
    targets.set(actionId, entry.actionId);
    const asking = { action, eventId, rule, proposal, question, found: overlaps, limited };
    return askFor(context, asking);
  }
  const { giveBack, within } = place;
  // No `await` from the claim to the send, so a second undo finds it taken.
  const taken = store.claim(entry.actionId);
  if (taken) {
    giveBack();
    return end(taken);
  }
  let sent = false;
  const etag = found.target?.event.etag;
  return runDirect(context, {
    action,
    subject: found.subject,
    within,
    eventId,
    proposal,
    question,
    found: overlaps,
    giveBack,
    send: async (writer) => {
      sent = true;
      const response = await performUndo(
        store,
        entry.actionId,
        proposal,
        etag,
        writer,
        actionId,
        context.requests,
        giveBack,
      );
      // No question was asked, which would have named it.
      const lost = proposal.action === 'undo_cancel' ? proposal.visibilityLost : undefined;
      if (lost && response.status === 'ok') context.tell(visibilityLost(lost));
      return response;
    },
    // The gate refused before the send: nothing changed.
    after: () => {
      if (!sent) store.release(entry.actionId);
    },
  });
}
