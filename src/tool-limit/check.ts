// One look: is the tool limit still in the code that was confirmed? Whatever cannot be told is
// "unknown", never "in place".

import { codeFingerprint, limitGone } from './fingerprint.ts';
import { readRecord } from './record.ts';
import type { Look, Lost, Unknown, Verdict } from './types.ts';

/** The fingerprint of the code in `folder` with the limit in it, or why there is none. */
export async function lookAtCode(
  folder: string,
): Promise<{ code: string } | Lost | 'code_unreadable'> {
  const found = await codeFingerprint(folder);
  // Before anything else: without the limit it is lost, whatever else changed or cannot be read.
  if (found ? !found.hasLimit : await limitGone(folder)) return 'code_no_limit';
  return found ? { code: found.code } : 'code_unreadable';
}

const unknown = (reason: Unknown): Verdict => ({ result: 'unknown', reason });

export function check({ recordPath }: { recordPath: string }): Look {
  return async () => {
    const record = readRecord(recordPath);
    if (record === 'missing') return unknown('not_confirmed');
    if (record === 'damaged') return unknown('record_damaged');
    const found = await lookAtCode(record.codeFolder);
    if (found === 'code_no_limit') return { result: 'lost', reason: found };
    if (found === 'code_unreadable') return unknown(found);
    return found.code === record.code ? { result: 'in_place' } : unknown('code_changed');
  };
}
