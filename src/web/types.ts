// What the gate gives the web page, as data (plan section 14.3). The gate takes only types from here.

export type Part<T> = { ok: true; value: T } | { ok: false; say: string }; // `say`: a fixed sentence
export type Question = { what: string; asked: string; expires: string; expiresMs: number };
export type DayEvent = {
  group: 'all_day' | 'timed' | 'unclear';
  fromMs: number;
  toMs: number;
  when: string;
  title: string;
  place: string;
}; // title and place as summary.ts writes them, « » and "(shortened)"
export type Day =
  | { kind: 'loading' }
  | { kind: 'none'; say: string }
  | { kind: 'read'; readAt: string; events: DayEvent[]; more: number; empty: string };
export type Outcome =
  | 'done'
  | 'waiting'
  | 'refused'
  | 'failed'
  | 'unknown'
  | 'no_result'
  | 'declined'
  | 'expired'
  | 'closed'
  | 'not_understood'
  | 'stop'
  | 'start';
export type Row = {
  ms: number;
  time: string;
  date?: string;
  outcome: Outcome;
  label: string;
  what: string;
  note: string;
  count: number;
};
export type View = {
  now: number;
  timeZone: string;
  date: string;
  utcNote: boolean;
  state: { on: boolean; warnings: string[] };
  questions: Part<{ list: Question[]; none: string }>;
  day: Day;
  actions: Part<{ rows: Row[]; older: boolean; damaged: number }>;
  tabs: { title: string; lines: string[] | null }[]; // from blocks only; null: "could not be read"
  off?: string[]; // the tab titles of blocks that are switched off
};
export type PageApi = Readonly<{ view(opened: boolean): View }>; // synchronous, never waits, never throws
