// Shared types (plan sections 3.1, 3.2 and 3.6).

export type Clock = { now(): Date; monotonicMs(): number };

export type OperationDef = { name: string; description: string; inputSchema: object };

export interface GateApi {
  handle(name: string, args: unknown, ctx: { conversation: string }): Promise<GateResponse>;
  listOperations(): OperationDef[];
}

export type Subject = 'solo' | 'others' | 'none';
export type Decision = { verdict: 'allow' | 'ask' | 'refuse'; rule: string };

export type Untrusted = {
  title: string;
  description: string;
  location: string;
  guestNames: string[];
};

export type EventView = {
  eventId: string;
  start: string;
  end: string;
  allDay: boolean;
  busy: boolean;
  solo: boolean;
  recurring: boolean;
  guestAddresses: string[];
  untrusted: Untrusted;
};

export type GateResponse =
  | { status: 'ok'; actionId: string; result: Record<string, unknown>; note?: string }
  | { status: 'pending_approval'; actionId: string; expiresAt: string; message: string }
  | { status: 'needs_input'; actionId: string; message: string }
  | { status: 'refused'; actionId: string; reason: Refusal; message: string }
  | { status: 'failed'; actionId: string; reason: Failure; message: string };

export type Refusal =
  | 'unknown_action'
  | 'invalid_request'
  | 'policy'
  | 'policy_invalid'
  | 'stopped'
  | 'log_unavailable'
  | 'recurring'
  | 'all_day'
  | 'wrong_calendar'
  | 'unsupported_event'
  | 'nothing_to_undo'
  | 'already_undone'
  | 'event_changed'
  | 'chat_unavailable'
  | 'cannot_restore'
  | 'too_many_open'
  | 'settings_invalid'
  | 'internal_error';

export type Failure =
  | 'unreachable'
  | 'auth_expired'
  | 'turned_down'
  | 'try_again'
  | 'too_large'
  | 'not_found'
  | 'conflict'
  | 'duplicate'
  | 'unknown_result'
  | 'stopped'
  | 'not_connected'
  | 'internal_error';

export type ChatMessage = {
  senderId: string;
  chatId: string;
  isPrivate: boolean;
  forwarded: boolean;
  edited: boolean;
  /**
   * Only what the sender typed in this message, never the message it replies to or quotes
   * (R4.4). A connection must mark a message that is itself a quotation as `forwarded`.
   */
  text: string;
  /** Milliseconds since the Unix epoch. */
  sentAt: number;
};

export interface ChatPort {
  send(text: string): Promise<void>;
  onMessage(handler: (message: ChatMessage) => Promise<void>): void;
}
