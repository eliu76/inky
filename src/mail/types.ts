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

export const MAIL_ERROR_KINDS = [
  'unreachable',
  'auth_expired',
  'wrong_mailbox',
  'refused',
  'too_large',
  'needs_approval',
  'bad_reply',
] as const;
export type MailErrorKind = (typeof MAIL_ERROR_KINDS)[number];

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

/** Locks what is kept on disk, and opens it again. */
export type Seal = { seal(plain: Buffer): Buffer; open(sealed: Buffer): Buffer };

export type MailService = Seal & {
  /** The mailbox it was made for. */
  readonly address: string;
  box: MailBox;
  reader: Reader;
};

/** Of a mail's subject and of its text, the characters that may go to the reader (R73.1). */
export const SENT_LENGTH = 10_000;

/** What the reader may find. */
export const FINDING_KINDS = ['bill', 'appointment', 'booking', 'event', 'deadline'] as const;
