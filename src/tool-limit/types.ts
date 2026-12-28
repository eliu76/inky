// What the check of NanoClaw's tool limit can find. A verdict carries only these fixed words:
// nothing that was read in NanoClaw, no path and no error text.

export type Lost = 'code_no_limit';
export type Unknown =
  'not_confirmed' | 'record_damaged' | 'code_changed' | 'code_unreadable' | 'timed_out';

export type Verdict =
  | { result: 'in_place' }
  | { result: 'lost'; reason: Lost }
  | { result: 'unknown'; reason: Unknown };

export type Look = () => Promise<Verdict>;

export const REASONS: Record<Lost | Unknown, string> = {
  code_no_limit: "The tool limit is not in NanoClaw's code.",
  not_confirmed: 'NanoClaw has not been confirmed as checked.',
  record_damaged: 'The record of the confirmed NanoClaw code is damaged or cannot be read.',
  code_changed: "NanoClaw's code has changed since it was confirmed.",
  code_unreadable: "NanoClaw's code cannot be read in full.",
  timed_out: "The look at NanoClaw's code took too long.",
};
