// One look: is the tool limit still in the code that was confirmed? Whatever cannot be told is
// "unknown", never "in place".

import { codeFingerprint, limitGone } from './fingerprint.ts';
import { readRecord } from './record.ts';
import type { Look, Unknown, Verdict } from './types.ts';

const unknown = (reason: Unknown): Verdict => ({ result: 'unknown', reason });

export function check({ recordPath }: { recordPath: string }): Look {
  return async () => {
    const record = readRecord(recordPath);
    if (record === 'missing') return unknown('not_confirmed');
    if (record === 'damaged') return unknown('record_damaged');
    const found = await codeFingerprint(record.codeFolder);
    // Before anything else: without the limit it is lost, whatever else changed or cannot be read.
    if (found ? !found.hasLimit : await limitGone(record.codeFolder)) {
      return { result: 'lost', reason: 'code_no_limit' };
    }
    if (!found) return unknown('code_unreadable');
    return found.code === record.code ? { result: 'in_place' } : unknown('code_changed');
  };
}
