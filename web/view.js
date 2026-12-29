// What the tabs hold, worked out from a View (src/web/types.ts) without a document. `page` gives a
// list of plain nodes for each container of "Today" in index.html, by its id; `tabs` gives the
// other tabs.

const STATE_UNKNOWN = "Inky's state is unknown";
const WHERE_TO_ANSWER = "Read all details and answer in the chat with Inky's own bot.";
const HOW_TO_START = 'To start again, send "start" in the chat with Inky\'s own bot.';

/** How an outcome looks; the words come with the row. */
const LOOKS = {
  done: 'done',
  waiting: 'ask',
  refused: 'refused',
  failed: 'failed',
  unknown: 'unknown',
  no_result: 'unknown',
  stop: 'stop',
  start: 'start',
};
const SHOWN_EARLIER = 3;

export const TODAY = {
  title: 'Today',
  icon: 'M3 18h18M7 18a5 5 0 0 1 10 0M12 6v3M5 10l2 2M19 10l-2 2',
};
/** The tabs that are not built yet (R44): title, icon and text. */
const LATER = [
  [
    'Shopping',
    'M5 8h14l-1 12H6ZM9 10V7a3 3 0 0 1 6 0v3',
    'The plan: Inky finds an item and shows you the item, the total and the seller. It buys only after your yes, every time.',
  ],
  [
    'Films',
    'M4 5h16v14H4ZM8 5v14M16 5v14M4 9h4M4 15h4M16 9h4M16 15h4',
    'The plan: Inky suggests films that fit your taste. Whether it can use Letterboxd is not checked yet.',
  ],
  [
    'Reminders',
    'M6 17V11a6 6 0 0 1 12 0v6M4 17h16M10 21h4M12 3v2',
    'The plan: Inky sends you a reminder you have set up, such as laundry on Sunday, at the time you chose.',
  ],
  [
    'Restaurants',
    'M7 3v18M4 3v5a3 3 0 0 0 6 0V3M17 21V3c-2 1-3 4-3 8v3h3',
    'The plan: Inky suggests places and says where each claim comes from and how old it is. It asks you before every reservation.',
  ],
  [
    'Trips',
    'M4 8h16v12H4ZM9 8V4h6v4M9 8v12M15 8v12',
    'The plan: Inky drafts a trip day by day. It asks you about each booking separately, never about all of them at once.',
  ],
  [
    'Meals',
    'M4 12h16a8 7 0 0 1-16 0ZM9 3c-1 2 1 3 0 5M15 3c-1 2 1 3 0 5',
    'The plan: Inky suggests a week of meals and a shopping list. It gives no medical advice.',
  ],
  [
    'Fitness',
    'M3 9v6M6 6v12M18 6v12M21 9v6M6 12h12',
    'The plan: Inky suggests training times that fit around your day. It gives no medical advice.',
  ],
];
/** For a tab that a block adds. */
const ADDED_ICON = 'M5 4h14v16H5ZM9 9h6M9 13h6';

/** A node: its tag, its class, and then either its text or its children. */
const h = (tag, className, ...content) => ({
  tag,
  class: className,
  text: typeof content[0] === 'string' ? content[0] : '',
  children: typeof content[0] === 'string' ? [] : content.filter(Boolean),
});
const say = (text, className = 'calm') => h('p', className, text);
const time = (text) => h('time', '', text);
const labelled = (className, label, at) => h('p', className, h('span', '', `${label} `), time(at));
const row = (className, gutter, ...cell) =>
  h('li', `row ${className}`, h('div', 'gut', ...gutter), h('div', 'cell', ...cell));

export const clockTime = (ms, timeZone) =>
  new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone }).format(ms);
/** "2026-12-27" as "27 Dec", short enough to stand under a time. */
const dayMonth = (date) =>
  new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(
    Date.parse(date),
  );
const calendarDate = (ms, timeZone) => new Intl.DateTimeFormat('en-CA', { timeZone }).format(ms);

function actionRow({ time: at, date, outcome, label, what, note, count }) {
  const why = [note, count > 1 ? `${count} times.` : ''].filter(Boolean).join(' ');
  return row(
    'action',
    [time(at), date && h('span', 'date', dayMonth(date))],
    h(
      'p',
      'entry',
      h('span', `chip ${LOOKS[outcome] ?? 'plain'}`, label),
      h('span', 'what', h('span', '', what), why && h('span', 'why', why)),
    ),
  );
}

/** `stands` is 'over', 'on' or 'ahead'. */
function eventRow({ group, when, title, place }, stands) {
  // "11:30 to 12:15": the start stands beside the line, the end below the title.
  const [start, end] = group === 'timed' ? when.split(' to ') : [when];
  const about = [
    stands === 'over' && 'Calendar, over',
    stands === 'on' && 'Calendar, on now',
    end && `until ${end}`,
    place && `at ${place}`,
  ].filter(Boolean);
  return row(
    `event ${stands}${group === 'timed' ? '' : ' whole'}`,
    [group === 'timed' ? time(start) : h('span', '', start)],
    h('p', 'outside', title),
    about.length > 0 && h('p', 'sub outside', about.join(' · ')),
  );
}

/** "(UTC-05:00)" stays on one line. */
const unbroken = (text) =>
  text
    .split(/(\(UTC[+-]\d\d:\d\d\))/)
    .map((part, i) => part && h('span', i % 2 ? 'nowrap' : '', part));

function questionCard({ what, asked, expires }) {
  return h(
    'section',
    'q',
    h(
      'div',
      'q-top',
      h('span', 'chip ask', 'Needs your OK'),
      labelled('expires', 'Expires', expires),
    ),
    h('h3', '', ...unbroken(what)),
    labelled('asked', 'Asked', asked),
    say(WHERE_TO_ANSWER, 'where'),
  );
}

function statePart(view, lost) {
  if (lost) {
    return {
      state: [h('span', 'unknown', STATE_UNKNOWN)],
      band: [say(`No connection to Inky since ${lost}. What is below may be out of date.`, 'lost')],
    };
  }
  if (!view) return { state: [h('span', 'unknown', 'Loading')] };
  const { on, warnings } = view.state;
  return {
    state: [h('span', on ? 'on' : 'stopped', on ? 'Inky is on' : 'Inky is stopped')],
    warnings: warnings.map((warning) => h('li', '', warning)),
    band: on
      ? []
      : [h('p', 'stop-band', h('strong', '', 'Inky is stopped.'), h('span', '', HOW_TO_START))],
  };
}

function questionPart(view, lost) {
  // Without a connection no question is known to be open.
  if (lost) return {};
  if (!view) return { count: [h('span', '', 'Loading')] };
  const { questions } = view;
  if (!questions.ok) return { count: [h('span', '', questions.say)] };
  const list = [...questions.value.list].sort((a, b) => a.expiresMs - b.expiresMs);
  const count =
    list.length === 0
      ? questions.value.none
      : list.length === 1
        ? 'One thing needs your OK.'
        : `${list.length} things need your OK.`;
  return { count: [h('span', '', count)], questions: list.map(questionCard) };
}

/** What was: actions and events that are over, oldest first. */
function pastPart(view, events, now, narrow) {
  if (!view)
    return { 'past-head': [h('span', '', 'Earlier today')], 'past-notes': [say('Loading')] };
  const { actions } = view;
  const rows = actions.ok ? actions.value.rows : [];
  const past = [
    ...rows.map((one) => ({ ms: one.ms, node: actionRow(one) })),
    ...events
      .filter((event) => event.group === 'timed' && event.toMs <= now)
      .map((event) => ({ ms: event.fromMs, node: eventRow(event, 'over') })),
  ]
    .sort((a, b) => a.ms - b.ms)
    .map(({ node }) => node);
  const hidden = Math.max(0, past.length - (narrow ? 0 : SHOWN_EARLIER));
  // What the list leaves out. A narrow window says it where the list is opened, to save its height.
  const about = [
    say(
      'Successful reads and ignored chat messages are not listed. The log holds no titles.',
      'note',
    ),
    actions.ok &&
      actions.value.damaged > 0 &&
      say(`Lines of the log that could not be read: ${actions.value.damaged}.`, 'note'),
    actions.ok && actions.value.older && say('Older ones are in the log file.', 'note'),
  ].filter(Boolean);
  const folded = narrow && hidden > 0;
  const status = !actions.ok ? say(actions.say) : rows.length === 0 && say('Nothing yet.');
  return {
    'past-head': [h('span', '', rows.some((one) => one.date) ? 'Earlier' : 'Earlier today')],
    'more-label': hidden > 0 ? [h('span', '', `${hidden} earlier`)] : [],
    older: [...past.slice(0, hidden), ...(folded ? [h('li', 'indent', ...about)] : [])],
    recent: past.slice(hidden),
    'past-notes': [status, ...(folded ? [] : about)].filter(Boolean),
  };
}

/** What is and what comes, from the calendar. */
function dayPart(view, events, now) {
  const day = view?.day ?? { kind: 'loading' };
  const head = (text) => [h('span', '', text)];
  if (day.kind !== 'read') {
    const text = day.kind === 'loading' ? 'Reading your calendar...' : day.say;
    return { 'day-head': head('Your calendar'), 'day-notes': [say(text)] };
  }
  const timed = events.filter((event) => event.group === 'timed');
  const coming = [
    ...events.filter((event) => event.group !== 'timed'),
    ...timed.filter((event) => event.fromMs > now),
  ].map((event) => eventRow(event, 'ahead'));
  const underway = timed
    .filter((event) => event.fromMs <= now && event.toMs > now)
    .map((event) => eventRow(event, 'on'));
  return {
    'day-head': head('Coming up on your calendar'),
    'read-at': [h('span', '', 'Read at '), time(day.readAt)],
    underway,
    coming,
    'day-notes': [
      events.length === 0 && say(day.empty),
      events.length > 0 && coming.length === 0 && day.more === 0 && say('Nothing more today.'),
      day.more > 0 && say(`And ${day.more} more. See your calendar.`),
      events.length > 0 &&
        say('Words in « » come from your calendar. Other people can write them.', 'note foot'),
    ].filter(Boolean),
  };
}

/**
 * The rows of an old answer: without a connection no question is known to be open, and `date`, if
 * the day has changed since, is that of the rows that were of that day.
 */
function lastHeard(actions, date) {
  if (!actions.ok) return actions;
  const unanswered = { outcome: 'no_result', label: 'No result recorded' };
  const rows = actions.value.rows.map((one) => ({
    ...one,
    ...(one.outcome === 'waiting' && unanswered),
    date: one.date ?? date,
  }));
  return { ok: true, value: { ...actions.value, rows } };
}

/**
 * `view` is Inky's last answer, or null before the first. `now` is the time on Inky's clock, `lost`
 * the time since which Inky has said nothing, or '', and `narrow` is a narrow window.
 */
export function page(view, { now, lost, narrow }) {
  const zone = view?.timeZone;
  // A day read before midnight is not today's.
  const heardOn = view && calendarDate(view.now, zone);
  const stale = lost && view && calendarDate(now, zone) !== heardOn;
  const old = lost &&
    view && { ...view, actions: lastHeard(view.actions, stale ? heardOn : undefined) };
  if (stale) old.day = { kind: 'none', say: 'The day has changed.' };
  const shown = old || view;
  const events = shown?.day.kind === 'read' ? shown.day.events : [];
  return {
    ...statePart(shown, lost),
    date: shown && !stale ? [h('span', '', shown.date)] : [h('span', '', 'Today')],
    zone: shown
      ? [
          h(
            'span',
            '',
            shown.utcNote
              ? 'Times are in UTC, because the settings are not valid.'
              : `Times are ${zone}`,
          ),
        ]
      : [],
    now: shown ? [h('span', '', 'Now '), time(clockTime(now, zone))] : [h('span', '', 'Now')],
    ...questionPart(shown, lost),
    ...pastPart(shown, events, now, narrow),
    ...dayPart(shown, events, now),
  };
}

/**
 * The tabs after "Today", in order. `added` is View.tabs: one of these takes the place of the text of
 * the same title, or is added at the end. `lines: null` could not be read. `off` is View.off: these
 * are built too.
 */
export function tabs(added = [], off = []) {
  const blocks = new Map([
    ...added.map(({ title, lines }) => [title, lines]),
    ...off.map((title) => [title, ['Nothing is sent while it is off.']]),
  ]);
  const known = new Map(LATER.map(([title, icon, text]) => [title, { icon, text }]));
  return [...new Set([...known.keys(), ...blocks.keys()])].map((title) => {
    const { icon = ADDED_ICON, text } = known.get(title) ?? {};
    const built = blocks.has(title);
    const lines = built ? blocks.get(title) : [text];
    const said = !lines
      ? ['This tab could not be read.']
      : lines.length > 0
        ? lines
        : ['Nothing yet.'];
    return {
      title,
      icon,
      built,
      mark: off.includes(title) ? 'Switched off.' : built ? '' : 'Not built yet.',
      body: [h('div', 'beside', ...said.map((line) => h('p', '', line)))],
    };
  });
}
