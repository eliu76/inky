// What the gate calls a block for that the assistant did not ask: a message the user typed in the
// gate's own chat, the start, and the open web page. A block gets no way to write here: it can only
// ask, and what it asks runs after a "yes" as any approved action does.

import { randomUUID } from 'node:crypto';
import type { Clock, GateResponse } from '../types.ts';
import type { BlockContext, Draft, Opened, Source } from './block.ts';
import type { AnyBlock, Reader, Writer } from './blocks/index.ts';
import type { AskRequest, AskUserResult, ConfigPaths } from './gate.ts';
import type { LogEntry } from './log.ts';
import { loadPolicy, type Policy } from './policy.ts';
import { loadSettings, type Settings } from './settings.ts';

type Context = BlockContext<Reader, Writer>;
type Asked = { from: Opened<Reader, Writer>; ref: number; asking: boolean };

export type OwnParts = {
  clock: Clock;
  config?: ConfigPaths;
  opened: ReadonlyMap<AnyBlock, Opened<Reader, Writer>>;
  stopped(): boolean;
  hasChat(): boolean;
  /** For a new operation of the guard. */
  source(block: AnyBlock): Source<Reader> | undefined;
  unfit(block: AnyBlock, settings: Settings): { message: string } | undefined;
  ask(
    block: AnyBlock,
    request: AskRequest,
    about: Parameters<Context['ask']>[1],
  ): Promise<AskUserResult | undefined>;
  /** The open questions. */
  open(): { actionId: string; proposal: { action: string } }[];
  tell(text: string): void;
  log(entry: LogEntry): boolean;
  requests(): number;
  limited: Context['limited'];
  /** So that the end of the gate process waits for it. */
  track(work: Promise<unknown>): void;
};

const FAILED = 'Something went wrong inside Inky, so nothing was done.';

export class OwnCalls {
  #parts: OwnParts;
  /** By action: the drafts that were asked about, and whose they are. */
  #drafts = new Map<string, Asked>();
  /** Those that were added or turned down, should a block not manage to drop its own. */
  #settled: Omit<Asked, 'asking'>[] = [];
  /** The blocks that are looking now. */
  #looking = new Set<AnyBlock>();
  /** Inky was stopped at `begin`, so nothing was asked. */
  #unasked = false;

  constructor(parts: OwnParts) {
    this.#parts = parts;
  }

  /**
   * Nothing if no block takes the message. Otherwise what to answer, which is empty if there is
   * nothing to add to a question.
   */
  typed(text: string): Promise<string> | undefined {
    const loaded = this.#parts.config && loadSettings(this.#parts.config.settingsPath);
    if (!loaded?.ok) return undefined;
    for (const [block, opened] of this.#parts.opened) {
      let found;
      try {
        found = opened.typed?.(text, loaded.settings);
      } catch {
        return Promise.resolve(FAILED);
      }
      if (!found) continue;
      if ('reply' in found) return Promise.resolve(found.reply);
      const done =
        'ask' in found
          ? this.#ask(block, found.ask)
          : this.#add(opened, found.draft, found.ref, loaded.settings);
      const answer = done.catch(() => FAILED);
      this.#parts.track(answer);
      return answer;
    }
    return undefined;
  }

  async #ask(block: AnyBlock, request: AskRequest): Promise<string> {
    const refused = this.#refusal();
    if (refused) return refused;
    const { action } = request.proposal;
    if (this.#parts.open().some(({ proposal }) => proposal.action === action)) {
      return 'That question is already open.';
    }
    const asked = await this.#parts.ask(block, request, {});
    return asked?.ok ? '' : 'The question could not be asked. Nothing was changed.';
  }

  async #add(
    from: Opened<Reader, Writer>,
    draft: Draft,
    ref: number,
    settings: Settings,
  ): Promise<string> {
    const refused = this.#refusal();
    if (refused) return refused;
    const [block, target] = [...this.#parts.opened].find(([, one]) => one.adds) ?? [];
    if (!block || !target) return 'Inky cannot add that: nothing takes it.';
    const unfit = this.#parts.unfit(block, settings);
    if (unfit) return `${unfit.message} Nothing was changed.`;
    const same = (one: Omit<Asked, 'asking'>) => one.from === from && one.ref === ref;
    if (this.#settled.some(same)) return 'That was already answered. Nothing was changed.';
    // Nothing is awaited from here until the draft is noted, so no second `add` gets in between.
    const open = new Set(this.#parts.open().map(({ actionId }) => actionId));
    if ([...this.#drafts].some(([id, one]) => same(one) && (one.asking || open.has(id)))) {
      return 'That question is already open.';
    }
    const context = this.#context(block, loadPolicyOf(this.#parts.config!), settings);
    // Before the call: the answer to the question may come before it returns.
    const noted = { from, ref, asking: true };
    this.#drafts.set(context.actionId, noted);
    let response: GateResponse;
    try {
      response = await target.adds!(draft, context);
    } finally {
      noted.asking = false;
    }
    if (response.status === 'pending_approval') return '';
    this.#drafts.delete(context.actionId);
    return response.status === 'ok' ? '' : response.message;
  }

  /** Why nothing is asked just now, if so. */
  #refusal(): string | undefined {
    if (this.#parts.stopped()) return 'Inky is stopped, so nothing was done. Send "start" first.';
    if (!loadPolicy(this.#parts.config!.policyPath).ok) {
      return 'The policy file is missing or invalid, so everything is refused.';
    }
    return undefined;
  }

  /** The user said "no", or the approved change may have been made. */
  settled(actionId: string, how: 'added' | 'declined'): void {
    const draft = this.#drafts.get(actionId);
    if (!draft) return;
    this.#drafts.delete(actionId);
    this.#settled.push(draft);
    try {
      draft.from.settled?.(draft.ref, how);
    } catch {
      // What the user was told stands: only the block's own list is behind.
    }
  }

  begin(): void {
    this.#unasked = this.#parts.stopped();
    if (!this.#parts.hasChat()) return;
    for (const [block, opened, context] of this.#wanting((one) => one.begin !== undefined)) {
      try {
        opened.begin!(context(block));
      } catch {
        // It takes nothing from the other blocks, or from the start.
      }
    }
  }

  /** After a "start": what a start of the program while stopped left unasked, once. */
  started(): void {
    if (this.#unasked) this.begin();
  }

  look(justOpened: boolean): void {
    for (const [block, opened, context] of this.#wanting((one) => one.look !== undefined)) {
      if (this.#looking.has(block)) continue;
      this.#looking.add(block);
      const looking = async () => opened.look!(justOpened, context(block));
      this.#parts.track(
        looking()
          .catch(() => {})
          .finally(() => this.#looking.delete(block)),
      );
    }
  }

  /** The blocks that `want` it, if the gate may call them now. */
  #wanting(want: (one: Opened<Reader, Writer>) => boolean) {
    const { config, opened } = this.#parts;
    const wanting = [...opened].filter(([, one]) => want(one));
    if (wanting.length === 0 || !config || this.#parts.stopped()) return [];
    const policy = loadPolicy(config.policyPath);
    const loaded = loadSettings(config.settingsPath);
    if (!policy.ok || !loaded.ok) return [];
    const context = (block: AnyBlock) => this.#context(block, policy.policy, loaded.settings);
    return wanting.map(([block, one]) => [block, one, context] as const);
  }

  /** As for a request, but with no conversation, and with no way to write. */
  #context(block: AnyBlock, policy: Policy, settings: Settings): Context {
    const parts = this.#parts;
    const actionId = randomUUID();
    return {
      clock: parts.clock,
      policy,
      settings,
      source: parts.source(block),
      actionId,
      log: (entry) => parts.log({ ...entry, actionId }),
      ask: (request, about) => {
        const asking = parts.ask(block, request, about);
        parts.track(asking.catch(() => {}));
        return asking;
      },
      tell: (text) => parts.tell(text),
      send: async () => ({
        status: 'refused',
        actionId,
        reason: 'internal_error',
        message: 'Nothing was changed.',
      }),
      stopped: () => parts.stopped(),
      requests: () => parts.requests(),
      take: () => ({ ok: false, limited: { why: 'count_unknown', limit: 0 } }),
      limited: parts.limited,
    };
  }
}

/** Only after `#refusal` found it valid; nothing is awaited between. */
function loadPolicyOf({ policyPath }: ConfigPaths): Policy {
  const loaded = loadPolicy(policyPath);
  if (!loaded.ok) throw new Error('the policy is invalid');
  return loaded.policy;
}
