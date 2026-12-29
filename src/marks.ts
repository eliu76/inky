// How many parts a reply has, looked at before it is parsed: that bounds what parsing it can cost.
// Each connection sets its own limit.

/**
 * Where a reply has more than `max` commas and opening brackets, or -1. Strings are stepped over,
 * so that what a text says does not count.
 */
export function tooManyMarksAt(text: string, max: number): number {
  let marks = 0;
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code === 34) {
      // To the quote that ends the string: one after an even number of backslashes.
      for (;;) {
        at = text.indexOf('"', at + 1);
        // Never closed: parsing fails on it.
        if (at < 0) return -1;
        let before = at - 1;
        while (text.charCodeAt(before) === 92) before--;
        if ((at - before) % 2 === 1) break;
      }
      // `,`, `[` and `{`.
    } else if ((code === 44 || code === 91 || code === 123) && ++marks > max) {
      return at;
    }
  }
  return -1;
}
