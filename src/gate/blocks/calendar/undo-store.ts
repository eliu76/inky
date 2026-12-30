// The records of what Inky changed, in `undo.json` (R8.1, R8.5). A record is on disk before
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
import { dirname } from 'node:path';
import { z } from 'zod';
import type { CalEvent } from '../../../calendar/types.ts';
import { formatRfc3339, parseRfc3339 } from '../../../time.ts';
import type { Clock } from '../../../types.ts';
import { UNCHANGED } from '../../block.ts';
import { located } from '../../log.ts';
import { MAX_UNDO_BYTES, oversized } from './bounds.ts';
import { fingerprint, instant, isSolo, text } from './event.ts';
import { addsEvent, isFromMail, type FrozenProposal } from './operations.ts';
import { refused, type Problem } from './problems.ts';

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
    /**
     * The event that a create, or the undo of a cancel, was to make. Kept while it is not known
     * whether it did. `at` is when an undo was claimed.
     */
    asked: z
      .strictObject({
        title: z.string(),
        start: time,
        end: time,
        guests: z.array(z.string()),
        at: z.int().optional(),
      })
      .optional(),
    /** Set if the event came from a mail: its title must not be confirmed to the assistant. */
    fromMail: z.literal(true).optional(),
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

/** When the event it was to make was last asked for. */
export const attemptedAt = ({ at, asked }: UndoRecord) => asked?.at ?? at;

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
  /** Changes being sent now: their result is still to come. */
  #sending = new Set<string>();
  /** The bytes the file had when last read or written, and the records they hold. */
  #known?: { bytes: Buffer; records: readonly UndoRecord[] };
  #json = new WeakMap<UndoRecord, string>();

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
   * The changes and undos whose result was never learned, not those still being sent. If the file
   * cannot be read, only those that could not be saved are known.
   */
  unlearned(): readonly UndoRecord[] {
    let all: readonly UndoRecord[];
    try {
      all = this.read();
    } catch {
      all = this.#unsaved;
    }
    return all.filter(
      ({ actionId, state }) =>
        !this.#sending.has(actionId) &&
        (state === 'unknown' || state === 'unrecorded' || state === 'undoing'),
    );
  }

  /**
   * Records a change that is about to be sent. Nothing means that the record could not be saved, and
   * "full" that the file has no room for it: the change must then not be sent. Otherwise the result
   * must be told what became of it; it answers false if a change that was made cannot be undone.
   * Neither ever throws.
   */
  begin(
    actionId: string,
    proposal: FrozenProposal,
    before: CalEvent | undefined,
    userZone: string,
  ): ((outcome: Outcome) => boolean) | 'full' | undefined {
    const kind = addsEvent(proposal)
      ? 'create'
      : proposal.action === 'move_event'
        ? 'move'
        : 'cancel';
    const fromMail = proposal.action === 'add_event_from_email' || isFromMail(before?.description);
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
      ...(fromMail && { fromMail }),
    };
    if (addsEvent(proposal)) {
      const { title, start, end, guests } = proposal;
      entry.asked = { title, start, end, guests: guests.map(({ email }) => email) };
    }
    let saved = false;
    try {
      entry = frozen({ ...entry, before: before ? snapshotOf(before, userZone) : null });
      // Only a new record is held to the bound: what is recorded can always be brought up to date.
      this.#change((all) => void all.push(entry), MAX_UNDO_BYTES);
      saved = true;
    } catch (error) {
      if (error instanceof UndoFull) return 'full';
      // A damaged file refuses every undo, so the change may go on and be said to stay.
      if (!(error instanceof UndoDamaged)) {
        // The file may have been replaced all the same.
        this.#discard(actionId);
        return undefined;
      }
    }
    this.#sending.add(actionId);
    return (outcome) => {
      this.#sending.delete(actionId);
      if (outcome.sent === 'nothing') {
        if (saved) this.#discard(actionId);
        return true;
      }
      if (!saved) {
        const asked = outcome.sent === 'unknown' ? entry.asked : undefined;
        this.#remember({ ...entry, state: 'unrecorded', before: null, asked });
        return false;
      }
      if (outcome.sent !== 'done') return false;
      try {
        const { written } = outcome;
        // One too large to compare gets a print that nothing matches.
        const after = !written ? null : oversized(written) ? '' : fingerprint(written, userZone);
        return this.#update(actionId, (one) => {
          one.state = 'done';
          delete one.asked;
          // The calendar says which ID the event it made has.
          if (written) one.eventId = written.id;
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
   * When the change named, or the latest not yet undone, was made. Without a name, one dated ahead
   * of the clock counts as the latest, as `choose` refuses for it.
   */
  changed(actionId: string | undefined): number | 'unknown' | undefined {
    let all: UndoRecord[];
    try {
      all = this.read();
    } catch {
      return 'unknown';
    }
    if (actionId !== undefined) return all.find((one) => one.actionId === actionId)?.at;
    const now = this.#clock.now().getTime();
    const latest =
      all.find(({ at }) => at > now) ?? all.findLast(({ state }) => state !== 'undone');
    return latest?.at;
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
    const at = this.#clock.now().getTime();
    const take = (one: UndoRecord) => {
      one.state = 'undoing';
      // Only the undo of a cancel makes an event.
      if (one.kind !== 'cancel') return;
      const { title, start, end, guests } = one.before!;
      one.asked = { title, start, end, guests, at };
    };
    try {
      if (this.#update(actionId, take)) {
        this.#sending.add(actionId);
        return null;
      }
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

  /** The claimed undo is no longer on its way, whether or not its result was learned. */
  settled(actionId: string): void {
    this.#sending.delete(actionId);
  }

  /** A failure leaves the record claimed, which allows no second undo. */
  #try(actionId: string, state: 'done' | 'undone'): void {
    try {
      this.#update(actionId, (one) => {
        one.state = state;
        delete one.asked;
      });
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
    const kept = all.findIndex((one) => now - attemptedAt(one) < UNDO_WINDOW_MS);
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

  #file(): string {
    return located(this.#path);
  }
}
