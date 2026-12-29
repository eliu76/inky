// The web page without a browser: what view.js works out, what draw.js builds from it, and what the
// files of web/ hold. How it looks is checked in a browser.

import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { FakeClock } from '../fakes/clock.ts';
import { BLOCKS } from '../src/gate/blocks/index.ts';
import { CalendarGuard } from '../src/gate/calendar-guard.ts';
import { Gate } from '../src/gate/gate.ts';
import { pageApi } from '../src/gate/page.ts';
import { StopState } from '../src/gate/stop.ts';
import type { DayEvent, Row, View } from '../src/web/types.ts';
import { FakeLamps, lampBlock } from './blocks/testblock.ts';
import { gateFolder, shipped } from './support/gate-folder.ts';

type Node = { tag: string; class: string; text: string; children: Node[] };
type Page = Record<string, Node[] | undefined>;

type Tab = { title: string; built: boolean; mark: string; body: Node[] };

const { page, tabs, TODAY } = (await import('../web/view.js' as string)) as {
  TODAY: { title: string };
  tabs(added: View['tabs'], off?: View['off']): Tab[];
  page(view: View | null, at: { now: number; lost: string; narrow: boolean }): Page;
};
const { draw } = (await import('../web/draw.js' as string)) as {
  draw(document: unknown, parent: unknown, nodes: Node[]): void;
};

const web = new URL('../web/', import.meta.url);
const file = (name: string) => readFileSync(new URL(name, web), 'utf8');

const at = (time: string) => Date.parse(`2026-12-28T${time}:00Z`);
const event = (from: string, to: string, title: string, group: DayEvent['group'] = 'timed') => ({
  group,
  fromMs: at(from),
  toMs: at(to),
  when: group === 'timed' ? `${from} to ${to}` : group === 'all_day' ? 'All day' : 'Time unclear',
  title,
  place: '',
});
const action = (time: string, what: string): Row => ({
  ms: at(time),
  time,
  outcome: 'done',
  label: 'Done',
  what,
  note: '',
  count: 1,
});
const question = (what: string, expires: string) => ({
  what,
  asked: '09:00',
  expires,
  expiresMs: at(expires),
});

function view(change: Partial<View> = {}): View {
  return {
    now: at('12:00'),
    timeZone: 'UTC',
    date: 'Monday 28 December',
    utcNote: false,
    state: { on: true, warnings: [] },
    questions: { ok: true, value: { list: [], none: 'No question is open.' } },
    day: { kind: 'read', readAt: '11:59', events: [], more: 0, empty: 'Nothing on your calendar.' },
    actions: { ok: true, value: { rows: [], older: false, damaged: 0 } },
    tabs: [],
    ...change,
  };
}
const day = (events: DayEvent[], more = 0): View['day'] => ({
  kind: 'read',
  readAt: '11:59',
  events,
  more,
  empty: 'Nothing on your calendar.',
});

const shown = (data: View | null, { now = at('12:00'), lost = '', narrow = false } = {}) =>
  page(data, { now, lost, narrow });
const words = (nodes: Node[] = []): string =>
  nodes.map((node) => node.text + words(node.children)).join('|');
const all = (parts: Page) => Object.values(parts).map(words).join('|');

describe('every case is said', () => {
  test.each<[string, View | null, string[]]>([
    ['loading', null, ['Loading', 'Reading your calendar...']],
    ['empty', view(), ['No question is open.', 'Nothing on your calendar.', 'Nothing yet.']],
    [
      'stopped',
      view({ state: { on: false, warnings: [] }, day: { kind: 'none', say: 'Not read.' } }),
      ['Inky is stopped', 'send "start" in the chat with Inky\'s own bot', 'Not read.'],
    ],
    [
      'unreadable questions and log',
      view({
        questions: { ok: false, say: 'No questions read.' },
        actions: { ok: false, say: 'No log read.' },
      }),
      ['No questions read.', 'No log read.', 'Nothing on your calendar.'],
    ],
    [
      'warnings, a damaged and long log, more events, UTC',
      view({
        utcNote: true,
        state: { on: true, warnings: ['No chat is connected.'] },
        actions: { ok: true, value: { rows: [], older: true, damaged: 3 } },
        day: day([event('13:00', '14:00', '«a»')], 7),
      }),
      [
        'Inky is on',
        'No chat is connected.',
        'could not be read: 3.',
        'Older ones are in the log file.',
        'And 7 more. See your calendar.',
        'Times are in UTC',
      ],
    ],
  ])('%s', (_, data, said) => {
    const text = all(shown(data));
    for (const sentence of said) expect(text).toContain(sentence);
  });
});

test('one timeline: what was, the line, what waits, what is on, what comes', () => {
  const data = view({
    day: day([
      event('00:00', '23:59', '«all day»', 'all_day'),
      event('00:00', '23:59', '«unclear»', 'unclear'),
      event('07:00', '08:00', '«over»'),
      event('11:00', '13:00', '«on»'),
      event('15:00', '16:00', '«ahead»'),
    ]),
    actions: {
      ok: true,
      value: {
        rows: [action('06:00', 'first'), action('09:00', 'third'), action('10:00', 'fourth')],
        older: false,
        damaged: 0,
      },
    },
    questions: {
      ok: true,
      value: { list: [question('later', '12:20'), question('sooner', '12:10')], none: '' },
    },
  });
  const parts = shown(data);
  const found = (id: string) => words(parts[id]).match(/«[^»]+»|first|third|fourth|sooner|later/g);
  expect(found('older')).toEqual(['first']);
  expect(found('recent')).toEqual(['«over»', 'third', 'fourth']);
  expect(words(parts.recent)).toContain('Calendar, over');
  expect(words(parts['more-label'])).toBe('1 earlier');
  expect(words(parts.now)).toBe('Now |12:00');
  expect(words(parts.count)).toBe('2 things need your OK.');
  expect(found('questions')).toEqual(['sooner', 'later']);
  expect(found('underway')).toEqual(['«on»']);
  expect(found('coming')).toEqual(['«all day»', '«unclear»', '«ahead»']);
  // A narrow window folds all that was, so that the question is in view.
  expect(shown(data, { narrow: true }).recent).toEqual([]);
  // The line moves on: what was under way is over.
  expect(words(shown(data, { now: at('13:00') }).recent)).toContain('«on»');
});

test('an action of an earlier day shows its date', () => {
  const rows = [{ ...action('23:00', 'late'), date: '2026-12-27' }];
  const data = view({ actions: { ok: true, value: { rows, older: false, damaged: 0 } } });
  expect(words(shown(data).recent)).toContain('27 Dec');
});

test('without a connection the state is unknown and no question is shown', () => {
  const data = view({
    questions: { ok: true, value: { list: [question('secret', '12:10')], none: '' } },
    day: day([event('13:00', '14:00', '«lunch»')]),
  });
  const lost = all(shown(data, { lost: '12:00' }));
  expect(lost).toContain('No connection to Inky since 12:00. What is below may be out of date.');
  expect(lost).toContain("Inky's state is unknown");
  expect(lost).toContain('«lunch»');
  expect(lost).not.toMatch(/secret|Inky is on|need/);
  const tomorrow = all(shown(data, { lost: '12:00', now: at('12:00') + 86_400_000 }));
  expect(tomorrow).not.toMatch(/lunch|December/);
});

test('without a connection no row is said to wait, nor to be of today after midnight', () => {
  const waiting: Row = {
    ...action('09:00', 'asked'),
    outcome: 'waiting',
    label: 'Waiting for your answer',
  };
  const earlier = { ...action('08:00', 'before'), date: '2026-12-27' };
  const value = { rows: [earlier, waiting], older: false, damaged: 0 };
  const data = view({ actions: { ok: true, value } });
  expect(words(shown(data).recent)).toContain('Waiting for your answer');
  const lost = shown(data, { lost: '12:00' });
  expect(words(lost.recent)).toContain('No result recorded');
  expect(words(lost.recent)).not.toContain('Waiting');
  expect(words(lost.recent)).not.toContain('28 Dec');
  const later = shown(data, { lost: '12:00', now: at('12:00') + 86_400_000 });
  expect(words(later['past-head'])).toBe('Earlier');
  expect(words(later.recent)).toMatch(/27 Dec.*before.*28 Dec.*asked/);
});

test('outside text stays text', () => {
  const made: { tag: string; textContent?: string }[] = [];
  // Only what draw.js may use: there is no innerHTML to write to.
  const element = (tag: string) => {
    const one = Object.seal({ tag, className: '', textContent: '', append: () => {} });
    made.push(one);
    return one;
  };
  const title = '«<img src=x onerror=alert(1)> <a href=//x>yes</a>»';
  const parts = shown(view({ day: day([event('13:00', '14:00', title)]) }));
  draw({ createElement: element }, element('ol'), parts.coming ?? []);
  expect(made.map(({ textContent }) => textContent)).toContain(title);
  expect(new Set(made.map(({ tag }) => tag))).toEqual(new Set(['ol', 'li', 'div', 'time', 'p']));
});

test('the eight tabs in order, and only their text in the seven that are not built', () => {
  const texts = {
    Shopping:
      'The plan: Inky finds an item and shows you the item, the total and the seller. It buys only after your yes, every time.',
    Films:
      'The plan: Inky suggests films that fit your taste. Whether it can use Letterboxd is not checked yet.',
    Reminders:
      'The plan: Inky sends you a reminder you have set up, such as laundry on Sunday, at the time you chose.',
    Restaurants:
      'The plan: Inky suggests places and says where each claim comes from and how old it is. It asks you before every reservation.',
    Trips:
      'The plan: Inky drafts a trip day by day. It asks you about each booking separately, never about all of them at once.',
    Meals:
      'The plan: Inky suggests a week of meals and a shopping list. It gives no medical advice.',
    Fitness:
      'The plan: Inky suggests training times that fit around your day. It gives no medical advice.',
  };
  const later = tabs([]);
  expect([TODAY, ...later].map((tab) => tab.title)).toEqual(['Today', ...Object.keys(texts)]);
  expect(later.map((tab) => [tab.mark, words(tab.body)])).toEqual(
    Object.values(texts).map((text) => ['Not built yet.', text]),
  );
  const tags = (nodes: Node[]): string[] => nodes.flatMap((n) => [n.tag, ...tags(n.children)]);
  expect(new Set(later.flatMap((tab) => tags(tab.body)))).toEqual(new Set(['div', 'p']));
  const html = file('index.html').replace(/\s+/g, ' ');
  expect(html).toContain('<b>Later</b> Not built yet');
  // The one panel they are drawn in brings no words and nothing to use of its own.
  const panel = /<template id="panel">(.*?)<\/template>/.exec(html)![1]!;
  expect(panel.replace(/<[^>]*>/g, '').trim()).toBe('');
  expect(panel).not.toMatch(/<(a|button|input|select|textarea|form|time)\b/);
});

test("a block's tab takes the place of the text of its title, or is added at the end", () => {
  const made = tabs([
    { title: 'Films', lines: ['<b>one</b>', 'two'] },
    { title: 'Test', lines: null },
    { title: 'Today', lines: [] },
  ]);
  const found = (title: string) => made.find((tab) => tab.title === title)!;
  const before = tabs([]);
  expect(made.map((tab) => tab.title)).toEqual([
    ...before.map((tab) => tab.title),
    'Test',
    'Today',
  ]);
  expect(found('Films')).toMatchObject({ built: true, mark: '' });
  expect(words(found('Films').body)).toBe('<b>one</b>|two');
  expect(words(found('Test').body)).toBe('This tab could not be read.');
  expect(words(found('Today').body)).toBe('Nothing yet.');
  // The others, and what Today holds, are as without them.
  expect(made.slice(0, 7).filter((tab) => tab.title !== 'Films')).toEqual(
    before.filter((tab) => tab.title !== 'Films'),
  );
  expect(shown(view({ tabs: [{ title: 'Test', lines: ['x'] }] }))).toEqual(shown(view()));
});

test('the tab of the test block goes from the gate to the page, and away with its block', () => {
  const files = gateFolder('page-view');
  const lines = '  switch_lamp: allow\n  lamp_state: allow\n';
  writeFileSync(files.policyPath, shipped.replace('actions:\n', `actions:\n${lines}`));
  const clock = new FakeClock();
  const lamps = {
    ...lampBlock(new FakeLamps()),
    page: {
      names: new Map(),
      reasons: new Map(),
      tab: { title: 'Lamps', lines: () => ['hall'] },
    },
  };
  /** The tabs as a page of a gate with these blocks on draws them. */
  const drawnWith = (on?: string[]) => {
    const gate = new Gate({
      clock,
      log: { write: () => {} },
      guard: new CalendarGuard(new StopState(files.stopPath, clock)),
      config: files,
      undoPath: join(files.folder, 'undo.json'),
      blocks: [...BLOCKS, lamps],
      on,
    });
    const logPath = join(files.folder, 'actions.jsonl');
    const parts = { clock, gate, config: files, logPath };
    const api = pageApi({ ...parts, logFailing: () => false, toolLimit: () => undefined });
    const texts: string[] = [];
    const element = () => ({
      set textContent(text: string) {
        if (text) texts.push(text);
      },
      append: () => {},
    });
    const made = tabs(api.view(false).tabs);
    for (const tab of made) draw({ createElement: element }, element(), tab.body);
    return { titles: made.map(({ title }) => title), texts };
  };
  const on = drawnWith();
  const off = drawnWith(['calendar']);
  rmSync(files.folder, { recursive: true, force: true });
  expect(on.titles).toEqual([...off.titles, 'Lamps']);
  expect(on.texts).toEqual([...off.texts, 'hall']);
});

test('a tab that is built but switched off says so and stands with the built ones', () => {
  const later = tabs([]);
  const made = tabs([], ['Reminders', 'Test']);
  expect(made.map(({ title }) => title)).toEqual([...later.map(({ title }) => title), 'Test']);
  for (const title of ['Reminders', 'Test']) {
    const tab = made.find((one) => one.title === title)!;
    expect(tab).toMatchObject({ built: true, mark: 'Switched off.' });
    expect(words(tab.body)).toBe('Nothing is sent while it is off.');
  }
  expect(made.filter(({ built }) => !built)).toEqual(
    later.filter(({ title }) => title !== 'Reminders'),
  );
});

test('the reminders tab goes from the gate to the page, switched off and on', () => {
  const files = gateFolder('page-view-reminders');
  const clock = new FakeClock();
  /** The tab as a page of a gate with these settings at its start draws it. */
  const drawnWith = (settings: string) => {
    writeFileSync(files.settingsPath, settings);
    const gate = new Gate({
      clock,
      log: { write: () => {} },
      guard: new CalendarGuard(new StopState(files.stopPath, clock)),
      config: files,
      undoPath: join(files.folder, 'undo.json'),
    });
    const logPath = join(files.folder, 'actions.jsonl');
    const parts = { clock, gate, config: files, logPath };
    const api = pageApi({ ...parts, logFailing: () => false, toolLimit: () => undefined });
    const view = api.view(false);
    const tab = tabs(view.tabs, view.off).find(({ title }) => title === 'Reminders')!;
    return [tab.mark, words(tab.body)];
  };
  const without = readFileSync(files.settingsPath, 'utf8');
  const off = drawnWith(without);
  const on = drawnWith(`${without}reminders: true\n`);
  rmSync(files.folder, { recursive: true, force: true });
  expect(off).toEqual(['Switched off.', 'Nothing is sent while it is off.']);
  expect(on).toEqual(['', 'No reminder is set.']);
});

test('the time zone of a question does not break across lines', () => {
  const what = 'Create "a" at 19:00 to 20:00 (UTC-05:00) and invite b';
  const list = [question(what, '12:10')];
  const parts = shown(view({ questions: { ok: true, value: { list, none: '' } } }));
  const title = parts.questions![0]!.children.find((node) => node.tag === 'h3')!;
  expect(title.children.map((node) => [node.class, node.text])).toEqual([
    ['', 'Create "a" at 19:00 to 20:00 '],
    ['nowrap', '(UTC-05:00)'],
    ['', ' and invite b'],
  ]);
  expect(file('style.css')).toMatch(/\.nowrap \{\s*white-space: nowrap;/);
});

test('the files ask nothing of another host and never write markup', () => {
  const names = ['app.js', 'draw.js', 'icon.svg', 'index.html', 'style.css', 'view.js'];
  expect(readdirSync(web).sort()).toEqual(names);
  for (const name of names) {
    // The name of the SVG language is not an address that is asked.
    const text = file(name).replace('xmlns="http://www.w3.org/2000/svg"', '');
    expect(text, name).not.toMatch(/https?:|["'(=]\s*\/\/|@import/);
    expect(text, name).not.toMatch(
      /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b/,
    );
    // The policy of the page refuses these.
    expect(text, name).not.toMatch(/\sstyle=|<style|<script(?![^>]*\ssrc=)|\son\w+=/);
  }
  const asked = [...file('app.js').matchAll(/\bask\((?!path)[^,]*?'(\/\w+)/g)];
  expect(asked.map((found) => found[1])).toEqual(['/view', '/signin']);
  expect(file('app.js').match(/\bfetch\(/g)).toHaveLength(1);
});
