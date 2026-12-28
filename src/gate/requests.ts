// Every operation the assistant is offered, with strict schemas (plan section 3.4): the common
// ones and those of the blocks. Nothing here decides whether one may run.

import { z } from 'zod';
import { id, OUTSIDE, type OperationRequest, type OperationSpec } from './block.ts';
import { BLOCKS, type AnyBlock } from './blocks/index.ts';

export type Operations = ReadonlyMap<string, OperationSpec>;

const GET_POLICY: OperationSpec = {
  fields: z.strictObject({}),
  description: 'Shows the policy: what Inky allows, asks the user about, or refuses.',
};
const UNDO: OperationSpec = {
  fields: z.strictObject({ actionId: id.optional() }),
  description: `Undoes the latest change Inky made, or the one with this action ID. The user may be asked first. ${OUTSIDE}`,
};

/** In the order they are listed: the common ones around those of the blocks. */
export const operationsOf = (blocks: readonly AnyBlock[]): Operations =>
  new Map([
    ['get_policy', GET_POLICY],
    ...blocks.flatMap((block) => [...block.operations]),
    ['undo', UNDO],
  ]);

const OPERATIONS = operationsOf(BLOCKS);

/** The fields of every operation of the listed blocks, by name. */
export const schemas = Object.fromEntries(
  [...OPERATIONS].map(([name, { fields }]) => [name, fields]),
);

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

export type ParseResult =
  | { ok: true; request: OperationRequest }
  | { ok: false; reason: 'unknown_action' | 'invalid_request' | 'internal_error' };

/** The name is checked before the arguments. Never throws: an error is a refusal (R1.7). */
export function parseRequest(name: string, args: unknown, operations = OPERATIONS): ParseResult {
  try {
    const operation = typeof name === 'string' ? operations.get(name) : undefined;
    if (!operation) return { ok: false, reason: 'unknown_action' };
    if (!isSmall(args)) return { ok: false, reason: 'invalid_request' };
    const parsed = operation.fields.safeParse(args);
    if (!parsed.success) return { ok: false, reason: 'invalid_request' };
    return { ok: true, request: { name, args: parsed.data } };
  } catch {
    return { ok: false, reason: 'internal_error' };
  }
}

const INVALID = 'The request is not valid.';

/** A reason in gate words for arguments that `parseRequest` found invalid. Never throws. */
export function whyInvalid(name: string, args: unknown, operations = OPERATIONS): string {
  try {
    if (!isSmall(args)) return INVALID;
    return operations.get(name)?.explain?.(args) ?? INVALID;
  } catch {
    return INVALID;
  }
}
