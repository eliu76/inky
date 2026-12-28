// The one-time link that signs one browser in to the web page (R40.3). The command writes only the
// hash of its token into control/, which no container gets, and the running gate is not asked.

import { readFileSync, unlinkSync } from 'node:fs';
import { READ, replaceFile, withFile } from './files.ts';
import { loadSettings } from './gate/settings.ts';
import type { Clock } from './types.ts';
import { hashOf, newSecret, pageAddress } from './web/server.ts';

const LINK_MS = 5 * 60_000;

/** A new link, which ends an unused earlier one. Throws if the page is not switched on. */
export function newLink(paths: { settings: string; pageLink: string }, clock: Clock): string {
  const loaded = loadSettings(paths.settings);
  if (!loaded.ok) throw new Error(`The settings are invalid (${loaded.reason}): there is no link.`);
  const { webPage } = loaded.settings;
  if (!webPage) {
    throw new Error(
      'The web page is off. To switch it on, add "webPage: { port: 8737 }" to settings.yaml and restart the gate.',
    );
  }
  const token = newSecret();
  const expires = clock.now().getTime() + LINK_MS;
  replaceFile(paths.pageLink, JSON.stringify({ sha256: hashOf(token), expires }));
  return `${pageAddress(webPage.port)}/#k=${token}`;
}

/** True once for the token of the link in `path`, within its time. */
export function claim(path: string, token: string, clock: Clock): boolean {
  try {
    const link = JSON.parse(withFile(path, READ, (fd) => readFileSync(fd, 'utf8')));
    const left = link.expires - clock.now().getTime();
    // Not more than a link lasts, so that a clock that was set back does not prolong it.
    if (link.sha256 !== hashOf(token) || !(left > 0 && left <= LINK_MS)) return false;
    // Gone before the yes. If it cannot be removed, the answer is no.
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}
