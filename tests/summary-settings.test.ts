import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { parseSettings } from '../src/gate/settings.ts';

const example = readFileSync(
  new URL('../config.example/settings.example.yaml', import.meta.url),
  'utf8',
);
const at = (time: string) => parseSettings(`${example}summaryTime: ${time}\n`);

test('without a summary time the settings are valid and the summary is off', () => {
  const result = parseSettings(example);
  expect(result).toMatchObject({ ok: true });
  expect(result).not.toHaveProperty('settings.summaryTime');
});

test('the first and the last allowed minute are accepted', () => {
  for (const time of ['07:00', '20:59']) {
    expect(at(`'${time}'`)).toMatchObject({ ok: true, settings: { summaryTime: time } });
  }
});

test('any other summary time is named as the cause', () => {
  for (const time of ["'06:59'", "'21:00'", "'7:30'", 'null']) {
    expect(at(time), time).toEqual({ ok: false, reason: 'bad_summary_time' });
  }
});

test('a second fault is a fault of structure', () => {
  expect(at("'06:59'\nextra: 1")).toEqual({ ok: false, reason: 'bad_structure' });
});
