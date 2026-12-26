// The allow, ask or refuse decision (plan section 3.2). Pure: no clock, no model, no I/O (R1.8).

import type { Decision, Subject } from '../types.ts';
import type { Policy, Verdict } from './policy.ts';

const refuse = (rule: string): Decision => ({ verdict: 'refuse', rule });

const isVerdict = (value: unknown): value is Verdict =>
  value === 'allow' || value === 'ask' || value === 'refuse';

/** Refuses unless the policy clearly says otherwise. `rule` never repeats an unlisted name. */
export function decide(policy: Policy, action: string, subject: Subject): Decision {
  try {
    const rule = policy.actions.get(action);
    if (rule === undefined) return refuse('not_listed');
    if (subject !== 'solo' && subject !== 'others' && subject !== 'none') {
      return refuse('unknown_subject');
    }
    if (isVerdict(rule)) return { verdict: rule, rule: action };
    // A rule that depends on the subject says nothing about an action without one.
    if (subject === 'none') return refuse('no_subject');
    const verdict: unknown = rule[subject];
    return isVerdict(verdict)
      ? { verdict, rule: `${action}.${subject}` }
      : refuse('internal_error');
  } catch {
    return refuse('internal_error');
  }
}
