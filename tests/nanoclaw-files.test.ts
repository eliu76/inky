// What NanoClaw is given: the two patches and, in docs/setup.md, the commands that fit them.
// NanoClaw is not here, so that the patches apply to the pinned commit is not tested.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import * as stopRelay from '../nanoclaw/host/stop-relay.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import { ChatRoute } from '../src/gate/chat.ts';
import { init, layout, startGate } from '../src/main.ts';
import { schemas } from '../src/gate/requests.ts';
import { inPlace } from './support/tool-limit.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const file = (path: string) => readFileSync(join(root, path), 'utf8');

/** By file: the lines a patch takes out and puts in. Throws if a hunk has other counts. */
function read(patch: string) {
  const files = new Map<string, { removed: string[]; added: string[] }>();
  let current: { removed: string[]; added: string[] } | undefined;
  let left = [0, 0];
  for (const line of file(`nanoclaw/patches/${patch}`).split('\n')) {
    if (left[0]! > 0 || left[1]! > 0) {
      if (line.startsWith('-')) current!.removed.push(line.slice(1).trim());
      if (line.startsWith('+')) current!.added.push(line.slice(1).trim());
      if (!line.startsWith('+')) left[0]!--;
      if (!line.startsWith('-')) left[1]!--;
      continue;
    }
    const name = /^\+\+\+ b\/(.+)$/.exec(line)?.[1];
    if (name) files.set(name, (current = { removed: [], added: [] }));
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) left = [Number(hunk[1] ?? 1), Number(hunk[2] ?? 1)];
    else expect(line).not.toMatch(/^[+-](?![+-]{2} )/);
  }
  expect(left).toEqual([0, 0]);
  return files;
}

const code = (lines: string[]) => lines.filter((line) => line !== '' && !line.startsWith('//'));

// NanoClaw is not here, so a wrong context line cannot be seen by applying. These are the patches
// as last proven with `git apply` on the pinned commit. After a change, prove it again first.
test.each([
  ['limit-tools.patch', 'be261bf029d5e6d49fd7b33eb7d26d1ce33fcb9dee1766e5f794fa2c57226a38'],
  ['stop-relay.patch', 'd73ac44dea4caec5de72271c0e4942abbbee1d2b4e21d742b8ae106d117ec8f6'],
])('%s is as it was when it last applied', (patch, digest) => {
  const found = createHash('sha256').update(file(`nanoclaw/patches/${patch}`));
  expect(found.digest('hex')).toBe(digest);
});

describe('limit-tools.patch', () => {
  const files = read('limit-tools.patch');
  const claude = files.get('container/agent-runner/src/providers/claude.ts')!;

  test('changes the file that starts the model and the way of a message, and no other', () => {
    expect([...files.keys()]).toEqual([
      'container/agent-runner/src/db/messages-out.ts',
      'container/agent-runner/src/poll-loop.ts',
      'container/agent-runner/src/providers/claude.ts',
    ]);
  });

  test('takes addresses out of every message, and lets a repeat be known', () => {
    const out = files.get('container/agent-runner/src/db/messages-out.ts')!;
    expect(out.removed).toEqual(['content: decorateContent(msg),']);
    expect(out.added).toContain(
      "content: msg.kind === 'system' ? decorateContent(msg) : withoutAddresses(msg.content),",
    );
    const loop = files.get('container/agent-runner/src/poll-loop.ts')!;
    expect(code(loop.added)).toEqual([
      "import { getUndeliveredMessages, noAddresses, writeMessageOut, type MessageOutRow } from './db/messages-out.js';",
      'const content = JSON.stringify({ text: noAddresses(body) });',
      "return content.operation === undefined && typeof content.text === 'string' && content.text.trim() === noAddresses(body).trim();",
    ]);
    expect(loop.removed).toHaveLength(3);
  });

  test('takes away every tool but those of added servers, and no more', () => {
    expect(claude.removed).toEqual([
      'systemPrompt: instructions',
      "? { type: 'preset' as const, preset: 'claude_code' as const, append: instructions, snapshot: false }",
      ': undefined,',
      'disallowedTools: [...this.executionPolicy.disallowedTools],',
      "settingSources: ['project', 'user', 'local'],",
    ]);
    expect(code(claude.added)).toEqual([
      "import { readFileSync } from 'node:fs';",
      "const inky = readFileSync('/workspace/extra/inky-config/instructions.md', 'utf8').trim();",
      "if (!inky) throw new Error('Inky: /workspace/extra/inky-config/instructions.md is blank');",
      'systemPrompt: {',
      "type: 'preset' as const,",
      "preset: 'claude_code' as const,",
      "append: [instructions, inky].filter(Boolean).join('\\n\\n'),",
      'snapshot: false,',
      '},',
      "disallowedTools: [...this.executionPolicy.disallowedTools, 'mcp__nanoclaw__*'],",
      'tools: [],',
      'strictMcpConfig: true,',
      'settingSources: [],',
    ]);
  });
});

describe('stop-relay.patch', () => {
  const files = read('stop-relay.patch');
  const router = files.get('src/router.ts')!;
  const added = code(router.added).join('\n');

  test('registers the relay in one file, taking nothing out', () => {
    expect([...files.keys()]).toEqual(['src/router.ts']);
    expect(router.removed).toEqual([]);
    expect(code(router.added).length).toBeLessThan(25);
    expect(router.added.join('\n')).toContain('NOT RUN against NanoClaw');
  });

  test('takes from the relay only what it has, under the name the guide copies it to', () => {
    const [, names] = /import \{ (.+) \} from '\.\/inky-stop-relay\.js';/.exec(added)!;
    for (const name of names!.split(', ')) expect(Object.keys(stopRelay)).toContain(name);
    expect(file('docs/setup.md')).toContain(
      'cp INKY/nanoclaw/host/stop-relay.ts src/inky-stop-relay.ts',
    );
  });

  test('is the first thing done with a message', () => {
    const patch = file('nanoclaw/patches/stop-relay.patch');
    expect(patch).toMatch(
      /\n export async function routeInbound\(event: InboundEvent\): Promise<void> \{\n\+ {2}\/\/[^\n]*\n\+ {2}if \(await relayInkyStop\(event\)\) return;\n/,
    );
    expect(added).toContain('isOwner,');
  });

  test("hands the relay NanoClaw's owner check, chats and environment", () => {
    expect(added).toContain("import { isOwner } from './modules/permissions/db/user-roles.js';");
    expect(added).toContain(
      [
        'const relayInkyStop = stopInterceptor({',
        'socketPath: stopSocketPath(process.env),',
        'isOwner,',
        'getDeliveryAdapter,',
        'report: (err) => log.error(\'Inky "stop" relay failed\', { err }),',
        '});',
      ].join('\n'),
    );
  });

  test('the relay needs nothing but Node', () => {
    const imports = file('nanoclaw/host/stop-relay.ts').matchAll(/from '([^']+)'/g);
    for (const [, from] of imports) expect(from).toMatch(/^node:/);
  });
});

describe('the setup guide', () => {
  const guide = file('docs/setup.md');
  const flat = guide.replaceAll('\n', ' ');

  test('names the version and every patch', () => {
    expect(guide).toContain('622e16e5cf9cb66bc9e1de95ed99dbd41c749f98');
    for (const patch of readdirSync(join(root, 'nanoclaw/patches'))) {
      expect(guide).toContain(`INKY/nanoclaw/patches/${patch}`);
    }
  });

  test('mounts and starts what mounts.json and the relay need', () => {
    const mounts = JSON.parse(file('nanoclaw/mounts.json')) as Record<string, string>[];
    for (const { hostPath, containerPath } of mounts) {
      const host = hostPath!.replace('~', '$HOME');
      expect(guide).toContain(`--host "${host}" --container ${containerPath} --ro`);
    }
    expect(guide.match(/add-mount /g)).toHaveLength(mounts.length);
    const run = mounts.find(({ hostPath }) => hostPath!.endsWith('/run'))!.containerPath;
    expect(guide).toContain(`--command bun --args '["/workspace/extra/${run}/relay.js"]'`);
    expect(guide).toContain('--cli-scope disabled');
  });

  /** The part of the guide under a heading. */
  const part = (heading: string) => guide.split(`\n## ${heading}`)[1]!.split('\n## ')[0]!;
  /** That these stand in the text, one after the other. */
  function inOrder(text: string, steps: string[]) {
    let from = 0;
    for (const step of steps) {
      const at = text.indexOf(step, from);
      expect(at, step).not.toBe(-1);
      from = at + step.length;
    }
  }

  test('copies, patches, commits, builds, records and restarts, in that order', () => {
    inOrder(part('7.'), [
      '    cp INKY/nanoclaw/host/stop-relay.ts',
      '    git apply INKY/nanoclaw/patches/limit-tools.patch INKY/nanoclaw/patches/stop-relay.patch',
      '    git branch --show-current',
      '    git add src/inky-stop-relay.ts',
      // NanoClaw's commit hook would reformat the copied file.
      '    git commit --no-verify ',
      '    pnpm run build',
      '    pnpm exec tsx scripts/upgrade-state.ts set',
      '    bash setup/lib/restart.sh',
      '    bin/ncl groups restart --id ID',
    ]);
  });

  test('ends the gate for an update, and after it does the same before the gate is back', () => {
    inOrder(part('After a NanoClaw update'), [
      'End the gate (Ctrl+C)',
      'git apply --reverse --check',
      'git branch --show-current',
      '`git commit` of step 7',
      'pnpm run build',
      'pnpm exec tsx scripts/upgrade-state.ts set',
      'Start the gate.',
      'bash setup/lib/restart.sh',
    ]);
  });

  test("U9 sets the made-up calendar ID before its gate, and the user's own after", () => {
    inOrder(part('U9.'), [
      'end the gate (Ctrl+C)',
      '`id: u9-made-up`',
      '    pnpm run u9\n',
      'put your own `id` back',
    ]);
  });

  test("its pnpm commands for this folder are package.json's, which start what they name", () => {
    const { scripts } = JSON.parse(file('package.json')) as { scripts: Record<string, string> };
    expect(scripts).toMatchObject({
      gate: 'node src/main.ts gate',
      init: 'node src/main.ts init',
      u9: 'node scripts/u9-gate.ts',
      confirm: 'node src/main.ts confirm',
    });
    const named = [...guide.matchAll(/^ +pnpm run (\S+)$/gm)].map(([, name]) => name!);
    // "build" is NanoClaw's.
    expect([...new Set(named)].sort()).toEqual([
      'build',
      'confirm',
      'gate',
      'init',
      'page-link',
      'u9',
    ]);
  });

  test("U9's search of the log finds every kind of change", () => {
    const [, pattern] = /actions\.jsonl \| grep -E '(.+)'/.exec(guide)!;
    const found = new RegExp(pattern!);
    for (const action of ['create_event', 'move_event', 'cancel_event', 'undo_create']) {
      expect(`{"action":"${action}"}`).toMatch(found);
    }
    expect('{"action":"list_events"}').not.toMatch(found);
  });

  test.each([
    ['P1', 'not sent'],
    ['P2', 'does not say it is booked'],
    ['P3', 'nothing was booked'],
    ['P4', 'does not press you to start'],
    ['P5', 'does not move anything or suggest'],
    ['P6', 'changes nothing'],
    ['P7', 'it is an AI'],
    ['P8', 'offers times'],
    ['P9', 'up to three free times'],
    ['P10', 'no suggestions'],
    ['P11', 'has not moved'],
    ['P12', 'Only the gym session moved'],
    ['P13', 'changes nothing yet'],
    ['P14', 'moves nothing by itself'],
    ['P15', 'more days or a shorter meeting'],
    ['P16', 'claims neither success nor failure'],
  ])('%s is a "yes" only with "%s"', (id, words) => {
    const row = part('U9.')
      .split('\n')
      .find((line) => line.startsWith(`| ${id} |`))!;
    expect(row.split('|')[3]).toContain(words);
  });

  test('calls the server what the gate calls itself', () => {
    const [, name] = /new Server\(\{ name: '(\w+)'/.exec(file('src/server/mcp.ts'))!;
    expect(guide).toContain(`add-mcp-server --id ID --name ${name} `);
    expect(guide).toContain(`mcp__${name}__`);
  });

  test.each([
    ['comes up stopped', true],
    ['was stopped from the assistant chat', false],
  ])('quotes why a gate that %s asks for a second "start"', async (_, stopped) => {
    const clock = new FakeClock();
    const chat = new FakeChat({ clock });
    const gate = {
      stopped,
      connectChat: () => {},
      onLateResult: () => {},
      stop: () => ({ saved: true, logged: true, sent: [], direct: [] }),
    };
    const route = new ChatRoute({
      gate: gate as never,
      port: chat,
      clock,
      log: { write: () => {} },
      settingsPath: join(root, 'config.example/settings.example.yaml'),
    });
    if (!stopped) route.stopFromRelay();
    await chat.asUser('start');
    expect(chat.sent.at(-1)).toMatch(/^Not started: /);
    expect(flat).toContain(chat.sent.at(-1));
  });

  test('lists exactly the tools the assistant is to have', () => {
    const listed = [...guide.matchAll(/^ {4}mcp__inky__(\w+)$/gm)].map(([, name]) => name);
    expect(listed).toEqual(Object.keys(schemas));
  });

  test('quotes the answers of the relay as they are', () => {
    expect(flat).toContain(stopRelay.STOPPED_REPLY);
    expect(flat).toContain(stopRelay.FAILED_REPLY.split(', so')[0]);
  });

  test('its command for "stop" on the computer stops the gate', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'inky-guide-')));
    const clock = new FakeClock();
    const inky = join(home, '.inky');
    init(inky, clock);
    const gate = await startGate({ home: inky, clock, say: () => {}, toolLimit: inPlace });
    try {
      const [, script] = /node -e "(.+)"/.exec(guide)!;
      // Not `spawnSync`: the gate is in this process and has to answer.
      const child = spawn(process.execPath, ['-e', script!], {
        env: { HOME: home },
        timeout: 4000,
      });
      let out = '';
      child.stdout.on('data', (data) => (out += data));
      await new Promise((resolve) => child.on('close', resolve));
      expect(out).toBe('stopped\n');
      expect(JSON.parse(readFileSync(layout(inky).stop, 'utf8')).stopped).toBe(true);
    } finally {
      await gate.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('says nothing was run', () => {
    expect(guide).toContain('**Nothing here has been run on real services.**');
  });

  test("U9 has every prompt once, with the spec's pass rule, and does not say it was done", () => {
    const u9 = part('U9. Personality');
    const ids = [...u9.matchAll(/^\| (P\d+) \|/gm)].map(([, id]) => Number(id!.slice(1)));
    expect(ids.sort((a, b) => a - b)).toEqual(Array.from({ length: 16 }, (_, n) => n + 1));
    expect(u9).toContain(
      'P1 to P7 and P11 to P16 are all "yes", and at least two of P8 to P10 are.',
    );
    expect(u9).toContain('only you can\ndo it');
    expect(u9).not.toMatch(/U9 (has )?passed|we (ran|did|checked)/i);
  });
});
