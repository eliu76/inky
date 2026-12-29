// What the questions about reminders say. Not built yet: there is nothing to ask, and each throws.

import type { Words } from '../../message.ts';

function notBuilt(): never {
  throw new Error('not built');
}

export const words: Words = {
  details: notBuilt,
  askedAgain: notBuilt,
  summary: notBuilt,
  tooLong: notBuilt,
};
