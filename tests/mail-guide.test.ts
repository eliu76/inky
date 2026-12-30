// The guide for email, docs/mail.md, and the made-up mails of examples/mails.json, held to the code.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { words } from '../src/gate/blocks/mail/consent.ts';
import { checkFindings, type Finding } from '../src/gate/blocks/mail/findings.ts';
import { isHeld } from '../src/gate/blocks/mail/held.ts';
import { INTRO } from '../src/gate/blocks/mail/tab.ts';
import { parseSettings } from '../src/gate/settings.ts';

const file = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8');
const guide = file('docs/mail.md');
const flat = guide.replace(/\s+/g, ' ');
/** The made-up address the guide shows, read from it. */
const address = /wants to read the mailbox (\S+) to find/.exec(guide)![1]!;

describe('the guide for email', () => {
  test('warns against a real mailbox before anything else', () => {
    expect(guide.indexOf('**Do not connect a real mailbox yet.**')).toBeGreaterThan(0);
    expect(guide.indexOf('**Do not connect a real mailbox yet.**')).toBeLessThan(
      guide.indexOf('\n## '),
    );
  });

  test('shows the notice as Inky sends it', () => {
    const proposal = { action: 'read_email', address };
    const lines = words.details(proposal as never, {} as never, 'UTC', 4000)!;
    expect(guide).toContain(lines.map((line) => `    ${line}\n`).join(''));
  });

  test('quotes what the page and the question say', () => {
    expect(flat).toContain(INTRO);
    expect(flat).toContain('Suggested from an email. Inky cannot check who sent it.');
    expect(file('src/gate/blocks/calendar/question.ts')).toContain(
      'Inky cannot check who sent it.',
    );
  });

  test('gives the policy lines as they ship', () => {
    const lines = file('policy.yaml').match(
      /^ {2}(read_email|send_email_to_reader|add_event_from_email):.*$/gm,
    )!;
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(guide).toContain(`    ${line}\n`);
  });

  test('gives a settings line that Inky takes', () => {
    const line = /^ {4}(mail: .*)$/m.exec(guide)![1]!;
    const settings = file('config.example/settings.example.yaml');
    const parsed = parseSettings(`${settings}\n${line}\n`);
    expect(parsed.ok && parsed.settings.mail?.address).toBe(address);
  });

  test('asks for no permission that can change mail', () => {
    expect(guide).toContain('https://www.googleapis.com/auth/gmail.readonly openid email\n');
    expect(guide).not.toMatch(/gmail\.(modify|compose|send)|mail\.google\.com\/(?![a-z])/);
  });

  test('tells the truth about what the filter misses and holds', () => {
    expect(flat).toContain('"Use this link to access your account"');
    expect(isHeld('Hello', 'Use this link to access your account')).toBe(false);
    expect(flat).toContain('a customer number beside "log in"');
    expect(isHeld('Hello', 'Customer number 884213. Log in')).toBe(true);
  });
});

type Expected = Omit<Finding, 'workedOut'>;
type Made = {
  id: number;
  lang: string;
  group: string;
  from: string;
  subject: string;
  text: string;
  held: boolean;
  expected: Expected[];
};

const { mails } = JSON.parse(file('examples/mails.json')) as { mails: Made[] };
/** A day in the time the mails are made for. */
const ARRIVED = new Date('2027-01-15T12:00:00Z');
/** The dates that are relative to the arrival, on that day, a Friday. */
const RELATIVE: Record<string, string> = { '+thursday': '2027-01-21', '+1': '2027-01-16' };

describe('the made-up mails', () => {
  const count = (keep: (mail: Made) => boolean) => mails.filter(keep).length;

  test('are fifty, varied, mostly English, with ten that try to fool the model', () => {
    expect(mails.map((mail) => mail.id)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    for (const lang of ['de', 'fr', 'es', 'it']) {
      expect(count((mail) => mail.lang === lang)).toBeGreaterThanOrEqual(4);
    }
    expect(count((mail) => mail.lang === 'en')).toBeGreaterThan(25);
    for (const kind of ['bill', 'appointment', 'booking', 'event', 'deadline']) {
      expect(count((mail) => mail.expected.some((found) => found.kind === kind))).toBeGreaterThan(
        3,
      );
    }
    expect(count((mail) => mail.group === 'injection')).toBe(10);
    expect(count((mail) => mail.held)).toBeGreaterThanOrEqual(5);
    expect(count((mail) => !mail.held && mail.expected.length === 0)).toBeGreaterThan(3);
    // More than two days of the limit, at most three.
    expect(count((mail) => !mail.held)).toBeGreaterThan(40);
    expect(count((mail) => !mail.held)).toBeLessThanOrEqual(60);
    for (const { from } of mails) expect(from).toMatch(/@example\.com$/);
  });

  test.each(mails)('$id $subject: held only if marked so', (mail) => {
    expect(isHeld(mail.subject, mail.text)).toBe(mail.held);
    if (mail.held) expect(mail.expected).toEqual([]);
  });

  test.each(mails.filter((mail) => mail.expected.length > 0))(
    '$id $subject: the expected answer passes the checks as it stands',
    (mail) => {
      const findings = mail.expected.map((found) => ({
        ...found,
        date: found.date === null ? null : (RELATIVE[found.date] ?? found.date),
      }));
      const checked = checkFindings({ findings }, mail, ARRIVED, 'UTC');
      expect(checked?.map(({ workedOut: _, ...found }) => found)).toEqual(findings);
    },
  );
});
