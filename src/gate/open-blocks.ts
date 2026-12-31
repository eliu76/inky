// Chooses and opens the blocks, once, when the gate is built. A block that is off or incomplete
// takes nothing from one that is on: no name, not the connection, not the undo.

import { z } from 'zod';
import type { OpenParts, Opened } from './block.ts';
import type { AnyBlock, Connection, Reader, Writer } from './blocks/index.ts';
import type { Settings } from './settings.ts';

const said = (text: unknown) => typeof text === 'string' && text.trim() !== '';
const list = (all: unknown) => Array.isArray(all) && all.every(said);
const fixed = (of: unknown) => of instanceof z.ZodObject && of.def.catchall instanceof z.ZodNever;
const isFunction = (one: unknown) => typeof one === 'function';
/** For a part that may be missing, but must not throw when it is read. */
const readable = (_part: unknown) => true;

export function openBlocks(
  listed: readonly AnyBlock[],
  how: {
    /** The names of the blocks that are on. Without it, all are. */
    on?: readonly string[];
    /** Those of the start. Without them, a block that must be switched on is off. */
    settings?: Settings;
    /** The names of operations that the gate has for itself. */
    own: readonly string[];
    connection?: Connection;
    parts(block: AnyBlock): OpenParts;
    say(line: string): void;
  },
) {
  const opened = new Map<AnyBlock, Opened<Reader, Writer>>();
  /** By operation of a block that is off or incomplete: the rule its refusal is logged with. */
  const refused = new Map<string, string>();
  const off: AnyBlock[] = [];
  const undoers = () => [...opened.values()].filter(({ undo }) => undo).length;
  for (const block of listed) {
    const others = [...opened.keys()];
    const names = [...how.own, ...others.flatMap(({ operations }) => [...operations.keys()])];
    const actions = others.flatMap((other) => other.actions);
    // In this order: the parts of R22 (1 to 6), whether it is on, and what only one block can have.
    // Part 4 needs no look: without an undo, the gate says so in each question.
    const checks: [part: string, passes: () => unknown][] = [
      ['name', () => said(block.name)],
      ['noun', () => said(block.noun)],
      ['operations', () => list([...block.operations.keys()])],
      ['operations', () => !names.some((name) => block.operations.has(name))],
      ['operations', () => [...block.operations.values()].every((of) => said(of.description))],
      ['operations', () => [...block.operations.values()].every((of) => fixed(of.fields))],
      ['actions', () => list(block.actions) && block.actions.length > 0],
      ['actions', () => !actions.some((action) => block.actions.includes(action))],
      ['actions', () => readsOnOwnLines(block)],
      ['daily', () => dailyOnOwnLines(block)],
      ['page', () => pageOnOwnLines(block)],
      ['words', () => [block.words.details, block.words.askedAgain].every(isFunction)],
      ['words', () => [block.words.summary, block.words.tooLong].every(isFunction)],
      ['data', () => said(block.data.reads) && said(block.data.keeps) && list(block.data.wants)],
      ['outsideText', () => list(block.outsideText)],
      ['connection', () => readable(block.connection)],
      ['refuses', () => readable(block.refuses)],
      ['misdirects', () => readable(block.misdirects)],
      ['off', () => how.on?.includes(block.name) !== false],
      ['off', () => !block.switchedOn || (how.settings && block.switchedOn(how.settings))],
      ['connection', () => !block.connection || !others.some((other) => other.connection)],
      ['connection', () => readable(how.connection && block.connection?.id(how.connection))],
      ['open', () => opened.set(block, block.open(how.parts(block)))],
      ['operations', () => block.operations.size > 0 || isFunction(opened.get(block)!.typed)],
      ['outbox', () => sendsOnOwnLines(block, opened.get(block)!)],
      // Beside another that can undo, it must say when its changes were made.
      ['undo', () => !opened.get(block)!.undo || opened.get(block)!.changed || undoers() <= 1],
    ];
    const failed = checks.find(([, passes]) => {
      try {
        return !passes();
      } catch {
        return true;
      }
    });
    if (!failed) continue;
    opened.delete(block);
    const [part] = failed;
    const rule = part === 'off' ? 'block_off' : `block_incomplete:${part}`;
    try {
      for (const name of block.operations.keys()) refused.set(name, rule);
    } catch {
      // Without its names, a call of one is refused as any unknown one.
    }
    if (part === 'off') {
      off.push(block);
      continue;
    }
    const name = part === 'name' ? 'without a name' : block.name;
    how.say(`The block ${name} is incomplete (${part}), so all it offers is refused.`);
  }
  return { opened, refused, off };
}

/** So is what the gate reads and sends for a block. */
const sendsOnOwnLines = ({ actions }: AnyBlock, { outbox, coming }: Opened<Reader, Writer>) =>
  [outbox, coming].every(
    (one) =>
      !one || [one.action, one.look?.reads ?? one.action].every((of) => actions.includes(of)),
  );

/** So is what is sent each day. */
const dailyOnOwnLines = ({ daily, actions }: AnyBlock) =>
  !daily || [daily.action, daily.reads].every((action) => actions.includes(action));

const pageOnOwnLines = ({ page, actions }: AnyBlock) =>
  !page?.today || actions.includes(page.today.reads);

/** A read is decided by one of the block's own policy lines, never by another's. */
const readsOnOwnLines = ({ operations, actions }: AnyBlock) =>
  [...operations].every(([name, { read, action = name }]) => !read || actions.includes(action));
