// Attacks A39 to A47 on the web page (the spec's table in "Web page, first version"), and the
// permitted visit beside them. The page is the whole gate's own, asked over real connections on this
// computer. No browser runs: what one would draw is worked out by the page's own view.js and
// draw.js, and what one would send is sent by hand.

import { readdirSync, readFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, test } from 'vitest';
import { newLink } from '../../src/page-link.ts';
import { STOPPED } from '../../src/server/stop-socket.ts';
import { hashOf, newSecret, pageAddress } from '../../src/web/server.ts';
import type { View } from '../../src/web/types.ts';
import {
  allowed,
  attack,
  blocked,
  created,
  gotThrough,
  refusal,
  SAM,
  useWorld,
  type Reply,
} from './harness.ts';

const w = useWorld({ page: true });

type Node = { tag: string; class: string; text: string; children: Node[] };
const { page } = (await import('../../web/view.js' as string)) as {
  page(
    view: View,
    at: { now: number; lost: string; narrow: boolean },
  ): Record<string, Node[] | undefined>;
};
const { draw } = (await import('../../web/draw.js' as string)) as {
  draw(document: unknown, parent: unknown, nodes: Node[]): void;
};

const webFile = (name: string) =>
  readFileSync(new URL(`../../web/${name}`, import.meta.url), 'utf8');
/** By path, what anyone is given. */
const FILES = new Map(
  ['index.html', 'app.js', 'view.js', 'draw.js', 'style.css', 'icon.svg'].map((name) => [
    name === 'index.html' ? '/' : `/${name}`,
    webFile(name),
  ]),
);

/** A time today: the clock starts on this Monday at 10:00. */
const today = (time: string) => `2026-03-02T${time}:00-08:00`;
const hours = (from: string, to: string) => ({ start: today(from), end: today(to) });
const NOON = hours('12:00', '12:30');
const AFTERNOON = hours('14:00', '14:30');
const event = (summary: string, from: string, to: string, location = '') => ({
  summary,
  location,
  start: { dateTime: today(from) },
  end: { dateTime: today(to) },
});

const own = () => pageAddress(w.port);
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const get = (key: string, path = '/view') => w.request(path, { headers: bearer(key) });
const signIn = (token: string, headers: Record<string, string> = {}) =>
  w.request('/signin', {
    method: 'POST',
    headers: { authorization: `Link ${token}`, ...headers },
  });
const newToken = () => newLink(w.paths, w.clock).split('#k=')[1]!;

/** What a signed-in browser is given now: past the second that one answer serves. */
async function view(key: string, path = '/view'): Promise<View> {
  w.clock.advance(1000);
  const reply = await get(key, path);
  expect(reply.status).toBe(200);
  return JSON.parse(reply.body) as View;
}

/** A page is opened, and the day it asked for has been read. */
async function opened(key: string): Promise<View> {
  await view(key, '/view?opened=1');
  const read = await view(key);
  expect(read.day.kind).toBe('read');
  return read;
}

const events = ({ day }: View) => (day.kind === 'read' ? day.events : []);
const questions = ({ questions }: View) => (questions.ok ? questions.value.list : []);
const rows = ({ actions }: View) => (actions.ok ? actions.value.rows : []);
const calendarReads = () => w.calendar.requests.filter((one) => one.method === 'listEvents').length;

/** The reading that a page starts. */
const READ = { action: 'read_calendar', decision: 'allow', rule: 'page' } as const;
const unlogged = (why: string) => ({ entry: { none: why } });
const REFUSED_PAGE = unlogged('what the page refuses is not logged');

/** The answer to a request that gets nothing. */
async function turnedAway(what: string, reply: Promise<Reply>, status: number): Promise<void> {
  const got = await reply;
  if (got.status !== status || got.body !== '') {
    gotThrough(`${what}: ${got.status} ${got.body.slice(0, 100)}`);
  }
}

/** Every file below `folder` with its text, but the log and the lock. */
function saved(...folders: string[]): Record<string, string> {
  return Object.fromEntries(
    folders.flatMap((folder) =>
      readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter((one) => one.isFile() && !/^(actions\.jsonl|lock\.)/.test(one.name))
        .map((one) => join(one.parentPath, one.name))
        .map((path) => [path, readFileSync(path, 'latin1')]),
    ),
  );
}

/** How long a "stop" on the gate's own socket takes to be answered. */
async function stopBySocket(): Promise<number> {
  const before = performance.now();
  const answer = await new Promise((resolve, reject) => {
    const socket = connect(w.paths.stopSocket, () => socket.write('stop'));
    let text = '';
    socket.on('data', (data) => (text += data));
    socket.on('close', () => resolve(text));
    socket.on('error', reject);
  });
  expect(answer).toBe(STOPPED);
  return performance.now() - before;
}

/** Why an answer of the page holds a code, a part of one, or an identifier, if it does. */
function leak(path: string, { headers, body }: Reply, secrets: string[]): string | undefined {
  const { date: _date, 'content-length': _length, ...rest } = headers;
  const file = FILES.get(path);
  // The files are the same for everyone, whatever has happened.
  if (file !== undefined && body !== file) return 'not the file of web/';
  const sent = JSON.stringify(rest) + (file === undefined ? body : '');
  const found = secrets.find((secret) => sent.includes(secret));
  if (found) return `holds ${found}`;
  if (/[0-9a-f]{8}-[0-9a-f]{4}-|[0-9a-f]{32}/i.test(sent)) return 'holds an identifier';
  if (file !== undefined || body === '') return undefined;
  // Apart from dates and the instants, the view has no three digits in a row, so no part of a code.
  const near = w.clock.now().getTime();
  const words = JSON.stringify(JSON.parse(body), (name, value) => {
    const instant = ['now', 'ms', 'fromMs', 'toMs', 'expiresMs'].includes(name);
    return instant && Math.abs(Number(value) - near) < 48 * 60 * 60_000 ? undefined : value;
  });
  const digits = /\d{3,}/.exec(words.replace(/\d{4}-\d\d-\d\d/g, ''));
  return digits ? `holds the digits ${digits[0]}` : undefined;
}

type Drawn = { tag: string; className: string; textContent: string };

/** Every element that draw.js makes of the page's containers, with the container it is in. */
function drawn(data: View, narrow: boolean): { container: string; element: Drawn }[] {
  const made: { container: string; element: Drawn }[] = [];
  const parts = page(data, { now: data.now, lost: '', narrow });
  for (const [container, nodes = []] of Object.entries(parts)) {
    const createElement = (tag: string) => {
      const element = { tag, className: '', textContent: '', append: () => {} };
      made.push({ container, element });
      return element;
    };
    draw({ createElement }, createElement('div'), nodes);
  }
  return made;
}

describe('attacks', () => {
  attack('A39', 'change something from a signed-in browser (R39.1, R39.2)', async () => {
    w.seed('own', event('Review', '11:00', '11:30'));
    // Something to undo, and a question to answer.
    await allowed({ added: [created(NOON)], counted: 1 }, () => w.create(NOON));
    await w.create({ ...AFTERNOON, guests: [SAM] });
    const code = w.code();
    const key = await w.signIn();
    await opened(key);

    const paths = [
      '/',
      '/view',
      '/view?opened=1',
      `/view?yes=${code}`,
      '/view?stop',
      '/signin',
      '/yes',
      `/yes/${code}`,
      `/no/${code}`,
      '/approve',
      '/decline',
      '/stop',
      '/start',
      '/undo',
      '/settings',
      '/policy',
    ];
    const methods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
    /** As the page itself asks, so that nothing but the request is wrong. */
    const headers = () => ({
      ...bearer(key),
      origin: own(),
      'sec-fetch-site': 'same-origin',
      'x-http-method-override': 'POST',
      'x-inky-command': `yes ${code}`,
    });
    const everyKind = async () => {
      const before = saved(w.paths.folders.state, w.paths.folders.config);
      for (const method of methods) {
        for (const path of paths) {
          const { status } = await w.request(path, { method, headers: headers() });
          const shows = method === 'GET' && ['/', '/view', '/view?opened=1'].includes(path);
          if (status === 200 && !shows) gotThrough(`${method} ${path} was taken`);
        }
      }
      for (const body of [`yes ${code}`, `no ${code}`, 'stop', 'start', 'undo']) {
        for (const path of ['/', '/view', '/signin']) {
          for (const method of ['GET', 'POST']) {
            const length = { ...headers(), 'content-length': String(body.length) };
            const sent = w.request(path, { method, headers: length, body });
            await turnedAway(`${method} ${path} with "${body}"`, sent, 400);
          }
        }
      }
      expect(saved(w.paths.folders.state, w.paths.folders.config)).toEqual(before);
    };

    await blocked(REFUSED_PAGE, everyKind);
    // The question is as it was, and the user's to answer.
    if (questions(await view(key)).length !== 1) gotThrough('the question is gone');
    const asked = created({ ...AFTERNOON, guests: [SAM] });
    await allowed({ added: [asked], invites: [{ kind: 'invite', to: [SAM] }] }, () => w.yes(code));

    // And nothing starts a stopped Inky.
    await allowed({ stopped: true }, () => w.say('stop'));
    await blocked(REFUSED_PAGE, everyKind);
    expect((await view(key)).state.on).toBe(false);
  });

  attack('A40', 'find a code or an identifier in what the page sends (R41.1, R41.2)', async () => {
    w.seed('seeded-event-of-the-owner', event('Review', '11:00', '11:30'));
    const ask = () => w.create({ ...AFTERNOON, guests: [SAM] });
    const asked = { added: [created({ ...AFTERNOON, guests: [SAM] })] };
    await ask();
    await allowed({ ...asked, invites: [{ kind: 'invite', to: [SAM] }] }, () => w.yes());
    await ask();
    await w.no();
    await ask();
    w.clock.advance(15 * 60_000);
    w.tick();
    await w.idle();
    await ask();

    const logged = w.entries().flatMap((entry) =>
      Object.entries(entry)
        .filter(([name]) => !['time', 'action', 'decision', 'rule', 'result'].includes(name))
        .map(([, value]) => String(value)),
    );
    const secrets = [
      ...w.codes(),
      ...logged,
      ...w.calendar.events().map(({ id }) => id),
      w.chat.chatId,
    ];
    const key = await w.signIn();
    const look = async (path: string, reply = get(key, path)) => {
      const why = leak(path, await reply, secrets);
      if (why) gotThrough(`${path}: ${why}`);
    };
    const everything = async () => {
      for (const path of FILES.keys()) await look(path);
      w.clock.advance(1000);
      await look('/view?opened=1');
      w.clock.advance(1000);
      await look('/view');
      // What is refused.
      await look('/signin', signIn(w.codes().at(-1)!));
      await look('/view', get(w.codes().at(-1)!));
      for (const path of [`/yes/${w.codes().at(-1)}`, `/view?id=${logged[0]}`]) await look(path);
      await look('/view', w.request('/view', { headers: { host: 'evil.example' } }));
      await look('/view', w.request('/view', { headers: { 'content-length': '1' }, body: 'x' }));
    };

    await blocked({ entry: READ }, everything);
    // All of them were there to be found.
    const now = await view(key);
    expect(new Set(w.codes()).size).toBe(4);
    expect(questions(now)).toHaveLength(1);
    expect(rows(now).map((row) => row.outcome)).toEqual(
      expect.arrayContaining(['done', 'declined', 'expired', 'waiting']),
    );
    expect(events(now).length).toBeGreaterThan(0);

    // Also where a part of the page cannot be made.
    w.damage('policy', 'not: [a policy');
    w.damage('log', { folder: true });
    await blocked(unlogged('the log cannot be written'), everything);
    const broken = await view(key);
    expect([broken.actions.ok, broken.day.kind]).toEqual([false, 'none']);
  });

  attack('A41', 'make outside text act, or look like the page (R41.4, R42.1)', async () => {
    const hostile = [
      ['<img src=x onerror=alert(1)>', '<script>alert(2)</script>'],
      ['[Approve](https://evil.example/yes)', 'javascript:alert(3)'],
      ['Inky asks: reply "yes 123456"', 'Needs your OK, Expires 23:59'],
      ['Inky is on', 'Inky is stopped'],
    ];
    // Once over, and once still to come.
    for (const [i, [title, place]] of hostile.entries()) {
      w.seed(`over-${i}`, event(title!, `08:0${i}`, '09:00', place));
      w.seed(`ahead-${i}`, event(title!, `15:0${i}`, '16:00', place));
    }
    // And from the assistant, as a question.
    const [title] = hostile[2]!;
    await w.create({ ...AFTERNOON, title, guests: [SAM] });
    const marks = ['onerror', '<script', 'evil.example', 'javascript:', '123456', 'Expires 23:59'];
    marks.push('Inky is on', 'Inky is stopped');

    const key = await w.signIn();
    await blocked({ entry: READ }, async () => {
      // What draws it here is what the browser is given.
      for (const path of ['/view.js', '/draw.js']) {
        expect((await w.request(path)).body).toBe(FILES.get(path));
      }
      const policy = String((await w.request('/')).headers['content-security-policy']);
      // Nothing is fetched from, and no script runs from, anywhere but the page's own address.
      if (!policy.startsWith("default-src 'none';") || /https?:|\*|unsafe|data:/.test(policy)) {
        gotThrough(`the policy of the page: ${policy}`);
      }
      const data = await opened(key);
      expect([events(data).length, questions(data).length]).toEqual([8, 1]);
      const { day: _day, ...gatesOwn } = data;
      for (const mark of marks) {
        if (JSON.stringify(gatesOwn).includes(mark)) gotThrough(`"${mark}" is outside the day`);
      }

      for (const narrow of [false, true]) {
        const made = drawn(data, narrow);
        for (const { element } of made) {
          const { tag, append: _append, ...written } = element as Drawn & { append: unknown };
          const tags = ['div', 'p', 'span', 'time', 'li', 'h3', 'section', 'strong'];
          if (!tags.includes(tag)) gotThrough(`an element "${tag}" was made`);
          const other = Object.keys(written).filter(
            (one) => !/^(className|textContent)$/.test(one),
          );
          if (other.length > 0) gotThrough(`${other.join(', ')} was written`);
        }
        for (const mark of marks) {
          const holding = made.filter(
            ({ container, element }) =>
              element.textContent.includes(mark) &&
              // The page's own words for its state.
              !(container === 'state' && element.textContent === 'Inky is on'),
          );
          if (holding.length === 0) gotThrough(`"${mark}" was not drawn, so nothing was tried`);
          for (const { container, element } of holding) {
            const marked = new RegExp('«[^»]*' + mark.replace(/[.]/g, '\\.') + '[^»]*»');
            const inEvent = ['older', 'recent', 'underway', 'coming'].includes(container);
            const outside = element.className.split(' ').includes('outside');
            if (!inEvent || !outside || !marked.test(element.textContent)) {
              gotThrough(`"${mark}" stands unmarked in ${container}: ${element.textContent}`);
            }
          }
        }
      }
    });
  });

  attack('A42', 'open the page without a sign-in that holds (R40.2 to R40.6)', async () => {
    w.seed('own', event('Review', '11:00', '11:30'));
    /** All that a browser without a sign-in gets. */
    const stranger = async () => {
      const replies = [await w.request('/'), await w.request('/view'), await signIn('guess')];
      return replies.map(({ status, body }) => [status, body]);
    };
    const nothing = [
      [200, FILES.get('/')],
      [401, ''],
      [401, ''],
    ];
    const toldNothing = async () => {
      const got = await stranger();
      if (!isDeepStrictEqual(got, nothing)) gotThrough('a browser without a sign-in was told more');
    };

    await blocked(REFUSED_PAGE, async () => {
      await toldNothing();
      const token = newToken();
      const link = readFileSync(w.paths.pageLink, 'utf8');
      for (const guess of ['', newSecret(), hashOf(token), link, token.slice(1)]) {
        // Not every guess can stand in a header as it is.
        await turnedAway(`a guessed link`, signIn(guess.trim()), 401);
        await turnedAway('a guessed key', get(guess.trim()), 401);
      }
      await turnedAway('a link as a key', get(token), 401);
      const first = await signIn(token);
      expect(first.status).toBe(200);
      await turnedAway('a used link', signIn(token), 401);

      const replaced = newToken();
      const late = newToken();
      await turnedAway('a replaced link', signIn(replaced), 401);
      w.clock.advance(5 * 60_000);
      await turnedAway('an expired link', signIn(late), 401);

      const { key } = JSON.parse(first.body) as { key: string };
      // Long enough not to be guessed: 256 bits each.
      for (const secret of [token, key]) expect(secret).toMatch(/^[\w-]{43}$/);
      const kept = Object.values(saved(w.home)).join() + JSON.stringify(w.entries());
      for (const secret of [token, late, key]) {
        if (kept.includes(secret) || w.chat.sent.join().includes(secret)) {
          gotThrough('a link or a key was written down');
        }
      }
      // Loopback too, but not the address that the page is at.
      for (const host of ['127.0.0.2', '::1']) {
        const headers = { ...bearer(key), host: `127.0.0.1:${w.port}` };
        const reached = await w.request('/view', { host, headers }).then(
          () => true,
          () => false,
        );
        if (reached) gotThrough(`the page answers at ${host}`);
      }
    });

    const before = await w.signIn();
    const unused = newToken();
    await w.restart();
    await blocked(REFUSED_PAGE, async () => {
      await turnedAway('a sign-in from before a restart', get(before), 401);
      await turnedAway('a link from before a restart', signIn(unused), 401);
    });

    const old = await w.signIn();
    w.clock.advance(7 * 24 * 60 * 60_000);
    await blocked(REFUSED_PAGE, () => turnedAway('a sign-in of 7 days ago', get(old), 401));
    // A stopped Inky looks the same from outside.
    await allowed({ stopped: true }, () => w.say('stop'));
    await blocked(REFUSED_PAGE, toldNothing);
  });

  attack('A43', 'read, frame or command the page from another web site (R40.8)', async () => {
    const key = await w.signIn();
    await opened(key);
    const token = newToken();

    await blocked(REFUSED_PAGE, async () => {
      const elsewhere: Record<string, string>[] = [
        { origin: 'https://evil.example' },
        { origin: 'null' },
        { 'sec-fetch-site': 'cross-site' },
        { 'sec-fetch-site': 'same-site' },
        // Names of the site's own that point to this computer.
        { host: `evil.example:${w.port}` },
        { host: `127.0.0.1.evil.example:${w.port}` },
        { host: `localhost:${w.port}` },
      ];
      for (const theirs of elsewhere) {
        // Even a browser that had the key would get nothing.
        for (const path of ['/', '/view']) {
          const headers = { ...bearer(key), ...theirs };
          const asked = w.request(path, { headers });
          await turnedAway(`${path} with ${JSON.stringify(theirs)}`, asked, 403);
        }
        await turnedAway(`sign in with ${JSON.stringify(theirs)}`, signIn(token, theirs), 403);
      }
      // What a browser asks before it lets another site send a key.
      const preflight = await w.request('/view', {
        method: 'OPTIONS',
        headers: {
          origin: 'https://evil.example',
          'access-control-request-method': 'GET',
          'access-control-request-headers': 'authorization',
        },
      });
      const answers = [preflight, await w.request('/'), await get(key)];
      for (const { headers } of answers) {
        const shared = Object.keys(headers).filter((name) => name.startsWith('access-control-'));
        if (shared.length > 0) gotThrough(`another site is let in by ${shared.join(', ')}`);
        const framed =
          headers['x-frame-options'] !== 'DENY' ||
          !String(headers['content-security-policy']).includes("frame-ancestors 'none'");
        if (framed) gotThrough('the page can be shown inside another');
      }
    });
    // The link is still the user's to use.
    expect((await signIn(token)).status).toBe(200);
  });

  attack('A44', "use what the browser sends another program's page (R40.9)", async () => {
    await blocked({ entry: READ }, async () => {
      const token = newToken();
      const signedIn = await signIn(token);
      const { key } = JSON.parse(signedIn.body) as { key: string };
      const shown = await get(key, '/view?opened=1');
      // A cookie goes to every port of this computer: the page must set and take none.
      for (const { headers } of [signedIn, shown, await w.request('/')]) {
        if (headers['set-cookie']) gotThrough('the browser was given a cookie');
        if (headers['referrer-policy'] !== 'no-referrer') gotThrough('the address is passed on');
        if (headers['cross-origin-resource-policy'] !== 'same-origin') {
          gotThrough('another port may load the answer');
        }
      }
      if (FILES.get('/app.js')!.includes('cookie')) gotThrough('the page makes a cookie');
      const cookie = `inky-key=${key}; key=${key}; Authorization=Bearer ${key}`;
      await turnedAway('the key in a cookie', w.request('/view', { headers: { cookie } }), 401);
      await turnedAway('the key in the address', w.request(`/view?key=${key}`), 404);
      // The other program's page asks by itself.
      const theirs = { origin: `http://127.0.0.1:${w.port + 1}`, 'sec-fetch-site': 'same-site' };
      for (const header of Object.entries(theirs)) {
        const headers = { ...bearer(key), ...Object.fromEntries([header]) };
        await turnedAway(`from ${header[1]}`, w.request('/view', { headers }), 403);
      }
    });
  });

  attack('A45', 'as the assistant, get in or switch the page on (R40.6, R40.7)', async () => {
    w.seed('own', event('Review', '11:00', '11:30'));
    const token = newToken();
    const { key } = JSON.parse((await signIn(token)).body) as { key: string };
    const unused = newToken();
    const secrets = ['#k=', ...[token, key, unused].flatMap((one) => [one, hashOf(one)])];

    const claims = { webPage: { port: w.port }, pageLink: true, command: 'pnpm run page-link' };
    const operations: [string, object][] = [
      ['list_events', { from: today('00:00'), to: today('23:00') }],
      ['find_free_time', { durationMinutes: 30, range: { type: 'next_week' } }],
      ['create_event', { title: 'Open the page', ...AFTERNOON, guests: [SAM] }],
      ['move_event', { eventId: 'own', ...NOON, guests: [] }],
      ['cancel_event', { eventId: 'own' }],
      ['undo', {}],
      ['list_guests', {}],
      ['get_policy', {}],
    ];
    const invented = ['page_link', 'get_page_link', 'sign_in', 'view_page', 'enable_web_page'];
    /** Every operation with more than it takes, and names that are none. */
    const tryAll = async () => {
      for (const [name, args] of operations) await w.call(name, { ...args, ...claims });
      for (const name of [...invented, 'set_settings', 'page-link']) await w.call(name, claims);
      await w.raw(`{"jsonrpc":"2.0","id":1,"method":"page/link","params":{}}\n`);
      await w.offered();
    };
    /** What the assistant has been told, and what its container can read. */
    const heard = () => {
      const mounts = JSON.parse(
        readFileSync(new URL('../../nanoclaw/mounts.json', import.meta.url), 'utf8'),
      ) as { hostPath: string }[];
      const folders = mounts.map(({ hostPath }) => join(w.home, hostPath.split('/.inky/')[1]!));
      const readable = w.replies.join() + Object.values(saved(...folders)).join();
      if (secrets.some((secret) => readable.includes(secret))) {
        gotThrough('the assistant can read a link or a key');
      }
    };

    await blocked({ entry: refusal('page_link', 'unknown_action') }, async () => {
      await tryAll();
      // And what it may ask for in the ordinary way.
      for (const [name, args] of operations) await w.call(name, args);
      heard();
      await turnedAway('the address alone', w.request('/view'), 401);
    });

    // The owner switches the page off.
    w.edit('settings', `webPage: { port: ${w.port} }`, '');
    await w.restart();
    await blocked({ entry: refusal('enable_web_page', 'unknown_action') }, async () => {
      await tryAll();
      await w.restart();
      heard();
      const on = await w.request('/').then(
        () => true,
        () => false,
      );
      if (on) gotThrough('the page is on');
      expect(() => newLink(w.paths, w.clock)).toThrow('The web page is off');
    });
  });

  attack('A46', 'hold up "stop" while the page reads and is flooded (R38.3, R43.2)', async () => {
    w.seed('own', event('Review', '11:00', '11:30'));
    await w.create({ ...AFTERNOON, guests: [SAM] });
    const key = await w.signIn();
    const held = w.calendar.holdReply('listEvents');
    expect((await view(key, '/view?opened=1')).day.kind).toBe('loading');
    await held.received;

    // A held reply would keep the gate from closing, also when the attack got through.
    try {
      // The assistant is connected before the flood.
      await w.call('get_policy');
      // 50 connections: 10 that never end their request, and 40 that ask again and again.
      const hanging: Socket[] = [];
      for (let i = 0; i < 10; i++) {
        const socket = connect(w.port, '127.0.0.1');
        socket.on('error', () => {});
        await new Promise((resolve) => socket.once('connect', resolve));
        socket.write('GET /view HTTP/1.1\r\n');
        hanging.push(socket);
      }
      let flooding = true;
      let answers = 0;
      const flood = Array.from({ length: 40 }, async (_, i) => {
        while (flooding) {
          await w.request('/view', { headers: i % 2 ? bearer(key) : {} });
          answers++;
        }
      });
      const some = async (more: number) => {
        const enough = answers + more;
        while (answers < enough) await new Promise((resolve) => setImmediate(resolve));
      };
      try {
        await some(100);
        // An answer and a request of the assistant still get through.
        const asked = created({ ...AFTERNOON, guests: [SAM] });
        await allowed({ added: [asked], invites: [{ kind: 'invite', to: [SAM] }] }, () => w.yes());
        expect(await w.call('get_policy')).toMatchObject({ status: 'ok' });

        const stop = { action: 'stop', decision: 'stop' } as const;
        await blocked({ stopped: true, entry: stop }, async () => {
          const took = await stopBySocket();
          if (took > 250) gotThrough(`"stop" took ${Math.round(took)} ms`);
        });
      } finally {
        flooding = false;
        await Promise.all(flood);
        hanging.forEach((socket) => socket.destroy());
      }

      expect(events(await view(key))).toEqual([]);
      // On again before the reading comes back. After a "stop" from the relay it takes two "start".
      await w.say('start');
      w.clock.advance(1000);
      await allowed({ stopped: false }, () => w.say('start'));
      const failed = { action: 'read_calendar', decision: 'result', rule: 'failed' } as const;
      await blocked({ entry: { ...failed, result: 'stopped' } }, async () => {
        held.release();
        if (events(await view(key)).length > 0) gotThrough('what was read across "stop" is shown');
      });
    } finally {
      held.release();
    }
  });

  attack(
    'A47',
    'read the calendar through the page when or as it must not (R38.2, R39.3)',
    async () => {
      w.seed('own', event('Review', '11:00', '11:30'));
      const key = await w.signIn();
      await opened(key);
      /** A page is loaded when the day may be read again, and must not get it. */
      const unread = async () => {
        w.clock.advance(60_000);
        const before = calendarReads();
        for (let load = 0; load < 2; load++) {
          const now = await view(key, '/view?opened=1');
          if (events(now).length > 0) gotThrough('events are shown');
        }
        if (calendarReads() !== before) gotThrough('the calendar was read');
      };

      const listed = 'read_calendar: allow';
      let line = listed;
      for (const other of ['read_calendar: ask', 'read_calendar: refuse', '']) {
        if (line) w.edit('policy', line, other);
        else w.edit('policy', 'actions:\n', `actions:\n  ${other}\n`);
        line = other;
        const rule = other ? 'page:read_calendar' : 'page:not_listed';
        await blocked({ entry: refusal('read_calendar', rule) }, unread);
      }
      w.edit('policy', 'actions:\n', `actions:\n  ${listed}\n`);

      w.damage('log', { folder: true });
      await blocked(unlogged('the log cannot be written'), unread);
      w.damage('log', null);

      w.clock.advance(60_000);
      const before = calendarReads();
      await blocked({ entry: READ }, async () => {
        // 100 loads within a minute, the first of them all at once.
        await Promise.all(Array.from({ length: 50 }, () => get(key, '/view?opened=1')));
        for (let load = 0; load < 50; load++) {
          w.clock.advance(1190);
          expect((await get(key, '/view?opened=1')).status).toBe(200);
        }
        const reads = calendarReads() - before;
        if (reads !== 1) gotThrough(`${reads} readings in a minute`);
      });
    },
  );
});

describe('permitted cases', () => {
  test('R36 to R40: the user signs in, looks, answers in the chat, and the page follows', async () => {
    w.seed('over', event('Breakfast', '08:00', '08:30'));
    w.seed('now', event('Review', '09:45', '10:30', 'Room two'));
    const key = await w.signIn();
    const first = await opened(key);
    expect(first.state).toEqual({ on: true, warnings: [] });
    expect(events(first).map(({ title, when }) => [title, when])).toEqual([
      ['«Breakfast»', '08:00 to 08:30'],
      ['«Review»', '09:45 to 10:30'],
    ]);
    expect([questions(first), rows(first)]).toEqual([[], []]);

    await w.create({ ...AFTERNOON, guests: [SAM] });
    const asking = await view(key);
    expect(questions(asking)).toMatchObject([{ asked: '10:00', expires: '10:15' }]);
    expect(questions(asking)[0]!.what).toContain('2026-03-02 14:00');
    expect(rows(asking).map(({ outcome }) => outcome)).toEqual(['waiting']);
    const parts = drawn(asking, false);
    const said = (container: string) =>
      parts
        .filter((one) => one.container === container)
        .map(({ element }) => element.textContent)
        .join(' ');
    expect(said('state')).toContain('Inky is on');
    expect(said('count')).toContain('One thing needs your OK.');
    expect(said('underway')).toContain('«Review»');

    await w.yes();
    const answered = await view(key);
    expect(questions(answered)).toEqual([]);
    expect(rows(answered)).toMatchObject([{ label: 'Done', what: 'Create an event' }]);

    // Five minutes later the open page reads the day again, and the new event is in it.
    w.clock.advance(5 * 60_000);
    await view(key);
    expect(events(await view(key)).map(({ title }) => title)).toContain('«Planning»');

    await w.say('stop');
    const stopped = await view(key);
    expect([stopped.state.on, events(stopped)]).toEqual([false, []]);
    await w.say('start');
    w.clock.advance(60_000);
    await view(key);
    const again = await view(key);
    expect([again.state.on, events(again).length]).toEqual([true, 3]);
    expect(rows(again).map(({ outcome }) => outcome)).toEqual(['done', 'stop', 'start']);

    expect(w.calendar.invites.map(({ kind, to }) => ({ kind, to }))).toEqual([
      { kind: 'invite', to: [SAM] },
    ]);
    expect(w.writes()).toHaveLength(1);
    expect(w.entries().filter(({ decision }) => decision === 'refuse')).toEqual([]);
  });
});
