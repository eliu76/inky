// An event that another block suggests, from text of others. It is always asked: nothing here can
// send, and the policy can only refuse it. Its title is never for the assistant (R76, R77.2).

import type { GateResponse } from '../../../types.ts';
import type { Draft } from '../../block.ts';
import { decide } from '../../decide.ts';
import { mayBeMade } from './again.ts';
import { askFor, questionContext, type WriteContext } from './carry-out.ts';
import { newEventId } from './event.ts';
import { FROM_MAIL, schemas, type Proposal } from './operations.ts';
import { findOverlaps } from './overlaps.ts';
import { NOT_CONNECTED, POLICY_REFUSES, readProblem, refused, type Problem } from './problems.ts';
import type { QuestionContext } from './question.ts';
import { proposedTimes } from './write.ts';

const ACTION = 'add_event_from_email';
const INVALID = 'The suggestion is not valid. Nothing was changed.';

export async function addFromOutside(context: WriteContext, given: Draft): Promise<GateResponse> {
  const { actionId, settings, source, clock } = context;
  const end = (problem: Problem, rule: string = problem.reason): GateResponse => {
    context.log({ action: ACTION, decision: 'refuse', rule });
    return { actionId, ...problem };
  };
  if (settings.calendar.provider === 'none' || !source) return end(NOT_CONNECTED);
  const { title, assumedEnd } = given;
  const asked = { title, start: given.start, end: given.end, guests: [] };
  if (!schemas.create_event.safeParse(asked).success) {
    return end(refused('invalid_request', INVALID));
  }
  const times = proposedTimes(asked, settings.timezone, clock.now());
  if ('status' in times) return end(times);
  // Without guests, always. A "yes" is asked for whatever the rule says, unless it says "refuse".
  const decision = decide(context.policy, ACTION, 'solo');
  if (decision.verdict === 'refuse') return end(POLICY_REFUSES, decision.rule);

  const proposal: Proposal = {
    action: ACTION,
    calendarId: settings.calendar.id,
    eventId: newEventId(),
    title,
    description: FROM_MAIL,
    location: '',
    guests: [],
    start: times.start,
    end: times.end,
    timeZone: settings.timezone,
    transparency: 'opaque',
    sendUpdates: 'none',
    ...(assumedEnd && { assumedEnd: true }),
  };
  let question: QuestionContext;
  let found;
  try {
    found = await findOverlaps(source, times, settings.timezone);
    source.operation.assertLive();
    if (mayBeMade(context.recorder, proposal, clock.now())) proposal.unlearned = true;
    question = questionContext(undefined, found, settings);
  } catch (error) {
    // Only reads can have failed here, so nothing was sent.
    return end(readProblem(error, source.operation));
  }
  const asking = { action: ACTION, eventId: undefined, rule: decision.rule };
  return askFor(context, { ...asking, proposal, question, found });
}
