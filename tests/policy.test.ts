import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';
import { loadPolicy, parsePolicy } from '../src/gate/policy.ts';

const shippedPath = fileURLToPath(new URL('../policy.yaml', import.meta.url));
const shipped = readFileSync(shippedPath, 'utf8');
const dir = mkdtempSync(join(tmpdir(), 'inky-policy-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Written out by hand: loosening, adding or removing any line of policy.yaml must fail here.
const expected = {
  read_calendar: 'allow',
  find_free_time: 'allow',
  send_summary: 'allow',
  send_event_reminder: 'allow',
  list_reminders: 'allow',
  set_reminder: 'allow',
  change_reminder: 'allow',
  delete_reminder: 'allow',
  undo_reminder: 'allow',
  send_reminder: 'allow',
  read_email: 'allow',
  send_email_to_reader: 'allow',
  add_event_from_email: 'ask',
  create_event: { solo: 'allow', others: 'ask' },
  move_event: { solo: 'allow', others: 'ask' },
  cancel_event: { solo: 'ask', others: 'ask' },
  undo_create: { solo: 'allow', others: 'ask' },
  undo_move: { solo: 'allow', others: 'ask' },
  undo_cancel: { solo: 'allow', others: 'ask' },
  call_business: 'refuse',
  call_person: 'refuse',
  answer_call: 'refuse',
  book_for_caller: 'refuse',
  buy: 'refuse',
  subscribe: 'refuse',
  transfer_money: 'refuse',
  sign_contract: 'refuse',
  change_password: 'refuse',
};

const withActions = (actions: string) => `version: 1\nactions:\n${actions}\n`;
const LIMITS = 'limits: { changes_without_code_per_hour: 20 }';
const withLimits = (limits: string) => shipped.replace(LIMITS, limits);

describe('the shipped policy (R2.1)', () => {
  test('is exactly the approved table', () => {
    const result = loadPolicy(shippedPath);
    if (!result.ok) throw new Error(result.reason);
    expect(Object.fromEntries(result.policy.actions)).toEqual(expected);
    expect(result.policy.changesWithoutCodePerHour).toBe(20);
  });

  test('is read again on every load', () => {
    const path = join(dir, 'changing.yaml');
    writeFileSync(path, shipped);
    expect(loadPolicy(path).ok).toBe(true);
    writeFileSync(path, 'nonsense: [');
    expect(loadPolicy(path)).toEqual({ ok: false, reason: 'yaml_error' });
  });
});

describe('an invalid policy gives no rules (R2.4)', () => {
  test('missing file', () => {
    expect(loadPolicy(join(dir, 'absent.yaml'))).toEqual({ ok: false, reason: 'unreadable' });
  });

  test('a folder in place of the file', () => {
    expect(loadPolicy(dir)).toEqual({ ok: false, reason: 'unreadable' });
  });

  // The superuser can read any file, so this cannot be set up as root.
  test.skipIf(process.getuid?.() === 0)('a file without read permission', () => {
    const path = join(dir, 'locked.yaml');
    writeFileSync(path, shipped);
    chmodSync(path, 0o000);
    expect(loadPolicy(path)).toEqual({ ok: false, reason: 'unreadable' });
  });

  test.each([
    ['empty file', '', 'bad_structure'],
    ['only a comment', '# nothing\n', 'bad_structure'],
    ['syntax error', 'version: 1\nactions: {', 'yaml_error'],
    ['two documents', `${shipped}---\nversion: 1\n`, 'yaml_error'],
    ['unknown tag', withActions('  buy: !yes allow'), 'yaml_error'],
    ['set tag', 'version: 1\nactions: !!set {buy}', 'yaml_error'],
    ['duplicate action', `${shipped}  buy: allow\n`, 'yaml_error'],
    ['duplicate quoted action', `${shipped}  "buy": allow\n`, 'yaml_error'],
    ['duplicate top key', `${shipped}version: 1\n`, 'yaml_error'],
    [
      'duplicate solo',
      withActions('  move_event: {solo: ask, solo: allow, others: ask}'),
      'yaml_error',
    ],
    ['alias', withActions('  buy: &v refuse\n  subscribe: *v'), 'alias'],
    ['alias of a map', withActions('  a: &m {solo: ask, others: ask}\n  b: *m'), 'alias'],
    ['merge of an alias', withActions('  a: &m {solo: ask, others: ask}\n  b: {<<: *m}'), 'alias'],
    ['number as a key', withActions('  1: allow\n  "1": refuse'), 'bad_key'],
    ['map as a key', withActions('  ? {a: b}\n  : allow'), 'bad_key'],
    ['unknown top key', `${shipped}default: allow\n`, 'bad_structure'],
    ['__proto__ top key', `${shipped}__proto__: {}\n`, 'bad_structure'],
    ['no version', 'actions:\n  buy: refuse\n', 'bad_structure'],
    ['no actions', 'version: 1\n', 'bad_structure'],
    ['empty actions', 'version: 1\nactions:\n', 'bad_structure'],
    ['actions as a list', 'version: 1\nactions: [buy]\n', 'bad_structure'],
    ['a list at the top', '- version: 1\n', 'bad_structure'],
    ['a word at the top', 'allow\n', 'bad_structure'],
    ['unknown version', 'version: 2\nactions: {}\n', 'bad_version'],
    ['version as text', 'version: "1"\nactions: {}\n', 'bad_version'],
    ['unknown value', withActions('  buy: maybe'), 'bad_rule'],
    ['value in capitals', withActions('  buy: Allow'), 'bad_rule'],
    ['true as a value', withActions('  buy: true'), 'bad_rule'],
    ['no value', withActions('  buy:'), 'bad_rule'],
    ['a list as a value', withActions('  buy: [allow]'), 'bad_rule'],
    ['map without others', withActions('  buy: {solo: allow}'), 'bad_rule'],
    ['map without solo', withActions('  buy: {others: allow}'), 'bad_rule'],
    ['map with an extra key', withActions('  buy: {solo: ask, others: ask, x: ask}'), 'bad_rule'],
    ['map with a wrong key', withActions('  buy: {solo: ask, other: ask}'), 'bad_rule'],
    ['map with an unknown value', withActions('  buy: {solo: ask, others: yes}'), 'bad_rule'],
    ['unknown value under solo', withActions('  buy: {solo: yes, others: ask}'), 'bad_rule'],
    ['one bad line among good ones', `${shipped}  extra: sometimes\n`, 'bad_rule'],
  ])('%s', (_, text, reason) => {
    const path = join(dir, 'invalid.yaml');
    writeFileSync(path, text);
    expect(loadPolicy(path)).toEqual({ ok: false, reason });
  });

  // The number is required, a whole number from 0 up, and alone under `limits` (R1A.9).
  const per = (value: string) => withLimits(`limits: { changes_without_code_per_hour: ${value} }`);
  test.each([
    ['no limits', withLimits('')],
    ['empty limits', withLimits('limits: {}')],
    ['limits with no value', withLimits('limits:')],
    ['limits as a number', withLimits('limits: 20')],
    ['limits as a list', withLimits('limits: [20]')],
    ['a negative number', per('-1')],
    ['a fraction', per('1.5')],
    ['text', per('"20"')],
    ['a word', per('many')],
    ['true', per('true')],
    ['no number', per('')],
    ['infinity', per('.inf')],
    ['not a number', per('.nan')],
    ['too large to count', per('1e300')],
    ['an unknown key beside it', per('20, per_day: 5')],
    ['an unknown key alone', withLimits('limits: { per_day: 5 }')],
  ])('a policy with %s', (_, text) => {
    expect(parsePolicy(text)).toEqual({ ok: false, reason: 'bad_limit' });
  });

  test('limits given twice', () => {
    expect(parsePolicy(`${LIMITS}\n${shipped}`)).toEqual({ ok: false, reason: 'yaml_error' });
  });

  test.each([0, 1, 1000])('%i is a valid limit', (value) => {
    const result = parsePolicy(per(`${value}`));
    expect(result).toMatchObject({ ok: true, policy: { changesWithoutCodePerHour: value } });
  });

  test('something that is not text is refused, not thrown', () => {
    expect(parsePolicy(undefined as unknown as string).ok).toBe(false);
  });
});
