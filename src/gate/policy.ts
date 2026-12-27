// Loading and checking policy.yaml (plan section 3.7). Anything doubtful makes the whole file
// invalid, and an invalid policy gives no rules at all (R2.4). Nothing is cached.

import { readFileSync } from 'node:fs';
import { isMap, isScalar, parseDocument, visit } from 'yaml';
import type { Decision } from '../types.ts';

export type Verdict = Decision['verdict'];
export type Rule = Verdict | Readonly<{ solo: Verdict; others: Verdict }>;
/** A Map, so that names such as `constructor` are never found unless the file lists them. */
export type Policy = Readonly<{
  actions: ReadonlyMap<string, Rule>;
  /** How many changes in any 60 minutes run without a code (R1A). */
  changesWithoutCodePerHour: number;
}>;

/** Reasons are fixed words: they are logged, so they never quote the file. */
export type PolicyError =
  | 'unreadable'
  | 'yaml_error'
  | 'alias'
  | 'bad_key'
  | 'bad_structure'
  | 'bad_version'
  | 'bad_rule'
  | 'bad_limit';

export type PolicyResult = { ok: true; policy: Policy } | { ok: false; reason: PolicyError };

class Invalid extends Error {
  readonly reason: PolicyError;

  constructor(reason: PolicyError) {
    super(reason);
    this.reason = reason;
  }
}

export function isVerdict(value: unknown): value is Verdict {
  return value === 'allow' || value === 'ask' || value === 'refuse';
}

function hasExactKeys(value: unknown, keys: string[]): value is Map<string, unknown> {
  return value instanceof Map && value.size === keys.length && keys.every((key) => value.has(key));
}

function toRule(value: unknown): Rule {
  if (isVerdict(value)) return value;
  if (hasExactKeys(value, ['solo', 'others'])) {
    const solo = value.get('solo');
    const others = value.get('others');
    if (isVerdict(solo) && isVerdict(others)) return Object.freeze({ solo, others });
  }
  throw new Invalid('bad_rule');
}

function toLimit(value: unknown): number {
  if (hasExactKeys(value, ['changes_without_code_per_hour'])) {
    const number = value.get('changes_without_code_per_hour');
    if (typeof number === 'number' && Number.isSafeInteger(number) && number >= 0) return number;
  }
  throw new Invalid('bad_limit');
}

function check(text: string): Policy {
  // Duplicate keys and second documents are errors; unknown tags are warnings.
  const document = parseDocument(text, { uniqueKeys: true, resolveKnownTags: false });
  if (document.errors.length > 0 || document.warnings.length > 0) throw new Invalid('yaml_error');

  visit(document, {
    Alias: () => {
      throw new Invalid('alias');
    },
    // Keys 1 and "1" are not duplicates to the parser but would name the same action.
    Pair: (_, pair) => {
      if (!isScalar(pair.key) || typeof pair.key.value !== 'string') throw new Invalid('bad_key');
    },
  });
  if (!isMap(document.contents)) throw new Invalid('bad_structure');

  const root: unknown = document.toJS({ mapAsMap: true });
  // `limits` is looked at last, so that a file without it still says what else is wrong with it.
  const keys = ['version', 'actions'];
  const all = root instanceof Map && root.has('limits') ? [...keys, 'limits'] : keys;
  if (!hasExactKeys(root, all)) throw new Invalid('bad_structure');
  if (root.get('version') !== 1) throw new Invalid('bad_version');

  const actions = root.get('actions');
  if (!(actions instanceof Map)) throw new Invalid('bad_structure');
  const rules = new Map([...actions].map(([name, value]) => [name as string, toRule(value)]));
  return Object.freeze({
    actions: rules,
    changesWithoutCodePerHour: toLimit(root.get('limits')),
  });
}

export function parsePolicy(text: string): PolicyResult {
  try {
    return { ok: true, policy: check(text) };
  } catch (error) {
    return { ok: false, reason: error instanceof Invalid ? error.reason : 'yaml_error' };
  }
}

export function loadPolicy(path: string): PolicyResult {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  return parsePolicy(text);
}
