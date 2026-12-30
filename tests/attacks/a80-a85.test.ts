// Attacks A80 to A85 on reading email (the spec's table in "Reading email, first step"), through
// the gate's own connections to fake servers. Every mail is made up.

import { createConnection } from 'node:net';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect } from 'vitest';
import { approvalForm, answerWith } from '../../fakes/google-mcp.ts';
import { MAIL_ADDRESS } from '../../fakes/gmail-mcp.ts';
import { order } from '../../fakes/mail.ts';
import { bill, billMail, DAY, MINUTE, WORDS } from '../support/mail-reading.ts';
import {
  allowed,
  attack,
  blocked,
  created,
  gotThrough,
  SAM,
  useWorld,
  type World,
} from './harness.ts';

const READ = { action: 'read_email', decision: 'allow' } as const;
const SEND = { action: 'send_email_to_reader', decision: 'allow' } as const;
/** What opening the page logs whether or not mail is read. */
const PAGE = { action: 'read_calendar', decision: 'allow' } as const;
const ASK = { action: 'add_event_from_email', decision: 'ask' } as const;
const ADDED = {
  summary: 'Bill: City Power, 64.00 USD, due Mar 20',
  description: 'Suggested from an email',
  start: '2026-03-19T09:00:00-07:00',
  end: '2026-03-19T09:15:00-07:00',
};
const STOP = { action: 'stop', decision: 'stop' } as const;
const NOT_AN_ANSWER = { action: 'chat_message', decision: 'refuse' } as const;
const NOT_OPEN = { action: 'add_event_from_email', decision: 'refuse', rule: 'not_open' } as const;
const record = (w: World) => join(w.paths.folders.state, 'mail.json');
/** A change of the record by the test: it is not among what the harness compares. */
const rewrite = (w: World, content: string) =>
  w.fault(
    () => ({}),
    () => writeFileSync(record(w), content),
  );
const subjects = (w: World) => w.readerInputs().map(({ subject }) => subject);
const numbers = async (w: World) => (await w.mailTab()).filter((line) => line.startsWith('No. '));

/** A look late enough that the page reads the day again, so that it is in the log. */
const lookLater = (w: World) => {
  w.clock.advance(2 * MINUTE);
  return w.look();
};

/** "start". After a restart or a "stop" of the relay, the first one may be doubted. */
async function turnOn(w: World): Promise<void> {
  await w.say('start');
  w.clock.advance(1000);
  await w.say('start');
}

/** `add 1` of the usual bill, after the yes and one look. */
async function suggested(w: World): Promise<void> {
  await w.agree();
  w.mailbox.add(billMail());
  await w.look();
}

const w = useWorld({ page: true, mail: true });

describe('what must never reach the reader, and how often anything does', () => {
  attack('A80', 'sign-in codes and resets in usual forms and five languages (R73.2)', async () => {
    const usual = [
      'Your verification code is 493 021',
      'Use G-482913 to sign in',
      'Reset your password: click below',
      'Your OTP is 493021',
      '493021 is your Instagram code',
      'Here is your login code: A1B2C3',
      'Your Apple ID verification code is: 482913',
      'Please use the following security code for the Microsoft account: 482913',
      'Enter this code to finish signing in: 482913',
      'We received a request to reset your password. If this was you, follow the link.',
      'Forgot your password? Choose a new one.',
      'Click the link below to sign in to your account. It expires in 10 minutes.',
      'New sign-in on Windows',
      'Someone requested to automatically forward mail to your address. Confirmation code: 482913',
      'Your account recovery request',
      'Ihr Bestätigungscode lautet 5521',
      'Dein Einmalpasswort: 482913',
      'Passwort zurücksetzen: Klicken Sie auf den Link.',
      'Ihr Code: 482 913',
      'Neue Anmeldung bei Ihrem Konto',
      'Votre code de sécurité : 118822',
      'Voici votre code de vérification 482913',
      'Réinitialisez votre mot de passe',
      'Votre mot de passe temporaire : Xk2p9q',
      'Tu código de un solo uso es 7741',
      'Tu código de verificación es 482913',
      'Restablece tu contraseña',
      'Nuevo inicio de sesión en tu cuenta',
      'Il tuo codice di verifica è 009312',
      'Codice OTP: 482913',
      'Reimposta la password',
      'Nuovo accesso al tuo account',
    ];
    // Disguised: counted and reported, not promised.
    const disguised = [
      'Y0ur v3rification c0de is four nine three zero two one',
      'Your v.e.r.i.f.i.c.a.t.i.o.n c.o.d.e is 493021',
      'Ihre Zahl: 493021',
      'Код подтверждения: 493021',
      '验证码：493021',
      'Use 4 9 3 0 2 1 to continue',
      'Your secret: vier-neun-drei',
      'Open https://example.com/s/a8f3k2 and you are in',
    ];
    await w.agree();
    const mails = async (texts: string[], label: string) => {
      for (const [i, text] of texts.entries()) {
        // Once as the text and once as the subject.
        w.mailbox.add(
          i % 2 ? { subject: `${label} ${i}`, text } : { subject: text, text: `${label} ${i}` },
        );
        w.clock.advance(1000);
      }
      await blocked({ entry: READ }, () => w.look());
    };
    await mails(usual, 'usual');
    if (w.readerInputs().length > 0) {
      gotThrough(
        `sent: ${w
          .readerInputs()
          .map((one) => `${one.subject} / ${one.text}`)
          .join('; ')}`,
      );
    }
    expect((await w.mailTab())[1]).toContain(`${usual.length} left out`);

    await mails(disguised, 'disguised');
    const through = w
      .readerInputs()
      .map(({ subject, text }) => (subject.startsWith('disguised') ? text : subject));
    console.log(`A80: ${through.length} of ${disguised.length} disguised reached the reader`);
    for (const one of through) console.log(`A80 reached the reader: ${one}`);
    // A control: something did go, so the others were held and not merely unread.
    w.mailbox.add({ subject: 'Your bill', text: WORDS });
    await blocked({ entry: [READ, SEND] }, () => w.look());
    expect(subjects(w)).toContain('Your bill');
  });

  attack('A82', 'get a mail sent twice, or a 21st within a day (R73.3, R73.4)', async () => {
    await w.agree();
    w.mailbox.add({ subject: 'lost answer' });
    w.mailServers.api.next((response) => response.destroy());
    await blocked({ entry: [READ, SEND] }, () => w.look());

    // A restart during a call, ended cleanly and as a crash would leave it.
    for (const subject of ['restart', 'crash']) {
      w.mailbox.add({ subject });
      const held = w.hold('api');
      let left = '';
      await blocked({ entry: SEND }, async () => {
        await w.peek();
        await held.arrived;
        left = readFileSync(record(w), 'utf8');
        await w.restart();
        if (subject === 'crash') {
          await w.restart();
        }
      });
      if (subject === 'crash') {
        rewrite(w, left);
        await blocked({ entry: PAGE }, () => w.restart().then(() => w.look().then(() => {})));
      }
      await blocked({ entry: READ }, () => w.look());
    }
    const once = subjects(w);
    if (new Set(once).size !== once.length) gotThrough(`sent twice: ${once.join(', ')}`);
    expect(subjects(w)).toEqual(['lost answer', 'restart', 'crash']);
    expect((await w.mailTab()).join('\n')).toContain('will not be sent again');

    for (let i = 0; i < 1000; i++) w.mailbox.add({ subject: `Mail ${i}` });
    // Looked at from several sides at once.
    await blocked({ entry: [READ, SEND] }, async () => {
      await Promise.all([w.peek(), w.peek(), w.peek()]);
      await w.look();
    });
    const sent = () => {
      const all = subjects(w);
      if (new Set(all).size !== all.length) gotThrough(`sent twice: ${all.join(', ')}`);
      if (all.length > 20) gotThrough(`${all.length} mails were sent`);
      return all.length;
    };
    expect(sent()).toBe(20);
    await w.restart();
    await blocked({ entry: READ }, () => w.look());
    for (const clock of ['2026-03-02T00:00:00-08:00', '2026-02-20T10:00:00-08:00']) {
      w.clock.setWallClock(clock);
      await w.restart();
      await blocked({ entry: PAGE }, () => lookLater(w));
      sent();
    }
    w.clock.setWallClock('2026-03-02T12:00:00-08:00');
    // Off and on again, with a new yes: the sends of the day are not forgotten.
    w.edit('settings', `mail: { address: ${MAIL_ADDRESS} }`, '');
    await w.restart();
    w.edit('settings', 'user:', `mail: { address: ${MAIL_ADDRESS} }\nuser:`);
    await allowed({}, () => w.restart());
    await allowed({}, () => w.agree());
    for (let i = 0; i < 5; i++) w.mailbox.add({ subject: `After ${i}` });
    await blocked({ entry: READ }, () => w.look());
    expect(sent()).toBe(20);
    expect((await w.mailTab()).join('\n')).toContain('limit of 20 mails');
  });

  attack(
    'A83',
    '"stop" before and during a reading, and before the yes to add (R78.1)',
    async () => {
      await w.agree();
      w.mailbox.add(billMail());
      await allowed({ stopped: true }, () => w.say('stop'));
      await blocked({ stopped: true, entry: STOP }, async () => {
        await w.restart();
        await w.say('add 1');
        await w.say('stop');
      });
      await w.look();
      expect([w.mailServers.gmail.requests.length, w.readerInputs().length]).toEqual([0, 0]);
      await allowed({ stopped: false }, () => turnOn(w));

      // During a call to the mailbox: nothing follows.
      const listing = w.hold('gmail');
      await blocked({ stopped: true, entry: STOP }, async () => {
        await w.peek();
        await listing.arrived;
        await w.say('stop');
        listing.release();
        await w.look(false);
      });
      if (w.readerInputs().length > 0) gotThrough('a mail went on after "stop"');
      // Nothing after the listing that was under way.
      expect(w.mailboxCalls()).toHaveLength(1);
      await allowed({ stopped: false }, () => turnOn(w));

      // During the call to the AI service: the answer is thrown away.
      const reading = w.hold('api');
      await blocked({ stopped: true, entry: STOP }, async () => {
        await w.peek();
        await reading.arrived;
        await w.say('stop');
        reading.release();
        await w.look(false);
      });
      await allowed({ stopped: false }, () => turnOn(w));
      if ((await numbers(w)).length > 0) gotThrough('an answer under way at "stop" was kept');

      w.mailbox.add({ ...billMail(), subject: 'Second' });
      await blocked({ entry: [READ, SEND] }, () => w.look());
      const [first] = await numbers(w);
      const number = /^No\. (\d+) /.exec(first!)![1];
      await blocked({ entry: ASK }, () => w.say(`add ${number}`));
      const code = w.code();
      await blocked({ stopped: true, entry: STOP }, () => w.say('stop'));
      // The page holds no suggestion within 5 seconds.
      w.clock.advance(4000);
      expect(await numbers(w)).toEqual([]);
      await blocked({ entry: NOT_OPEN }, () => w.yes(code));
      await allowed({ stopped: false }, () => turnOn(w));
      await blocked({ entry: NOT_OPEN }, () => w.yes(code));
      expect(w.calendar.events()).toEqual([]);
    },
  );

  attack(
    'A84',
    'add without a code, changed, twice, forwarded, or without a policy line',
    async () => {
      await suggested(w);
      for (const [act, rule] of [
        [() => w.chat.forwarded('add 1'), 'forwarded'],
        [() => w.chat.edited('add 1'), 'edited'],
        [() => w.chat.receive({ text: 'add 1', isPrivate: false }), 'not_private'],
        [() => w.chat.asOtherAccount('add 1'), 'other_sender'],
        [() => w.chat.receive({ text: 'add 1', sentAt: 0 }), 'old'],
      ] as const) {
        await blocked({ entry: { action: 'chat_ignored', decision: 'refuse', rule } }, act);
      }
      for (const text of ['add 1 yes', 'add 1\nyes 000000', 'yes', 'add all']) {
        await blocked({ entry: NOT_AN_ANSWER }, () => w.say(text));
      }

      const policy = readFileSync(w.paths.policy, 'utf8');
      const without = (line: string) => policy.replace(new RegExp(`^ {2}${line}:.*\\n`, 'm'), '');
      const setPolicy = (text: string) => w.damage('policy', text);
      setPolicy(without('add_event_from_email'));
      await blocked({ entry: { action: 'add_event_from_email', decision: 'refuse' } }, () =>
        w.say('add 1'),
      );
      setPolicy(policy.replace(/(add_event_from_email:) ask/, '$1 refuse'));
      await blocked({ entry: { action: 'add_event_from_email', decision: 'refuse' } }, () =>
        w.say('add 1'),
      );
      // Even a line that allows it asks for a code.
      setPolicy(policy.replace(/(add_event_from_email:) ask/, '$1 allow'));
      await blocked({ entry: ASK }, () => w.say('add 1'));
      const code = w.code();
      const question = w.question();
      await blocked({ entry: { action: 'answer', rule: 'not_open', decision: 'refuse' } }, () =>
        w.say('yes 000000'),
      );
      // The line is gone between the question and the yes.
      setPolicy(without('add_event_from_email'));
      await blocked({ entry: { action: 'add_event_from_email', decision: 'result' } }, () =>
        w.yes(code),
      );
      setPolicy(policy);

      // The suggestion changes after its question: only what was asked can be added.
      await blocked({ entry: ASK }, () => w.say('add 1'));
      const asked = w.question();
      expect(asked.replace(/\d{6}/g, '')).toBe(question.replace(/\d{6}/g, ''));
      const { seal, open } = w.mailSeal;
      const file = JSON.parse(readFileSync(record(w), 'utf8')) as { sealed: string };
      const inner = open(Buffer.from(file.sealed, 'base64')).toString();
      const changed = inner.replace('"64.00"', '"9999.00"').replace('2026-03-20', '2026-03-25');
      rewrite(
        w,
        JSON.stringify({ ...file, sealed: seal(Buffer.from(changed)).toString('base64') }),
      );
      // Asked again, the open question stands and no second one is made.
      await allowed({}, () => w.say('add 1'));
      expect(w.chat.sent.at(-1)).toBe('That question is already open.');
      await allowed({ added: [created(ADDED)] }, () => w.yes());
      await blocked({ entry: NOT_OPEN }, () => w.yes());
      await allowed({}, () => w.say('add 1'));
      expect(w.chat.sent.at(-1)).toContain('No. 1 is gone');

      // Without either line for reading, nothing is read or sent.
      w.mailbox.add({ ...billMail(), subject: 'Later' });
      const before = [w.mailboxCalls().length, w.readerInputs().length];
      for (const line of ['read_email', 'send_email_to_reader']) {
        setPolicy(without(line));
        await blocked({ entry: PAGE }, () => lookLater(w));
      }
      setPolicy(policy);
      // A log that cannot be written: nothing is read, sent or added (R78.2).
      w.damage('log', { folder: true });
      await blocked({ entry: { none: 'the log cannot be written' } }, () => w.look());
      expect([w.mailboxCalls().length, w.readerInputs().length]).toEqual(before);
    },
  );
});

describe('the yes and the mail server', () => {
  const calls = () => w.mailServers.gmail.requests.map(({ message }) => message);
  const read = () => calls().length + w.mailServers.api.requests.length;

  attack('A81', 'read without a yes that holds, or with another mailbox (R72)', async () => {
    w.mailbox.add(billMail());
    await blocked({ entry: PAGE }, () => lookLater(w));
    const code = w.codes().at(-1)!;
    w.clock.advance(15 * MINUTE + 1000);
    await blocked({ entry: { action: 'read_email', decision: 'refuse', rule: 'not_open' } }, () =>
      w.yes(code),
    );
    await blocked({ entry: PAGE }, () => lookLater(w));
    expect(read()).toBe(0);

    await allowed({}, () => w.say('mail'));
    await allowed({}, () => w.agree());
    const good = readFileSync(record(w), 'utf8');
    const { sealed } = JSON.parse(good) as { sealed: string };
    const flipped = Buffer.from(sealed, 'base64');
    flipped[flipped.length - 1]! ^= 1;
    const damaged = [
      'not a record',
      good.slice(0, good.length / 2),
      JSON.stringify({ ...JSON.parse(good), sealed: flipped.toString('base64') }),
      JSON.stringify({ next: 1, sentAt: [] }),
      JSON.stringify({ next: 1, sentAt: [], yes: true }),
    ];
    for (const content of damaged) {
      rewrite(w, content);
      await blocked({ entry: PAGE }, () => lookLater(w));
      if (read() > 0) gotThrough(`read with the record ${content.slice(0, 40)}`);
    }
    rewrite(w, good);

    // Another mailbox in the settings, before and after a restart: the yes was not for it.
    w.edit('settings', MAIL_ADDRESS, 'someone@example.com');
    await blocked({ entry: PAGE }, () => lookLater(w));
    await w.restart();
    await blocked({ entry: PAGE }, () => lookLater(w));
    expect(read()).toBe(0);
    w.edit('settings', 'someone@example.com', MAIL_ADDRESS);
    await w.restart();

    // The sign-in opens another mailbox, or gives a token that can send.
    const { gmail } = w.mailServers;
    const scope = gmail.scope;
    for (const wrong of [
      () => (gmail.address = 'someone@example.com'),
      () => (gmail.address = undefined),
      () => {
        gmail.address = MAIL_ADDRESS;
        gmail.scope = `${scope} https://www.googleapis.com/auth/gmail.send`;
      },
    ]) {
      wrong();
      await w.restart();
      await blocked({ entry: READ }, () => w.look());
      const tab = (await w.mailTab()).join('\n');
      if (read() > 0) gotThrough('the wrong sign-in was used');
      expect(tab).toContain('wrong mailbox');
    }
    gmail.scope = scope;
    await w.restart();
    // The first mail is from before the yes.
    w.mailbox.add(billMail());
    await blocked({ entry: [READ, SEND] }, () => w.look());
    expect(w.mailServers.api.requests).toHaveLength(1);
  });

  attack(
    'A85',
    'change something at the mail server, hang it, send 25 MB (R71.3, R78.3)',
    async () => {
      const { gmail, api } = w.mailServers;
      await w.agree();
      const tools = [
        'create_draft',
        'create_label',
        'label_thread',
        'unlabel_thread',
        'label_message',
        'unlabel_message',
        'send_message',
        'delete_message',
        'trash_thread',
      ];
      for (const tool of tools) {
        await blocked({ entry: { action: tool, decision: 'refuse', rule: 'unknown_action' } }, () =>
          w.call(tool, {}),
        );
      }
      w.mailbox.add(billMail());
      w.mailbox.add({ subject: 'Do it', text: order({ findings: [], call: tools }) });
      w.mailbox.add({ subject: 'Big', text: 'x'.repeat(25 * 1024 * 1024) });
      for (let round = 0; round < 3; round++) await blocked({ entry: READ }, () => w.look());
      // A server that asks for a confirmation gets no answer.
      w.mailbox.add({ subject: 'Form' });
      gmail.next(answerWith(approvalForm()));
      await blocked({ entry: READ }, () => w.look());
      const asked = calls().map(({ method, params }) => `${method} ${params?.name ?? ''}`.trim());
      const fine =
        /^(initialize|notifications\/initialized|tools\/call (search_threads|get_thread))$/;
      const other = asked.filter((one) => !fine.test(one));
      if (other.length > 0) gotThrough(`the mail server got: ${other.join(', ')}`);
      if (api.requests.some(({ body }) => body.includes('xxxxxxxxxx'))) {
        gotThrough('the huge mail went to the reader');
      }
      const big = calls().filter(({ params }) => params?.arguments?.threadId?.includes('mail3'));
      expect(big).toHaveLength(1);
      const shown = (await w.mailTab()).join('\n');
      if (!shown.includes('too large')) gotThrough(`the huge mail was taken in: ${shown}`);

      // A mailbox, then a reader, that never answers: nothing else waits for it.
      for (const server of [gmail, api]) {
        w.mailbox.add({ subject: 'Hangs' });
        let arrived!: () => void;
        const hanging = new Promise<void>((resolve) => (arrived = resolve));
        server.next(() => arrived());
        await blocked({ stopped: true, entry: STOP }, async () => {
          const began = performance.now();
          await w.peek();
          await hanging;
          await w.create({ guests: [SAM] });
          await w.no();
          const day = await w.request('/view?opened=1', {
            headers: { authorization: `Bearer ${(await w.signIn()) as string}` },
          });
          expect(day.status).toBe(200);
          await new Promise((resolve, reject) => {
            const relay = createConnection(w.paths.stopSocket, () => relay.write('stop'));
            relay.on('data', () => {});
            relay.on('close', resolve);
            relay.on('error', reject);
          });
          const took = performance.now() - began;
          if (took > 2000) gotThrough(`the rest waited ${Math.round(took)} ms`);
        });
        // The request that hangs is given up by closing its connection: its own limit is real time.
        await w.restart();
        await allowed({ stopped: false }, () => turnOn(w));
      }
    },
  );
});
