import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

/** Asks git about the patterns alone, so that tracked and missing files are judged the same. */
function checkIgnore(path: string, ...flags: string[]) {
  const run = spawnSync(
    'git',
    ['-c', 'core.excludesFile=/dev/null', 'check-ignore', '--no-index', ...flags, path],
    { cwd: root, encoding: 'utf8' },
  );
  expect(run.error).toBeUndefined();
  return run;
}

describe('version control exclusions (R6.6)', () => {
  test.each([
    'local/anything',
    'local/state/chat-offset.json',
    'local/config/policy.yaml',
    'actions.jsonl',
    'state/actions.jsonl',
    'stop.json',
    'state/stop.json',
    'undo.json',
    'state/undo.json',
    'limit.json',
    'state/limit.json',
    'telegram.json',
    'state/telegram.json',
    'settings.yaml',
    'config/settings.yaml',
    'inky.sock',
    'control/stop.sock',
    'gate.log',
    'mail.json',
    'state/mail-secrets',
    '.env',
  ])('ignores %s', (path) => {
    const run = checkIgnore(path, '-v');
    expect(run.status).toBe(0);
    // The rule must come from this repository, not from one machine's settings.
    expect(run.stdout.startsWith('.gitignore:')).toBe(true);
  });

  test.each([
    'policy.yaml',
    '.env.example',
    'config.example/settings.example.yaml',
    'src/gate/log.ts',
    'src/local/file.ts',
    'src/mail/secrets.ts',
  ])('does not ignore %s', (path) => {
    expect(checkIgnore(path).status).toBe(1);
  });

  test('keeps the earlier exclusions', () => {
    const lines = readFileSync(`${root}.gitignore`, 'utf8').split('\n');
    expect(lines).toEqual(
      expect.arrayContaining([
        '.env',
        '.env.*',
        '!.env.example',
        '*.pem',
        'credentials*.json',
        'token*.json',
        'node_modules/',
        '__pycache__/',
        '*.log',
      ]),
    );
  });
});
