// The message before events (R64). Titles and places are outside text: marked, on the line of
// their event, and replaced whole if something in them could be tapped.

import { formatRfc3339 } from '../../../time.ts';
import { shortened, tappable } from '../../message.ts';
import type { Coming } from './coming.ts';

const MAX_LINES = 10;
// The two marks around a title or a place count.
const MAX_TITLE = 100 + 2;
const MAX_PLACE = 60 + 2;
/** Of a text, what is looked through: far more than is shown, so that a huge one costs little. */
const MAX_CHECKED = 1000;
const HIDDEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/** As `tappable`, also for look-alike forms and with hidden characters taken out. */
function canBeTapped(value: string): boolean {
  const start = value.slice(0, MAX_CHECKED);
  return [start, start.replace(HIDDEN, '')].some(
    (one) => tappable(one) || tappable(one.normalize('NFKC')),
  );
}

const outside = (value: string, max: number, hidden: string) =>
  canBeTapped(value) ? hidden : shortened(value, max);

function line({ start, title, place }: Coming, zone: string): string {
  const time = formatRfc3339(new Date(start), zone).slice(11, 16);
  const what =
    title === '' ? '(no title)' : outside(title, MAX_TITLE, '(title not shown, see your calendar)');
  const where =
    place === '' ? '' : `, at ${outside(place, MAX_PLACE, '(place not shown, see your calendar)')}`;
  return `${time}: ${what}${where}`;
}

/** One message for all that is due, in the order given. It fits a message at any length. */
export function comingText(coming: Coming[], zone: string): string {
  const left = coming.length - MAX_LINES;
  return [
    `Hello! Coming up on your calendar (${zone}).`,
    'Text between « and » is not from Inky.',
    ...coming.slice(0, MAX_LINES).map((one) => line(one, zone)),
    ...(left > 0 ? [`And ${left} more. See your calendar.`] : []),
  ].join('\n');
}
