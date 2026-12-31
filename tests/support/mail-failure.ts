// How a call of the mailbox or of the reader fails.

import { inspect } from 'node:util';
import { expect } from 'vitest';
import { MailError } from '../../src/mail/types.ts';

/** The kind and `sent` of a `MailError` that holds none of `secrets`. */
export async function mailFailure(
  call: Promise<unknown>,
  secrets: string[],
): Promise<[string, boolean]> {
  const error = await call.then(
    () => expect.fail('it succeeded'),
    (thrown: unknown) => thrown as MailError,
  );
  expect(error).toBeInstanceOf(MailError);
  expect(error).toMatchObject({ message: error.kind });
  expect(error.cause).toBeUndefined();
  const shown = inspect(error, { showHidden: true, depth: 9 });
  for (const secret of secrets) expect(shown).not.toContain(secret);
  return [error.kind, error.sent];
}
