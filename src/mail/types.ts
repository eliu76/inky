export type Listed = { threadId: string; count: number; ids: string[] };
export type Mail = {
  id: string;
  at: number;
  subject: string;
  text: string;
  from: string;
  fromName: string;
};

/** The inbox only. */
export type MailBox = {
  list(sinceDate: string, page?: string): Promise<{ threads: Listed[]; next?: string }>;
  read(threadId: string): Promise<Mail[]>;
  close(): void;
};

export type Reader = {
  read(input: {
    subject: string;
    text: string;
    arrived: string;
    timeZone: string;
  }): Promise<unknown>;
  close(): void;
};

export type MailErrorKind =
  | 'unreachable'
  | 'auth_expired'
  | 'wrong_mailbox'
  | 'refused'
  | 'too_large'
  | 'needs_approval'
  | 'bad_reply';

/** `sent` is false only if the request certainly did not leave. */
export class MailError extends Error {
  readonly kind: MailErrorKind;
  readonly sent: boolean;

  constructor(kind: MailErrorKind, sent: boolean) {
    super(kind);
    this.name = 'MailError';
    this.kind = kind;
    this.sent = sent;
  }
}

export type MailService = {
  /** The mailbox it was made for. */
  readonly address: string;
  box: MailBox;
  reader: Reader;
  seal(plain: Buffer): Buffer;
  open(sealed: Buffer): Buffer;
};

/** What the reader is asked to answer. It comes from outside, so it is checked strictly. */
export type Answer = {
  findings: {
    kind: 'bill' | 'appointment' | 'booking' | 'event' | 'deadline';
    date: string | null;
    start: string | null;
    end: string | null;
    amount: string | null;
    currency: string | null;
    otherZone: boolean;
    words: string;
  }[];
};
