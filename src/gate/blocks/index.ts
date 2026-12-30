// The one list of blocks. To add one is to add it here.

import type { Block } from '../block.ts';
import { calendar } from './calendar/index.ts';
import { mail } from './mail/index.ts';
import { reminders } from './reminders/index.ts';

/** Each block has types of its own for its connection, which the gate only hands back to it. */
export type AnyBlock = Block<any, any, any>;

export const BLOCKS: readonly AnyBlock[] = [calendar, reminders, mail];

/**
 * What the one block with a connection connects to, reads through and writes through. Tests with
 * their own executor get these.
 */
export type { Connection, Reader, Writer } from './calendar/index.ts';
