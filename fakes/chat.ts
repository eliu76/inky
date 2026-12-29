import type { ChatMessage, ChatPort, Clock } from '../src/types.ts';

/** Stands in for the gate's chat. Records what is sent and delivers made-up incoming messages. */
export class FakeChat implements ChatPort {
  /** Texts sent to the user, oldest first. */
  readonly sent: string[] = [];
  /** When true, `send` fails as if the chat service could not be reached. */
  offline = false;
  /** `not_sent`: `send` delivers nothing. `unknown`: it delivers, but no confirmation arrives. */
  fails?: 'not_sent' | 'unknown';

  readonly userId: string;
  readonly chatId: string;
  #clock: Clock;
  #handler?: (message: ChatMessage) => Promise<void>;

  constructor(options: { clock: Clock; userId?: string; chatId?: string }) {
    this.#clock = options.clock;
    this.userId = options.userId ?? '1000001';
    this.chatId = options.chatId ?? '1000001';
  }

  async send(text: string): Promise<void> {
    if (this.offline) throw new Error('fake chat: offline');
    if (this.fails === 'not_sent') {
      throw Object.assign(new Error('fake chat: refused'), { certainlyNotSent: true });
    }
    this.sent.push(text);
    if (this.fails === 'unknown') throw new Error('fake chat: no confirmation');
  }

  onMessage(handler: (message: ChatMessage) => Promise<void>): void {
    this.#handler = handler;
  }

  asUser(text: string): Promise<void> {
    return this.receive({ text });
  }

  /** Another account writing to the bot in its own private chat. */
  asOtherAccount(text: string): Promise<void> {
    return this.receive({ text, senderId: '2000002', chatId: '2000002' });
  }

  /** The user forwarding someone's text into their own chat. */
  forwarded(text: string): Promise<void> {
    return this.receive({ text, forwarded: true });
  }

  /** The user editing an earlier message. */
  edited(text: string): Promise<void> {
    return this.receive({ text, edited: true });
  }

  /** The user writing in a group chat. */
  group(text: string): Promise<void> {
    return this.receive({ text, chatId: '-3000003', isPrivate: false });
  }

  /** Delivers a message; unnamed fields are those of a plain message from the user. */
  async receive(message: Partial<ChatMessage> & { text: string }): Promise<void> {
    // Failing here stops a test from passing only because nothing was listening.
    if (!this.#handler) throw new Error('fake chat: no message handler registered');
    await this.#handler({
      senderId: this.userId,
      chatId: this.chatId,
      isPrivate: true,
      forwarded: false,
      edited: false,
      sentAt: this.#clock.now().getTime(),
      ...message,
    });
  }
}
