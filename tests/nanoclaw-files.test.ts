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
  ['limit-tools.patch', 'b458aa9f94642f3a5bc201039bc29ab6c21bf084f7fd2fc0eb374c50baad09fd'],
  ['stop-relay.patch', 'd73ac44dea4caec5de72271c0e4942abbbee1d2b4e21d742b8ae106d117ec8f6'],
])('%s is as it was when it last applied', (patch, digest) => {
  const found = createHash('sha256').update(file(`nanoclaw/patches/${patch}`));
  expect(found.digest('hex')).toBe(digest);
});

describe('limit-tools.patch', () => {
  const files = read('limit-tools.patch');
  const claude = files.get('container/agent-runner/src/providers/claude.ts')!;

  test('changes the one file that starts the model', () => {
    expect([...files.keys()]).toEqual(['container/agent-runner/src/providers/claude.ts']);
  });

  test('takes away every tool but those of added servers, and no more', () => {
    expect(claude.removed).toEqual([
      'disallowedTools: [...this.executionPolicy.disallowedTools],',
      "settingSources: ['project', 'user', 'local'],",
    ]);
    expect(code(claude.added)).toEqual([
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

  test('copies, patches, builds and restarts, in that order', () => {
    const steps = [
      'cp INKY/nanoclaw/host/stop-relay.ts',
      'git apply INKY/nanoclaw/patches/limit-tools.patch INKY/nanoclaw/patches/stop-relay.patch',
      'pnpm run build',
      'bash setup/lib/restart.sh',
      'bin/ncl groups restart --id ID',
    ];
    const at = steps.map((step) => guide.indexOf(`    ${step}`));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  test('calls the server what the gate calls itself', () => {
    const [, name] = /new Server\(\{ name: '(\w+)'/.exec(file('src/server/mcp.ts'))!;
    expect(guide).toContain(`add-mcp-server --id ID --name ${name} `);
    expect(guide).toContain(`mcp__${name}__`);
  });

  test('quotes why a "start" has to be sent twice, as the gate says it', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'inky-guide-')));
    const clock = new FakeClock();
    init(home, clock);
    const told: string[] = [];
    try {
      // A gate that comes up stopped, and one that is stopped through the relay.
      for (const stopped of [true, false]) {
        const chat = new FakeChat({ clock });
        const route = new ChatRoute({
          gate: {
            stopped,
            connectChat: () => {},
            onLateResult: () => {},
            stop: () => ({ saved: true, logged: true, sent: [], direct: [] }),
          } as never,
          port: chat,
          clock,
          log: { write: () => {} },
          settingsPath: layout(home).settings,
        });
        if (!stopped) route.stopFromRelay();
        await chat.asUser('start');
        told.push(chat.sent.at(-1)!);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
    const flat = guide.replaceAll('\n', ' ');
    for (const text of told) {
      expect(text).toMatch(/^Not started: /);
      expect(flat).toContain(text);
    }
  });

  test('lists exactly the tools the assistant is to have', () => {
    const listed = [...guide.matchAll(/^ {4}mcp__inky__(\w+)$/gm)].map(([, name]) => name);
    expect(listed).toEqual(Object.keys(schemas));
  });

  test('quotes the answers of the relay as they are', () => {
    const flat = guide.replaceAll('\n', ' ');
    expect(flat).toContain(stopRelay.STOPPED_REPLY);
    expect(flat).toContain(stopRelay.FAILED_REPLY.split(', so')[0]);
  });

  test('its command for "stop" on the computer stops the gate', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'inky-guide-')));
    const clock = new FakeClock();
    const inky = join(home, '.inky');
    init(inky, clock);
    const gate = await startGate({ home: inky, clock, say: () => {} });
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

  test('says nothing was run, and keeps U9 for later', () => {
    expect(guide).toContain('**Nothing here has been run on real services.**');
    expect(guide).toMatch(/## U9\. Personality\n\nThis check comes with the personality step\.\n$/);
  });
});
