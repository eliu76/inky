// An approved action, after "yes": checked again before the gate sends it, or asked again.

import { parseRfc3339 } from '../../../time.ts';
import type { GateResponse } from '../../../types.ts';
import { UNCHANGED, type OpenParts } from '../../block.ts';
import { decide } from '../../decide.ts';
import type { Executor, Prepared, Ruled } from '../../gate.ts';
import { loadPolicy } from '../../policy.ts';
import { loadSettings, type Settings } from '../../settings.ts';
import { notAsked } from './carry-out.ts';
import { fingerprint } from './event.ts';
import type { FrozenProposal, Proposal } from './operations.ts';
import { about, findOverlaps, NO_OVERLAPS, overlapNote } from './overlaps.ts';
import { performRecorded, withNote, type OneWrite } from './perform.ts';
import {
  CALENDAR_FAILED,
  failed,
  PAST,
  POLICY_REFUSES,
  readProblem,
  refused,
  WRONG_CALENDAR,
  type Problem,
} from './problems.ts';
import type { Source } from './read.ts';
import { readTarget, storedEvent, subjectOf, type Target } from './target.ts';
import type { UndoStore } from './undo-store.ts';

export type ExecutorParts = OpenParts & {
  recorder?: UndoStore;
  undo?: UndoCheck;
};

/** The record and the event of an asked undo, as they are now (R8.4). */
export type UndoCheck = (
  actionId: string,
  source: Source,
  settings: Settings,
) => Promise<
  | Problem
  | {
      subject: Ruled['subject'];
      target?: Target;
      claim: () => Problem | null;
      send: (
        proposal: FrozenProposal,
        etag: string | undefined,
        writer: OneWrite,
      ) => Promise<GateResponse>;
    }
>;

const WHY = {
  changed: 'the event was changed after you were asked',
  busy: 'another event now takes that time',
};

/**
 * Checks the approved action again, against the policy, the settings and the calendar as they are
 * now (R2.5, R3.4). It only reads; the gate calls `send`.
 */
export function writeExecutor(parts: ExecutorParts): Executor {
  return async (approved, reader): Promise<Prepared> => {
    const { actionId, conversation, shownOverlapIds } = approved;
    // The gate hands back what this block proposed.
    const proposal = approved.proposal as FrozenProposal;
    const stop = (problem: Problem): Extract<Prepared, { kind: 'stop' }> => ({
      kind: 'stop',
      response: {
        actionId,
        ...problem,
        message: `${problem.message} Its approval is used up.`,
      },
    });
    const { action } = proposal;
    const undoes = action.startsWith('undo_');
    const policy = loadPolicy(parts.config!.policyPath);
    if (!policy.ok) {
      const message = `The policy file is missing or invalid. ${UNCHANGED}`;
      return stop(refused('policy_invalid', message));
    }
    const loaded = loadSettings(parts.config!.settingsPath);
    if (!loaded.ok) {
      const message = `The settings file is missing or invalid. ${UNCHANGED}`;
      return stop(refused('settings_invalid', message));
    }
    const { settings } = loaded;
    const { timezone } = settings;
    if (settings.calendar.provider === 'none') {
      return stop(failed('not_connected', CALENDAR_FAILED.not_connected));
    }
    // The settings, the connection and the question must all name one calendar, before any read.
    const connected = parts.connected ?? proposal.calendarId;
    if (settings.calendar.id !== connected || proposal.calendarId !== connected) {
      return stop(refused('wrong_calendar', `${WRONG_CALENDAR} ${UNCHANGED}`));
    }

    const times =
      'start' in proposal
        ? {
            from: parseRfc3339(proposal.start)!.getTime(),
            to: parseRfc3339(proposal.end)!.getTime(),
          }
        : undefined;
    if (times && times.from < parts.clock.now().getTime()) return stop(PAST);

    const operation = parts.guard.operation();
    const source = { reader, operation };
    let target: Target | undefined;
    let found = NO_OVERLAPS;
    let subject: Ruled['subject'];
    let undo: Exclude<Awaited<ReturnType<UndoCheck>>, Problem> | undefined;
    try {
      if (undoes) {
        if (!parts.undo) throw new Error('nothing to undo with');
        const checked = await parts.undo(actionId, source, settings);
        if ('status' in checked) return stop(checked);
        undo = checked;
        ({ subject, target } = checked);
      } else if (proposal.action === 'create_event') {
        subject = proposal.guests.length === 0 ? 'solo' : 'others';
      } else {
        const read = await readTarget(source, proposal.eventId, timezone);
        if ('status' in read) return stop(read);
        target = read;
        subject = subjectOf(target.event);
      }
      const decision = decide(policy.policy, action, subject);
      if (decision.verdict === 'refuse') return stop(POLICY_REFUSES);
      if (times) found = await findOverlaps(source, times, timezone, proposal.eventId);
      operation.assertLive();
    } catch (error) {
      return stop(readProblem(error, operation));
    }

    const print = target && fingerprint(target.event, timezone);
    const changed = 'fingerprint' in proposal && proposal.fingerprint !== print;
    const seen = new Set(shownOverlapIds);
    const busy = found.ids.some((id) => !seen.has(id));
    if (!changed && !busy) {
      const etag = target?.event.etag;
      // Made before the write: nothing that can throw may come between a write and its reply.
      const overlapping = overlapNote(found, timezone, true);
      const before = target?.event;
      const claim = undo?.claim;
      return {
        kind: 'send',
        subject,
        // Taken by the gate right before the send, so that a second undo finds it gone (R8.5).
        ...(claim
          ? {
              claim: () => {
                const problem = claim();
                return problem && stop(problem).response;
              },
            }
          : {}),
        send: async (writer) => {
          const response = undo
            ? await undo.send(proposal, etag, writer)
            : await performRecorded(
                parts.recorder,
                proposal,
                before,
                timezone,
                writer,
                actionId,
                () => parts.guard.requests,
              );
          if (response.status === 'ok') {
            return withNote(response, overlapping);
          }
          return withNote(response, 'Its approval is used up.');
        },
      };
    }

    // Ask again, about things as they are now (R3.4).
    const why = changed ? 'changed' : 'busy';
    const fresh = structuredClone(proposal) as Proposal;
    if (target && 'fingerprint' in fresh) {
      fresh.fingerprint = print!;
      fresh.sendUpdates = subject === 'solo' ? 'none' : 'all';
      if (fresh.action === 'move_event') {
        fresh.oldStart = target.start;
        fresh.oldEnd = target.end;
      }
    }
    operation.assertLive();
    const asked = await parts.ask(
      {
        actionId,
        conversation,
        rule: `ask_again.${why}`,
        proposal: fresh,
        shownOverlapIds: found.ids,
      },
      {
        ...about(found),
        again: why,
        limited: parts.limited?.get(actionId),
        ...(target ? { event: storedEvent(target, settings) } : {}),
      },
    );
    const first = `The approval did nothing and nothing was changed, because ${WHY[why]}.`;
    parts.tellAssistant(
      conversation,
      `For action ${actionId}: ${first} ${asked?.ok ? 'The user was asked again.' : 'The user could not be asked again.'}`,
    );
    if (asked?.ok) {
      const { expiresAt } = asked.approval;
      const message = `${first} A new question with a new code was sent.`;
      return {
        kind: 'stop',
        response: { status: 'pending_approval', actionId, expiresAt, message },
      };
    }
    const problem = notAsked(asked?.reason ?? 'chat_unavailable', false);
    return {
      kind: 'stop',
      response: { actionId, ...problem, message: `${first} ${problem.message}` },
    };
  };
}
