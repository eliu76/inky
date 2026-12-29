// R48.3: the public page in site/ holds no private data and no outside reference. With no script
// in it, its references are all that opening it can request (R47.4). Names and other private facts
// cannot be recognised: a person reads the files before each publication (R48.5).

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { parse } from 'yaml';

type Files = Record<string, string>;

const root = fileURLToPath(new URL('..', import.meta.url));

/** Every file at a path under the root, or the path itself if it is a file. */
function read(path: string): Files {
  const full = join(root, path);
  const found = statSync(full).isDirectory()
    ? readdirSync(full, { recursive: true, withFileTypes: true })
        .filter((entry) => !entry.isDirectory())
        .map((entry) => join(entry.parentPath, entry.name))
    : [full];
  return Object.fromEntries(found.map((f) => [relative(root, f), readFileSync(f, 'utf8')]));
}

const site = read('site');
const code: Files = Object.assign(
  {},
  ...['src', 'scripts', 'web', 'nanoclaw', 'package.json'].map(read),
);

const PUBLISHED = ['index.html', 'style.css', 'icon.svg'];
const LINK = '<a href="https://github.com/eliu76/inky">';
const NAMESPACE = 'xmlns="http://www.w3.org/2000/svg"';
/** Drawing data of a shape: long runs of letters and digits that are no key. */
const SHAPE = /\sd="\s*m[mlhvcsqtaz\d\s.,-]*"/gi;

const FORBIDDEN: Record<string, RegExp> = {
  'outside address': /[a-z][\w+.-]*:\/\/|\/\/[\w-]+\.\w|\b(?:mailto|tel|data):\S/i,
  'address without a scheme':
    /\bwww\.\w|(?:[\w-]+\.)+(?:[a-z]{2,}\/|(?:com|org|net|io|dev|app|ai|nz)\b)/i,
  'loads something else': /@import|image-set\(|http-equiv/i,
  script: /<script|javascript:|[\s/"']on[a-z]+\s*=/i,
  'form or button': /<(?:form|button|input|select|textarea)\b/i,
  'text outside the page text':
    /\s(?:alt|title|placeholder|label|aria-description|aria-label)\s*=|content\s*:(?!\s*(?:''|""))/i,
  'email address': /[\w.+-]+(?:@|%40)[\w-]+\.\w/,
  'phone number':
    /\+\d[\d ().-]{6,}\d|(?<![\d.])(?:(?:\(\d{2,4}\)|\d{2,4})[ .-]?\d{3,4}[ .-]\d{3,4}(?![\d.])|\d{3}-\d{4}\b|\d{7,})/,
  'network address':
    /(?:\d{1,3}\.){3}\d{1,3}|(?<![\w:])(?:[\da-f]{1,4}(?::[\da-f]{0,4}){2,7}|::1)(?![\w:])|\blocalhost\b|[\w-]+\.(?:local|lan|internal|ts\.net)\b/i,
  'shaped like a key': /-----BEGIN|(?=[\w+=-]*\d)(?=[\w+=-]*[a-z])[\w+=-]{20,}/i,
};

const REFERENCE =
  /(?:\b(?:href|src|srcset|poster|data|action|formaction|background|ping|cite|manifest)\s*=|url\()\s*(?:"([^"]*)"|'([^']*)'|([^\s>)]+))/gi;

/** What a file refers to, apart from places within the page. */
const references = (text: string) =>
  [...text.matchAll(REFERENCE)]
    .flatMap(([match, double, single, bare]) => {
      const value = double ?? single ?? bare ?? '';
      return /^srcset/i.test(match) ? value.trim().split(/\s*,\s*/) : [value];
    })
    .map((value) => value.trim().split(/\s/)[0]!)
    .filter((value) => !value.startsWith('#'));

/** Numeric character references are read as a browser reads them. */
const decoded = (text: string) =>
  text.replace(/&#(x[\da-f]+|\d+);?/gi, (_, n: string) => String.fromCodePoint(Number(`0${n}`)));

/** A path into site/, or its name as a text or in a command. `site` is also a plain word. */
const USES_SITE = /(?<![\w-])site\/|(?:['"`/]|\b(?:cp|mv|rsync|deploy|serve)\b.*\s)site(?![\w.-])/;

function problems(published: Files, inky: Files): string[] {
  const found = Object.entries(published).flatMap(([path, raw]) => {
    const name = path.replace(/^site\//, '');
    let text = decoded(raw).replaceAll(NAMESPACE, '').replace(SHAPE, '');
    if (name === 'index.html') text = text.replace(LINK, '');
    const rules = Object.keys(FORBIDDEN).filter((rule) => FORBIDDEN[rule]!.test(text));
    if (references(text).some((to) => !PUBLISHED.includes(to))) rules.push('outside reference');
    if (!PUBLISHED.includes(name)) rules.push('not on the list');
    return rules.map((rule) => `${path}: ${rule}`);
  });
  const size = Object.values(published).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  if (size > 200 * 1024) found.push('site: over 200 KB');
  for (const [path, text] of Object.entries(inky)) {
    if (USES_SITE.test(text)) {
      found.push(`${path}: refers to the public page`);
    }
  }
  return found;
}

/** All text of the page in order, with its title (R45.1, R46.2). */
const shown = (html: string) =>
  html
    .replace(/<!doctype[^>]*>|<!--[\s\S]*?-->|<[^>]*>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const APPROVED = [
  'Inky, a personal assistant behind a gate',
  'Inky',
  'A personal assistant you message from your phone, with a gate of fixed rules between it and your accounts. It is a private project for one person, not a service. You cannot sign up for it.',
  'Example: a made-up day. Nothing here is real, and this page is not connected to any Inky.',
  'Made-up day',
  'Inky is on',
  'Times are UTC',
  '08:31 Done Add an event',
  '08:47 Done Cancel an event You approved it.',
  '09:05 Refused An operation Inky does not have',
  'Now 09:12',
  'One thing needs your OK.',
  'Needs your OK',
  'Add an event with one guest, today at 15:30',
  'Asked 09:11',
  'Expires 09:26',
  "Read all details and answer in the chat with Inky's own bot.",
  'All day «Recycling goes out»',
  '11:30 «Water the plants» until 11:45',
  '14:00 «Design review» until 15:00',
  'How the gate works',
  'The assistant uses an AI model. The gate does not: it is ordinary code with fixed rules. It allows an action, asks first, or refuses. Anything not on its list is refused.',
  'Allowed: adding an event that only the user attends. After 20 changes within an hour, the gate asks about each further one.',
  'Needs an OK: inviting other people. An OK covers one exact action and expires after 15 minutes. No answer means no.',
  'Refused: phone calls and purchases. They are not built.',
  'Sending "stop" switches off every action at once.',
  'What is built',
  'The gate, with approvals, a log and "stop".',
  'Scheduling: finding free time, and adding, moving, cancelling and undoing events.',
  "A morning summary of the day's events, off until a time is set.",
  'A private page that shows the day, off until it is switched on. The example above follows its design.',
  'Reminders you ask for are built too, off until you switch them on.',
  'Inky can also tell you shortly before an event in your calendar starts, off until you switch it on.',
  'All of this has been tested with fake services only. It is not yet proven with real accounts.',
  'Planned, not built',
  'Later: calling businesses, buying things and answering calls.',
  'Ideas after that: help with films, restaurants, trips, meals and fitness.',
  'Named after the octopus who escaped his tank at a New Zealand aquarium in 2016. This one has a gate.',
  'Source code on GitHub',
].join(' ');

describe('the public page (R48.3)', () => {
  test('holds the listed files, and nothing that may not be published', () => {
    expect(Object.keys(site).sort()).toEqual(PUBLISHED.map((name) => `site/${name}`).sort());
    expect(problems(site, code)).toEqual([]);
  });

  test('shows exactly the approved texts', () => {
    expect(shown(site['site/index.html']!)).toBe(APPROVED);
  });

  // R48.4. Every value planted here is made up.
  test.each([
    ['not on the list', 'notes.txt', 'made up'],
    ['outside reference', 'index.html', '<img src="made-up.png">'],
    ['outside reference', 'index.html', '<img srcset="icon.svg 1x, made-up.png 2x">'],
    ['outside reference', 'index.html', LINK],
    ['outside reference', 'style.css', 'a { background: url(../made-up.png) }'],
    ['outside address', 'style.css', '/* https://made-up.invalid */'],
    ['outside address', 'index.html', '<!-- //made-up.invalid/a -->'],
    ['outside address', 'icon.svg', NAMESPACE.replace('xmlns', 'href')],
    ['address without a scheme', 'index.html', '<!-- made-up.example.com -->'],
    ['loads something else', 'style.css', "@import 'style.css';"],
    ['script', 'index.html', '<script></script>'],
    ['script', 'icon.svg', '<svg onload="madeUp()"/>'],
    ['form or button', 'index.html', '<button>'],
    ['text outside the page text', 'index.html', '<p title="made up">'],
    ['text outside the page text', 'style.css', "p::after { content: 'made up' }"],
    ['email address', 'index.html', '<!-- made-up@example.com -->'],
    ['email address', 'index.html', 'made-up&#64;example.com'],
    ['phone number', 'style.css', '/* +1 202 555 0100 */'],
    ['phone number', 'icon.svg', '<!-- (202) 555-0100 -->'],
    ['network address', 'index.html', '<!-- 192.0.2.1 -->'],
    ['network address', 'index.html', '<!-- 2001:db8::1 -->'],
    ['network address', 'style.css', '/* made-up.local */'],
    ['shaped like a key', 'index.html', `<!-- made-up-key-${'0'.repeat(20)} -->`],
  ])('notices %s in %s: %s', (rule, name, added) => {
    const path = `site/${name}`;
    const planted = { ...site, [path]: (site[path] ?? '') + added };
    expect(problems(planted, {})).toContain(`${path}: ${rule}`);
  });

  test('notices too many bytes, a changed word and a use of the page by Inky', () => {
    const large = { ...site, 'site/style.css': ' '.repeat(200 * 1024) };
    expect(problems(large, {})).toContain('site: over 200 KB');

    const changed = site['site/index.html']!.replace('not a service', 'now a service');
    expect(shown(changed)).not.toBe(APPROVED);

    for (const text of ["join(root, 'site')", '"cp -r site out"', "read('../site/index.html')"]) {
      expect(problems({}, { 'src/made-up.ts': text })).toEqual([
        'src/made-up.ts: refers to the public page',
      ]);
    }
  });
});

/** An action pinned to a commit. */
const pinned = (action: string) =>
  expect.stringMatching(new RegExp(`^actions/${action}@[0-9a-f]{40}$`));

// The whole workflow, so that no trigger, step, input, permission or secret is added unnoticed.
test('the only workflow publishes the listed files, from main and by hand', () => {
  const workflows = read('.github/workflows');
  const path = '.github/workflows/publish-page.yml';
  // Another workflow could publish too: whoever adds one has to look at this test.
  expect(Object.keys(workflows)).toEqual([path]);

  const listed = PUBLISHED.map((name) => `f:site/${name}`)
    .sort()
    .join(' ');
  expect(parse(workflows[path]!)).toEqual({
    name: 'Publish the public page',
    on: 'workflow_dispatch',
    permissions: {},
    concurrency: { group: 'pages', 'cancel-in-progress': false },
    jobs: {
      build: {
        if: "github.ref == 'refs/heads/main'",
        'runs-on': 'ubuntu-latest',
        permissions: { contents: 'read', pages: 'read' },
        steps: [
          { uses: pinned('checkout'), with: { 'persist-credentials': false } },
          {
            name: 'Stop unless site/ holds exactly the listed files',
            run: `test "$(find site -mindepth 1 -printf '%y:%p\\n' | LC_ALL=C sort | tr '\\n' ' ')" = "${listed} "`,
          },
          { uses: pinned('configure-pages') },
          { uses: pinned('upload-pages-artifact'), with: { path: 'site' } },
        ],
      },
      deploy: {
        needs: 'build',
        'runs-on': 'ubuntu-latest',
        permissions: { pages: 'write', 'id-token': 'write' },
        environment: { name: 'github-pages', url: '${{ steps.deployment.outputs.page_url }}' },
        steps: [{ id: 'deployment', uses: pinned('deploy-pages') }],
      },
    },
  });
});
