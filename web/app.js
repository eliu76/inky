// Signs in, asks Inky for its view while the page is visible, and keeps the page up to date.
import { draw } from './draw.js';
import { clockTime, page } from './view.js';

const POLL_MS = 2000;
const TICK_MS = 1000;
const LOST_MS = 15_000;
const TIMEOUT_MS = 5000;
const KEY = 'inky-key';

const byId = (id) => document.getElementById(id);
const narrowWindow = matchMedia('(max-width: 599px)');

// The link holds its token after the "#", which no request sends. It leaves the address at once.
const link = new URLSearchParams(location.hash.slice(1)).get('k');
if (link) history.replaceState(null, '', location.pathname);

let key = localStorage.getItem(KEY);
let opened = true;
let last = null;
let heardAt = performance.now();
let lostSince = '';
let waiting;

/** What a screen reader is told: a change of the state, a new question, a lost connection. */
const told = { state: null, questions: new Set(), lost: false };
/** By container: what is drawn in it, so that only a change is drawn. */
const drawn = new Map();
const containers = [...document.querySelectorAll('[data-drawn]')];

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
  if (news.length > 0) byId('announce').textContent = news.join(' ');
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
  announce(lostSince !== '');
}

function showSignedIn(signedIn) {
  byId('app').hidden = !signedIn;
  byId('signed-out').hidden = signedIn;
}

function signOut() {
  localStorage.removeItem(KEY);
  key = null;
  last = null;
  showSignedIn(false);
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
  try {
    const response = await ask(opened ? '/view?opened=1' : '/view', 'GET', `Bearer ${key}`);
    if (response.status === 401) return signOut();
    if (response.ok) {
      last = await response.json();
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

function openTab(button) {
  for (const tab of document.querySelectorAll('[data-tab]')) {
    const open = tab === button;
    if (open) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
    byId(tab.dataset.tab).hidden = !open;
  }
  if (byId('tabs').matches(':popover-open')) byId('tabs').hidePopover();
  scrollTo(0, 0);
}

for (const tab of document.querySelectorAll('[data-tab]')) {
  tab.addEventListener('click', () => openTab(tab));
}
matchMedia('(min-width: 900px)').addEventListener('change', () => {
  if (byId('tabs').matches(':popover-open')) byId('tabs').hidePopover();
});
narrowWindow.addEventListener('change', () => key && render());
document.addEventListener('visibilitychange', poll);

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
