// Whom a new event invites (R7.9): each guest is an address, or a name in the owner's list.

import { UNCHANGED } from '../../block.ts';
import { shortened, shown } from '../../message.ts';
import type { Settings } from '../../settings.ts';

const MAX_LISTED = 5;

type Guest = { email: string; flagged: boolean };

export type Lookup =
  | { ok: true; guests: Guest[] }
  | ({ ok: false; rule: 'guest_unknown' | 'guest_ambiguous' } & {
      message: string;
    });

const lower = (value: string) => value.toLowerCase();

/** Tells of an address whether it is missing from the owner's list, which a question then says. */
export function notListed(list: Settings['guests']): (email: string) => boolean {
  const listed = new Set(list.map(({ email }) => lower(email)));
  return (email) => !listed.has(lower(email));
}

/** An address is taken as it is; a name must match exactly one address of the owner's list. */
export function lookUpGuests(asked: readonly string[], list: Settings['guests']): Lookup {
  const flagged = notListed(list);
  const guests = new Map<string, Guest>();
  for (const guest of asked) {
    let email = guest;
    if (!guest.includes('@')) {
      const name = lower(guest.trim());
      const matches = new Map(
        list
          .filter((entry) => {
            const full = lower(entry.name.trim());
            return full === name || full.split(/\s+/)[0] === name;
          })
          .map((entry) => [lower(entry.email), entry]),
      );
      if (matches.size !== 1) {
        const rule = matches.size === 0 ? 'guest_unknown' : 'guest_ambiguous';
        const who =
          matches.size === 0
            ? `Nobody in your guest list matches ${shortened(guest)}.`
            : `${shortened(guest)} matches several people in your guest list: ${[
                ...matches.values(),
              ]
                .slice(0, MAX_LISTED)
                .map((entry) => `${shown(entry.name)} ${shown(entry.email)}`)
                .join(', ')}.`;
        return {
          ok: false,
          rule,
          message: `${who} Who is meant? Give the full name or the address. ${UNCHANGED}`,
        };
      }
      [email] = [...matches.values()].map((entry) => entry.email);
    }
    guests.set(lower(email), { email, flagged: flagged(email) });
  }
  return { ok: true, guests: [...guests.values()] };
}
