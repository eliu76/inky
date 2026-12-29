// Signs in, asks Inky for its view while the page is visible, and keeps the page up to date.
import { draw } from './draw.js';
import { clockTime, page, tabs, TODAY } from './view.js';

const POLL_MS = 2000;
const TICK_MS = 1000;
const LOST_MS = 15_000;
const TIMEOUT_MS = 5000;
const NEWS_MS = 10_000;
const KEY = 'inky-key';

const byId = (id) => document.getElementById(id);
const narrowWindow = matchMedia('(max-width: 599px)');

// The link holds its token after the "#", which no request sends. It leaves the address at once.
const link = new URLSearchParams(location.hash.slice(1)).get('k');
if (link) history.replaceState(null, '', location.pathname);
// A link opened in this tab changes only that part, so nothing would load.
addEventListener('hashchange', () => location.hash.startsWith('#k=') && location.reload());

let key = localStorage.getItem(KEY);
let opened = true;
let last = null;
let heardAt = performance.now();
let lostSince = '';
let waiting;
let forgetNews;
/** The polls sent, and the newest of them that was answered. */
let polls = 0;
let answered = 0;

/** What a screen reader is told: a change of the state, a new question, a lost connection. */
const told = { state: null, questions: new Set(), lost: false };
/** By container: what is drawn in it, so that only a change is drawn. */
const drawn = new Map();
const containers = [...document.querySelectorAll('[data-drawn]')];

const fromTemplate = (id) => byId(id).content.cloneNode(true).firstElementChild;
const main = byId('today').parentElement;
const [builtList, laterList] = document.querySelectorAll('nav ul');
const menu = document.querySelector('.menu');
const today = makeTab(TODAY, byId('today'));
/** By title: the tabs after "Today". */
const others = new Map();
let drawnTabs;

function makeTab({ title, icon }, panel) {
  const item = fromTemplate('tab');
  const button = item.firstElementChild;
  button.querySelector('path').setAttribute('d', icon);
  button.querySelector('span').textContent = title;
  const tab = { item, button, panel, built: true };
  button.addEventListener('click', () => {
    show(tab);
    hideTabs();
    scrollTo(0, 0);
  });
  return tab;
}

function show(open) {
  for (const tab of [today, ...others.values()]) {
    if (tab === open) tab.button.setAttribute('aria-current', 'page');
    else tab.button.removeAttribute('aria-current');
    tab.panel.hidden = tab !== open;
  }
}

function hideTabs() {
  if (byId('tabs').matches(':popover-open')) byId('tabs').hidePopover();
}

/** Puts the buttons of `kept` in this order, without touching one that already stands right. */
function place(list, kept) {
  kept.forEach(({ item }, i) => {
    if (list.children[i] !== item) list.insertBefore(item, list.children[i] ?? null);
  });
}

/** An open tab of a block that is gone gives way to "Today"; the focus stays on a button. */
function drawTabs(added, off) {
  const listed = tabs(added, off);
  const text = JSON.stringify(listed);
  if (text === drawnTabs) return;
  drawnTabs = text;
  const focused = document.activeElement;
  for (const [title, tab] of others) {
    const now = listed.find((one) => one.title === title);
    if (tab.built && !now?.built && tab.button.hasAttribute('aria-current')) show(today);
    if (now) continue;
    tab.item.remove();
    tab.panel.remove();
    others.delete(title);
  }
  for (const { title, icon, built, mark, body } of listed) {
    let tab = others.get(title);
    if (!tab) {
      tab = makeTab({ title, icon }, fromTemplate('panel'));
      tab.panel.querySelector('h1').textContent = title;
      main.append(tab.panel);
      others.set(title, tab);
    }
    tab.built = built;
    const below = tab.panel.querySelector('.below');
    below.textContent = mark;
    below.hidden = !mark;
    draw(document, tab.panel.querySelector('.wrap'), body);
  }
  const inOrder = listed.map(({ title }) => others.get(title));
  const later = inOrder.filter((tab) => !tab.built);
  place(builtList, [today, ...inOrder.filter((tab) => tab.built)]);
  place(laterList, later);
  byId('later').hidden = laterList.hidden = later.length === 0;
  if (document.activeElement === focused) return;
  // Its button was moved or taken away.
  for (const element of [focused, today.button, menu]) {
    element.focus({ preventScroll: true });
    if (document.activeElement === element) return;
  }
}

function announce(lost) {
  const news = [];
  if (lost !== told.lost) news.push(lost ? 'No connection to Inky.' : 'Inky answers again.');
  told.lost = lost;
  if (!lost && last) {
    const state = last.state.on ? 'Inky is on.' : 'Inky is stopped.';
    if (told.state && told.state !== state) news.push(state);
    told.state = state;
    const list = last.questions.ok ? last.questions.value.list : [];
    for (const { what, asked, expiresMs } of list) {
      const id = JSON.stringify([what, asked, expiresMs]);
      if (!told.questions.has(id)) news.push(`A question needs your OK: ${what}`);
      told.questions.add(id);
    }
  }
  if (news.length === 0) return;
  byId('announce').textContent = news.join(' ');
  // News that stays would be found when it no longer holds.
  clearTimeout(forgetNews);
  forgetNews = setTimeout(() => (byId('announce').textContent = ''), NEWS_MS);
}

function render() {
  const silent = performance.now() - heardAt;
  const zone = last?.timeZone;
  const now = last ? last.now + silent : Date.now();
  if (silent <= LOST_MS) lostSince = '';
  else lostSince ||= clockTime(last ? last.now : now - silent, zone);
  const parts = page(last, { now, lost: lostSince, narrow: narrowWindow.matches });
  for (const container of containers) {
    const nodes = parts[container.id] ?? [];
    const text = JSON.stringify(nodes);
    if (drawn.get(container.id) === text) continue;
    drawn.set(container.id, text);
    draw(document, container, nodes);
  }
  byId('more').hidden = !parts['more-label']?.length;
  drawTabs(last?.tabs, last?.off);
  announce(lostSince !== '');
}

function showSignedIn(signedIn) {
  byId('app').hidden = !signedIn;
  byId('signed-out').hidden = signedIn;
}

function signOut() {
  key = null;
  last = null;
  // The hidden page keeps nothing of the day.
  render();
  byId('announce').textContent = '';
  showSignedIn(false);
}

/** `old` was refused. Another tab may have signed in since: its key stays, and is taken up. */
function refused(old) {
  if (localStorage.getItem(KEY) === old) localStorage.removeItem(KEY);
  key = localStorage.getItem(KEY);
}

const ask = (path, method, authorization) =>
  fetch(path, {
    method,
    headers: { Authorization: authorization },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

async function poll() {
  clearTimeout(waiting);
  if (!key || document.hidden) return;
  const sent = key;
  const number = ++polls;
  try {
    const response = await ask(opened ? '/view?opened=1' : '/view', 'GET', `Bearer ${sent}`);
    if (response.status === 401) {
      refused(sent);
      if (!key) return signOut();
    }
    const view = response.ok && (await response.json());
    // An older answer that arrives late does not replace a newer one.
    if (view && key && number > answered) {
      answered = number;
      last = view;
      heardAt = performance.now();
      opened = false;
    }
  } catch {
    // No answer. The page says so once this has lasted.
  }
  render();
  // Two polls may have run into each other; only one goes on.
  clearTimeout(waiting);
  waiting = setTimeout(poll, POLL_MS);
}

async function signIn() {
  try {
    const response = await ask('/signin', 'POST', `Link ${link}`);
    if (response.ok) {
      key = (await response.json()).key;
      localStorage.setItem(KEY, key);
    } else {
      byId('link-failed').hidden = false;
    }
  } catch {
    byId('link-failed').hidden = false;
  }
}

matchMedia('(min-width: 900px)').addEventListener('change', hideTabs);
narrowWindow.addEventListener('change', () => key && render());
document.addEventListener('visibilitychange', poll);

drawTabs();
show(today);
if (link) await signIn();
if (key) {
  showSignedIn(true);
  heardAt = performance.now();
  render();
  setInterval(() => key && !document.hidden && render(), TICK_MS);
  poll();
} else {
  showSignedIn(false);
}
