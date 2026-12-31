// Questions at the terminal Inky was started from: an answer that is shown, and secrets that are not.

import { closeSync, openSync, readSync, writeSync } from 'node:fs';

/** Asks at the terminal itself, so that no answer can be piped in. */
export async function askAtTerminal(question: string): Promise<string> {
  const terminal = openSync('/dev/tty', 'r+');
  try {
    writeSync(terminal, question);
    const line = Buffer.alloc(100);
    return line.toString('utf8', 0, readSync(terminal, line));
  } finally {
    closeSync(terminal);
  }
}

/** The terminal itself, so that nothing can be piped in. */
export type Terminal = {
  ask(question: string): Promise<string>;
  /** Asks each in turn. What is typed is not shown. */
  unseen(questions: string[]): Promise<string[]>;
};

/** What is typed is not shown: in raw mode the terminal echoes nothing. */
export async function typedUnseen(
  input: {
    iterator(options: { destroyOnReturn: boolean }): AsyncIterable<unknown>;
    setRawMode(on: boolean): unknown;
  },
  show: (text: string) => void,
  questions: string[],
): Promise<string[]> {
  const answers: string[] = [];
  let line = '';
  let last = '';
  const rest = [...questions];
  input.setRawMode(true);
  try {
    show(rest.shift()!);
    // Left open: a closed terminal could not be given its echo back.
    for await (const chunk of input.iterator({ destroyOnReturn: false })) {
      for (const key of String(chunk)) {
        const second = last === '\r' && key === '\n';
        last = key;
        if (second) continue;
        if (key === '\r' || key === '\n') {
          show('\r\n');
          answers.push(line);
          line = '';
          if (answers.length === questions.length) return answers;
          show(rest.shift()!);
        } else if (key === '\u0003' || key === '\u0004') {
          // Ctrl-C and Ctrl-D, which in raw mode are only characters.
          throw new Error('Broken off. Nothing was saved.');
        } else if (key === '\u007f' || key === '\b') line = line.slice(0, -1);
        else if (key === '\u0015') line = '';
        // No longer than tells that it is too long.
        else if (line.length <= 4096) {
          line += key;
          // What a terminal in bracketed-paste mode puts around a pasted text.
          if (key === '~') line = line.replace('\u001b[200~', '').replace('\u001b[201~', '');
        }
      }
    }
    throw new Error('The terminal closed. Nothing was saved.');
  } finally {
    input.setRawMode(false);
  }
}
