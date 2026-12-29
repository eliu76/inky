// The confirm command (R35.4): on the user's word that step 8 of the guide passed, records the code
// that is in NanoClaw now. Anything else records nothing, so the old record stays.

import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Clock } from '../types.ts';
import { lookAtCode } from './check.ts';
import { writeRecord } from './record.ts';
import { REASONS } from './types.ts';

const QUESTION =
  'Did every check of step 8 in docs/setup.md pass with this NanoClaw? Type "yes" to record it: ';
const why = (found: 'code_no_limit' | 'code_unreadable') =>
  found === 'code_no_limit'
    ? `${REASONS.code_no_limit} Put Inky's patch back (step 7 of docs/setup.md), do step 8, then run this command again.`
    : `${REASONS.code_unreadable} Check that this is NanoClaw's folder and that you can read all of it. For another folder: pnpm run confirm -- FOLDER`;

async function look(nanoclaw: string) {
  let codeFolder = join(nanoclaw, 'container/agent-runner/src');
  try {
    codeFolder = realpathSync(codeFolder);
  } catch {
    // The look says that it cannot be read.
  }
  return { codeFolder, found: await lookAtCode(codeFolder) };
}

/** True if it was recorded. `ask` rejects if there is nobody to ask. */
export async function confirm(parts: {
  nanoclaw: string;
  recordPath: string;
  clock: Clock;
  ask(question: string): Promise<string>;
  say(line: string): void;
}): Promise<boolean> {
  const { recordPath, clock, ask, say } = parts;
  const nanoclaw = resolve(parts.nanoclaw);
  const refuse = (why: string) => {
    say(`Nothing was recorded. ${why}`);
    return false;
  };

  say(`NanoClaw's folder: ${nanoclaw}`);
  const shown = await look(nanoclaw);
  if (typeof shown.found === 'string') return refuse(why(shown.found));
  say(`The assistant's code in it: ${shown.codeFolder}`);

  let answer: string;
  try {
    answer = await ask(QUESTION);
  } catch {
    return refuse('The answer has to be typed: run this command yourself in a terminal window.');
  }
  if (answer.trim() !== 'yes') return refuse('The answer was not "yes".');

  const { codeFolder, found } = await look(nanoclaw);
  if (typeof found === 'string') return refuse(why(found));
  if (codeFolder !== shown.codeFolder || found.code !== shown.found.code) {
    return refuse(
      "NanoClaw's code changed while I waited for your answer. Do step 8 again, then run this command again.",
    );
  }
  try {
    const confirmedAt = clock.now().toISOString();
    writeRecord(recordPath, { version: 1, codeFolder, code: found.code, confirmedAt });
  } catch (error) {
    // Not `refuse`: a failure after the file was put in place leaves the new record there.
    const { code } = error as NodeJS.ErrnoException;
    say(`The record may not be saved (${code}). Run this command again.`);
    return false;
  }
  say('Recorded: Inky takes this code as checked.');
  return true;
}
