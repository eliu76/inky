import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const scanned = ['fakes', 'tests', 'config.example', 'examples'];

const reserved = /(^|\.)(example\.(com|org|net)|example)$/i;
const address = /[\w.%+-]+@((?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*)/gi;

const realAddresses = (text: string) =>
  [...text.matchAll(address)]
    .filter(([, domain]) => !reserved.test(domain))
    .map(([match]) => match);

describe('made-up data (R9.6)', () => {
  test('tells reserved domains from others', () => {
    // Joined here so that this file passes its own scan.
    const outside = ['someone@' + 'mail.test.io', 'a@' + 'notexample.com', 'b@' + 'example.com.io'];
    expect(realAddresses(outside.join(' '))).toEqual(outside);
    expect(realAddresses('a@example.com b@x.example.org c@example.net d@shop.example.')).toEqual(
      [],
    );
  });

  test('fakes, tests and examples use only reserved email domains', () => {
    const files = scanned
      .map((dir) => join(root, dir))
      .filter((dir) => existsSync(dir))
      .flatMap((dir) => readdirSync(dir, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
    expect(files.length).toBeGreaterThan(0);

    const found = files.flatMap((file) =>
      realAddresses(readFileSync(file, 'utf8')).map((a) => `${relative(root, file)}: ${a}`),
    );
    expect(found).toEqual([]);
  });
});
