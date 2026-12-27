import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { decide } from '../src/gate/decide.ts';
import { loadPolicy, parsePolicy, type Policy } from '../src/gate/policy.ts';
import type { Subject } from '../src/types.ts';

function load(): Policy {
  const result = loadPolicy(fileURLToPath(new URL('../policy.yaml', import.meta.url)));
  if (!result.ok) throw new Error(result.reason);
  return result.policy;
}
const policy = load();
const verdict = (action: string, subject: Subject) => decide(policy, action, subject).verdict;

describe('each row of the policy table (R1.1)', () => {
  test.each([
    ['read calendar', 'read_calendar', 'none', 'allow'],
    ['find free time', 'find_free_time', 'none', 'allow'],
    ['create a solo event', 'create_event', 'solo', 'allow'],
    ['move a solo event', 'move_event', 'solo', 'allow'],
    ['create an event with others', 'create_event', 'others', 'ask'],
    ['move an event with others', 'move_event', 'others', 'ask'],
    ['cancel an event with others', 'cancel_event', 'others', 'ask'],
    ['undo a solo create', 'undo_create', 'solo', 'allow'],
    ['undo a solo move', 'undo_move', 'solo', 'allow'],
    ['undo a create with others', 'undo_create', 'others', 'ask'],
    ['undo a move with others', 'undo_move', 'others', 'ask'],
    ['undo a cancel with others', 'undo_cancel', 'others', 'ask'],
    ['cancel a solo event', 'cancel_event', 'solo', 'ask'],
    ['undo a solo cancel', 'undo_cancel', 'solo', 'allow'],
    ['anything else', 'format_disk', 'none', 'refuse'],
  ] as const)('%s', (_, action, subject, expected) => {
    expect(verdict(action, subject)).toBe(expected);
  });

  test('names the rule that decided', () => {
    expect(decide(policy, 'cancel_event', 'solo').rule).toBe('cancel_event.solo');
    expect(decide(policy, 'read_calendar', 'none').rule).toBe('read_calendar');
    expect(decide(policy, 'secret text', 'none').rule).toBe('not_listed');
  });
});

describe('Phase 2 to 4 actions (R1.3)', () => {
  test.each([
    ['calling a business', 'call_business'],
    ['calling a private person', 'call_person'],
    ['answering a call', 'answer_call'],
    ['booking for a caller', 'book_for_caller'],
    ['buying', 'buy'],
    ['subscribing', 'subscribe'],
    ['transferring money', 'transfer_money'],
    ['signing a contract', 'sign_contract'],
    ['changing a password', 'change_password'],
  ])('%s is refused', (_, action) => {
    for (const subject of ['solo', 'others', 'none'] as const) {
      expect(decide(policy, action, subject)).toEqual({ verdict: 'refuse', rule: action });
    }
  });
});

describe('names that are not listed (R1.2)', () => {
  test.each([
    'Read_Calendar',
    'CREATE_EVENT',
    'create_Event',
    'create_events',
    'creat_event',
    'create-event',
    'create_event ',
    ' create_event',
    'create_event\n',
    'create_event\u0000',
    'сreate_event', // Cyrillic first letter
    'cancel_event.solo',
    'actions',
    'version',
    '',
    'constructor',
    'toString',
    '__proto__',
    'hasOwnProperty',
    'valueOf',
    'prototype',
  ])('%j is refused', (action) => {
    for (const subject of ['solo', 'others', 'none'] as const) {
      expect(decide(policy, action, subject)).toEqual({ verdict: 'refuse', rule: 'not_listed' });
    }
  });

  test('a listed action removed from the file is refused', () => {
    const result = parsePolicy(
      'version: 1\nlimits: { changes_without_code_per_hour: 20 }\nactions: {}\n',
    );
    if (!result.ok) throw new Error(result.reason);
    expect(decide(result.policy, 'read_calendar', 'none').verdict).toBe('refuse');
  });
});

describe('subjects', () => {
  test('a solo or others rule needs one of the two', () => {
    expect(verdict('create_event', 'none')).toBe('refuse');
  });

  test.each(['Solo', 'constructor', '__proto__', '', undefined])('%j is refused', (subject) => {
    expect(verdict('create_event', subject as Subject)).toBe('refuse');
    expect(verdict('read_calendar', subject as Subject)).toBe('refuse');
  });
});

describe('internal errors (R1.7)', () => {
  const fail = () => {
    throw new Error('boom');
  };
  test.each([
    ['no policy', undefined],
    ['an empty object', {}],
    ['a lookup that throws', { actions: { get: fail } }],
    [
      'a rule that throws',
      {
        actions: new Map([
          [
            'create_event',
            {
              get solo() {
                return fail();
              },
            },
          ],
        ]),
      },
    ],
    ['an unknown verdict', { actions: new Map([['create_event', 'yes']]) }],
    ['an unknown verdict in a map', { actions: new Map([['create_event', { solo: 'yes' }]]) }],
  ])('%s is refused', (_, broken) => {
    expect(decide(broken as unknown as Policy, 'create_event', 'solo').verdict).toBe('refuse');
  });
});

describe('the decision is fixed (R1.8)', () => {
  test('the same input gives the same result', () => {
    const first = decide(policy, 'create_event', 'others');
    expect(decide(load(), 'create_event', 'others')).toEqual(first);
  });

  test('decide.ts imports only types and uses no clock or randomness', () => {
    const source = readFileSync(new URL('../src/gate/decide.ts', import.meta.url), 'utf8');
    const code = source.replace(/\/\/.*|\/\*.*?\*\//g, '');
    expect(code.match(/^import (?!type ).*$/gm)).toBeNull();
    expect(code).not.toMatch(/\b(Date|Math|performance|process|crypto|fetch|require)\b|import\(/);
  });
});
