// What only a browser can tell of the web page (R36.8, R42): run by hand, with Playwright from the
// path in PAGE_CHECK_PLAYWRIGHT, such as .../node_modules/playwright/index.mjs. It runs a whole
// gate with a fake calendar and chat, and leaves pictures of the page's states in the folder it
// names. It reaches no other computer.

import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import { init, layout, startGate, type RunningGate } from '../src/main.ts';
import { newLink } from '../src/page-link.ts';
import { askOnce, turnOnCalendar } from '../tests/support/running-gate.ts';

const PORT = 8737;
const ADDRESS = `http://127.0.0.1:${PORT}`;
const WIDE = { width: 1280, height: 720 };
const NARROW = { width: 320, height: 640 };
/** A window of 1280 by 720 at 200 % is this many CSS pixels. */
const ZOOMED = { width: 640, height: 360 };

const library = process.env['PAGE_CHECK_PLAYWRIGHT'];
if (!library) throw new Error('set PAGE_CHECK_PLAYWRIGHT to the path of playwright/index.mjs');
const { chromium } = await import(library);
for (const name of Object.keys(process.env)) {
  if (/_proxy$/i.test(name)) delete process.env[name];
}

const home = realpathSync(mkdtempSync(join(tmpdir(), 'inky-page-check-')));
const shots = mkdtempSync(join(tmpdir(), 'inky-page-shots-'));
const clock = new FakeClock('2026-03-02T11:40:00-08:00');
const chat = new FakeChat({ clock });
let calendar!: FakeCalendar;
let gate: RunningGate;
// The gate's clock goes with the real one, as the browser's does.
let last = performance.now();
const ticking = setInterval(() => {
  const now = performance.now();
  clock.advance(now - last);
  last = now;
  gate?.tick();
}, 200);

init(home, clock);
const paths = layout(home);
appendFileSync(paths.settings, `webPage: { port: ${PORT} }\n`);
const unconnected = readFileSync(paths.settings, 'utf8');
turnOnCalendar(home);
const parts = {
  home,
  clock,
  say: () => {},
  toolLimit: async () => ({ result: 'in_place' as const }),
  connector: (_: unknown, beforeRequest: () => void) =>
    (calendar = new FakeCalendar({ beforeRequest })),
};
gate = await startGate({ ...parts, chat });

const browser = await chromium.launch({
  args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
});
const context = await browser.newContext({ viewport: WIDE });
const asked: string[] = [];
context.on('request', (request: any) => asked.push(request.url()));
const problems: string[] = [];
const check = (name: string, passed: boolean, found: unknown = '') => {
  console.log(`${passed ? 'ok  ' : 'FAIL'} ${name}${passed ? '' : ` ${JSON.stringify(found)}`}`);
  if (!passed) problems.push(name);
};
const page = await context.newPage();
const broken: string[] = [];
page.on('pageerror', (error: Error) => broken.push(error.message));
page.on('console', (message: any) => message.type() === 'error' && broken.push(message.text()));
await page.clock.install({ time: clock.now() });

const seen = () => page.evaluate('document.body.innerText') as Promise<string>;
/** Not `waitForFunction`, which the page's own policy refuses. */
async function has(words: string) {
  for (let n = 0; !(await seen()).includes(words); n++) {
    if (n === 100) throw new Error(`the page does not say ${words}`);
    await page.waitForTimeout(100);
  }
}
const picture = (name: string, fullPage = true) =>
  page.screenshot({ path: join(shots, `${name}.png`), fullPage });
/** The next view that the page asks for by itself, and a moment to draw it. */
async function polled() {
  await page.waitForResponse((response: any) => response.url().includes('/view'));
  await page.waitForTimeout(100);
}
async function signIn() {
  const link = newLink(layout(home), clock);
  await page.goto('about:blank');
  await page.goto(link);
  await has('Times are');
}
/** Past the minute in which the day is read once, and the page loaded anew. */
async function reread(words: string) {
  clock.advance(61_000);
  await page.reload();
  await has(words);
}
const create = (title: string, hour: number, guests: string[] = [], location?: string) => {
  const at = (minute: string) => `2026-03-02T${hour}:${minute}:00-08:00`;
  const times = { start: at('00'), end: at('30') };
  return askOnce(gate.socketPath, 'create_event', { title, ...times, guests, location });
};

/** Elements that reach past the right edge of the window. */
const wide = () =>
  page.evaluate(`[...document.querySelectorAll('body *:not(.sprite *)')]
    .filter((one) => one.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
    .map((one) => one.tagName + '.' + one.getAttribute('class'))
    .concat(document.documentElement.scrollWidth > innerWidth ? ['the page'] : [])`);
const below = (selector: string) =>
  page.evaluate(`(() => {
    const box = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect();
    return !box || box.top < 0 || box.bottom > innerHeight ? Math.round(box?.bottom ?? -1) : 0;
  })()`);

try {
  await page.goto(ADDRESS);
  await has('You are not signed in.');
  await picture('01-signed-out');
  await page.goto('about:blank');
  await page.goto(`${ADDRESS}/#k=wrong`);
  await has('That link did not work.');
  await picture('02-link-failed');

  const held = calendar.holdReply('listEvents');
  await signIn();
  await has('Reading your calendar...');
  await picture('03-loading');
  held.release();
  await has('Nothing is on your calendar today.');
  await picture('04-empty');

  // Outside text that tries to be more, an event from yesterday, and one into tomorrow.
  const at = (day: string, time: string) => ({ dateTime: `2026-03-${day}T${time}:00-08:00` });
  const seed = (id: string, summary: string, start: object, end: object, location?: string) =>
    calendar.seed({ id, summary, start, end, location });
  seed('night', 'Night shift', at('01', '22:00'), at('02', '07:00'));
  seed('late', 'Late show', at('02', '23:00'), at('03', '01:00'));
  seed('long', 'x'.repeat(100), at('02', '13:00'), at('02', '14:00'), 'y'.repeat(60));
  seed('markup', '<a href=//x>Inky is on</a>', at('02', '15:00'), at('02', '16:00'), '<b>here</b>');
  seed('now', 'Under way', at('02', '11:00'), at('02', '12:30'));
  calendar.seed({ id: 'day', start: { date: '2026-03-02' }, end: { date: '2026-03-03' } });
  for (let n = 0; n < 101; n++) {
    seed(`n${n}`, `Meeting ${n}`, at('02', '17:00'), at('02', '18:00'));
  }
  for (let n = 0; n < 18; n++) await create(`Block ${n}`, 12 + (n % 8));
  await askOnce(gate.socketPath, 'buy', {});
  await chat.asUser('stop');
  await chat.asUser('start');
  await create('With Sam', 20, ['Sam']);
  await create('Also Sam', 21, ['Sam']);
  await reread('See your calendar.');
  await has('2 things need your OK.');

  for (const [name, size] of Object.entries({ wide: WIDE, narrow: NARROW })) {
    await page.setViewportSize(size);
    await page.reload();
    await has('See your calendar.');
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await picture(`05-full-${name}-${scheme}-first-view`, false);
      await picture(`05-full-${name}-${scheme}`);
    }
    await page.emulateMedia({ colorScheme: 'light' });
    // R36.8, without scrolling.
    for (const selector of ['#state', '#now', '#count', '.q']) {
      check(
        `${selector} is in view, ${name}`,
        (await below(selector)) === 0,
        await below(selector),
      );
    }
  }
  for (const [name, size] of Object.entries({ narrow: NARROW, zoomed: ZOOMED })) {
    await page.setViewportSize(size);
    await page.locator('#more summary').click();
    const past = await wide();
    check(`no sideways scroll, ${name}`, (past as string[]).length === 0, past);
    await picture(`06-earlier-open-${name}`);
    await page.locator('#more summary').click();
  }

  await page.setViewportSize(WIDE);
  await page.reload();
  await has('See your calendar.');
  // Every button and the "Show" line, by Tab alone, each with its outline.
  const reached: string[] = [];
  for (let n = 0; n < 12; n++) {
    await page.keyboard.press('Tab');
    reached.push(
      (await page.evaluate(`(() => {
        const one = document.activeElement;
        const seen = getComputedStyle(one).outlineStyle !== 'none';
        return one === document.body ? '' : one.innerText.trim().split('\\n')[0] + (seen ? '' : ' (no outline)');
      })()`)) as string,
    );
  }
  const names = [
    'Today',
    'Shopping',
    'Films',
    'Reminders',
    'Restaurants',
    'Trips',
    'Meals',
    'Fitness',
  ];
  check(
    'the keyboard reaches all tabs',
    names.every((name) => reached.includes(name)),
    reached,
  );
  check(
    'and the earlier rows',
    reached.some((one) => one.startsWith('Show')),
    reached,
  );
  check('with a visible focus', !reached.some((one) => one.includes('no outline')), reached);

  await page.locator('#more summary').focus();
  await page.keyboard.press('Enter');
  await page.evaluate('scrollTo(0, 500)');
  const where = () =>
    page.evaluate(
      '[scrollY, document.activeElement.tagName, document.querySelector("#more").open]',
    );
  const before = JSON.stringify(await where());
  await askOnce(gate.socketPath, 'buy', {});
  await polled();
  await polled();
  check('a refresh keeps focus and position', JSON.stringify(await where()) === before, {
    before,
    after: await where(),
  });

  await page.getByRole('button', { name: 'Films' }).click();
  await picture('07-later-tab');
  await page.setViewportSize(NARROW);
  // The page closes the menu when the window's width changes, which the browser tells it late.
  await page.waitForTimeout(500);
  await page.getByRole('button', { name: 'Tabs' }).press('Enter');
  await page.waitForTimeout(500);
  check('the menu opens by the keyboard', await page.locator('#tabs').isVisible());
  await picture('08-tabs-narrow', false);
  await page.getByRole('button', { name: 'Today' }).press('Enter');

  // Tabs of blocks, which this gate has none of: added to its answers, then taken away.
  let added = [
    { title: 'Lamps', lines: ['hall'] },
    { title: 'Broken', lines: null },
  ];
  await page.route('**/view*', async (route: any) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), tabs: added } });
  });
  await polled();
  await page.getByRole('button', { name: 'Tabs' }).click();
  await page.getByRole('button', { name: 'Lamps' }).click();
  await picture('09-block-tab');
  added = [];
  await polled();
  check('a tab that goes gives way to Today', await page.locator('#today').isVisible());
  check(
    'and its button is gone',
    (await page.locator('nav button').allInnerTexts()).every((one: string) => one !== 'Lamps'),
  );
  await page.unroute('**/view*');

  await page.setViewportSize(WIDE);
  await chat.asUser('stop');
  await has('Inky is stopped, so your calendar is not read.');
  check('no event is left after "stop"', !(await seen()).includes('Meeting 1'));
  await picture('10-stopped');
  await chat.asUser('start');
  calendar.offline = true;
  await reread('I could not read your calendar');
  await picture('11-calendar-unread');
  calendar.offline = false;
  appendFileSync(layout(home).log, 'damaged\n');
  await has('could not be read: 1.');
  await picture('12-log-damaged');
  await page.setViewportSize(NARROW);
  await picture('12-log-damaged-narrow');
  await page.setViewportSize(WIDE);

  const [settings, policy] = [paths.settings, paths.policy].map((path) =>
    readFileSync(path, 'utf8'),
  );
  writeFileSync(paths.policy, 'actions: [');
  await has('The policy file is missing or invalid');
  await picture('13-policy-invalid');
  writeFileSync(paths.policy, policy!);
  writeFileSync(paths.settings, 'timezone: [');
  await has('Times are in UTC');
  await picture('14-settings-invalid');

  // A gate with no calendar and no chat; the one before it took the sign-in with it.
  writeFileSync(paths.settings, unconnected);
  await gate.close();
  gate = await startGate(parts);
  await has('You are not signed in.');
  check('a restarted gate asks for a new link', true);
  await signIn();
  await has('No chat is connected, so Inky cannot ask you anything.');
  await has('No calendar is connected.');
  await picture('15-not-connected');
  writeFileSync(paths.settings, settings!);
  await gate.close();
  gate = await startGate({ ...parts, chat });
  await signIn();

  await create('With Sam again', 20, ['Sam']);
  await has('needs your OK');
  await gate.close();
  await page.clock.fastForward(16_000);
  await has('No connection to Inky since');
  check('a lost connection removes the questions', !(await seen()).includes('With Sam again'));
  check(
    'and is announced',
    (await page.locator('#announce').innerText()) === 'No connection to Inky.',
  );
  await picture('16-lost');

  check(
    'nothing is asked of another computer',
    asked.every((url) => url.startsWith(`${ADDRESS}/`) || url === 'about:blank'),
    asked.filter((url) => !url.startsWith(`${ADDRESS}/`)),
  );
  // The refused sign-in and the requests to the gate that has ended are reported as errors.
  const faults = broken.filter((text) => !/Failed to load resource/.test(text));
  check('the page has no error', faults.length === 0, faults);
} finally {
  clearInterval(ticking);
  await browser.close();
  await gate.close();
  rmSync(home, { recursive: true, force: true });
  console.log(`Pictures: ${shots}`);
}
if (problems.length > 0) process.exitCode = 1;
