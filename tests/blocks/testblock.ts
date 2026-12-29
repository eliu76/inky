// A made-up block that exists only in the tests, with a fake service of its own: lamps. It has no
// code for "stop", approvals, the limit's count or the log beyond what `BlockContext` offers.

import { z } from 'zod';
import type { Block, OperationSpec, Opened } from '../../src/gate/block.ts';
import { decide } from '../../src/gate/decide.ts';
import type { GateResponse } from '../../src/types.ts';

const ACTION = 'switch_lamp';

export class FakeLamps {
  /** Every lamp that was switched, in order. */
  readonly switched: string[] = [];
  /** Run when the block starts on a request, and when a lamp is switched. */
  onRequest = () => {};
  onSwitch = () => {};
  /** What the gate handed the block as a way to a service. */
  readonly handed: unknown[] = [];

  switch(lamp: string): void {
    this.onSwitch();
    this.switched.push(lamp);
  }
}

export function lampBlock(lamps: FakeLamps): Block<never, never, never> {
  const done = (actionId: string): GateResponse => ({ status: 'ok', actionId, result: {} });
  const open = (): Opened<never, never> => ({
    async run(request, context) {
      lamps.onRequest();
      lamps.handed.push(context.source);
      const { lamp, shared } = request.args as { lamp: string; shared?: boolean };
      const { actionId, conversation } = context;
      const subject = shared ? 'others' : 'solo';
      const { verdict, rule } = decide(context.policy, ACTION, subject);
      const place = verdict === 'allow' ? context.take() : undefined;
      if (place?.ok) {
        context.log({ action: ACTION, decision: 'allow', rule });
        const ruled = { action: ACTION, subject, within: place.within } as const;
        return context.send('Switch a lamp', ruled, async (writer) => {
          lamps.handed.push(writer);
          lamps.switch(lamp);
          return done(actionId);
        });
      }
      const proposal = { action: ACTION, lamp };
      const asked = await context.ask(
        { actionId, conversation, rule, proposal, shownOverlapIds: [] },
        { limited: place?.limited },
      );
      if (!asked?.ok) return { status: 'refused', actionId, reason: 'stopped', message: 'no' };
      const { expiresAt } = asked.approval;
      return { status: 'pending_approval', actionId, expiresAt, message: 'asked' };
    },
    async approved({ actionId, proposal }, reader) {
      lamps.handed.push(reader);
      return {
        kind: 'send',
        send: async (writer) => {
          lamps.handed.push(writer);
          lamps.switch((proposal as unknown as { lamp: string }).lamp);
          return done(actionId);
        },
      };
    },
  });
  return {
    name: 'lamps',
    noun: 'your lamps',
    operations: new Map<string, OperationSpec<never>>([
      [
        ACTION,
        {
          fields: z.strictObject({ lamp: z.string(), shared: z.boolean().optional() }),
          description: 'Switches a lamp.',
        },
      ],
      [
        'lamp_state',
        {
          fields: z.strictObject({}),
          description: 'Shows the lamps.',
          read: async (_, { actionId, source }) => {
            lamps.onRequest();
            lamps.handed.push(source);
            return { response: done(actionId) };
          },
        },
      ],
    ]),
    actions: [ACTION, 'lamp_state'],
    outsideText: [],
    data: { reads: 'Which lamps are lit.', keeps: 'Nothing.', wants: [] },
    words: {
      details: (proposal) => [`Action: switch ${(proposal as unknown as { lamp: string }).lamp}`],
      askedAgain: () => undefined,
      summary: () => 'Switch a lamp',
      tooLong: () => 'Too long.',
    },
    open,
  };
}
