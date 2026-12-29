// For tests that run the gate: what a look finds where NanoClaw is as the user confirmed it.
// Only test code can give it to the gate.

import type { Look } from '../../src/tool-limit/types.ts';

export const inPlace: Look = async () => ({ result: 'in_place' });
