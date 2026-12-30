// R1.6: only the gate's own path can reach a calendar connection. The check reads the source.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterAll, describe, expect, test } from 'vitest';
import { TelegramChat } from '../src/chat/telegram.ts';

const source = fileURLToPath(new URL('../src', import.meta.url));
/** The only files that may use the network. */
const NETWORK = ['chat/telegram.ts', 'google/http.ts'];
/**
 * All that src/ may import from outside itself: these packages, and of each only these values.
 * A type may be any of a listed module. A new entry is added here only after a review.
 */
const SDK = '@modelcontextprotocol/sdk';
const PACKAGES: Record<string, string[]> = {
  [`${SDK}/server/index.js`]: ['Server'],
  [`${SDK}/shared/stdio.js`]: ['serializeMessage'],
  [`${SDK}/shared/transport.js`]: [],
  [`${SDK}/types.js`]: ['ErrorCode', 'ListToolsRequestSchema', 'McpError'],
  yaml: ['isMap', 'isScalar', 'parseDocument', 'visit'],
  zod: ['z'],
};
const PACKAGE_NAMES = Object.keys(PACKAGES);
/**
 * The modules of Node that any file may import. Not among them: what reaches the network or loads
 * a module by a text, and the timers that the fake timers of the tests do not move.
 */
const NODE = ['async_hooks', 'crypto', 'fs', 'os', 'path', 'url'].map((name) => `node:${name}`);
/** Only for the network files. `node:net` is also for the server, to listen. */
const NETWORK_NODE = ['node:http', 'node:https'];
/**
 * Globals that reach the network, or hand out any module. `AbortSignal` is one of them for its
 * `timeout`, a timer that the tests do not move: only the network files need it.
 */
const GLOBALS = ['fetch', 'WebSocket', 'EventSource', 'getBuiltinModule', 'AbortSignal'];
// The global object holds every global, under any name that can be put together. Rather than follow
// each way to it, src/ may not use it at all, nor what hands it out or builds code from a text.
/** Names that may appear nowhere, also not as the name of a property. */
const NEVER = [
  'globalThis',
  'global',
  'Reflect',
  'getOwnPropertyDescriptor',
  'getOwnPropertyDescriptors',
  // Every function has one, and through it `Function`.
  'constructor',
  'Function',
  '__proto__',
  '__lookupGetter__',
  'mainModule',
];
/** All of `process` that src/ uses. It holds `getBuiltinModule` and more. */
const PROCESS = ['argv', 'cwd', 'env', 'exit', 'exitCode', 'on', 'pid', 'umask'];
/**
 * Every place where src/ takes a property by a name that is not written out, as it stands there.
 * Such a name can be any text, also `constructor`. A new one is added here only after a review.
 */
const COMPUTED: Record<string, string[]> = {
  'time.ts': ['parts[part.type]', 'WEEKDAYS[new Date(dateMs(date)).getUTCDay()]'],
  'gate/approvals.ts': ['(value as Record<string, unknown>)[key]'],
  'gate/connect.ts': ['process.env[name]'],
  'gate/decide.ts': ['rule[subject]'],
  'gate/gate.ts': ['REFUSALS[reason as keyof typeof REFUSALS]'],
  'gate/log.ts': ['entry[name]', 'record[name]'],
  'gate/message.ts': ['LIMIT_REMEDY[context.limited.why]'],
  'gate/blocks/calendar/question.ts': [
    'weekdays[weekdayOf(date)]',
    'actions[action]',
    'actions[proposal.action]',
    'ASKED_AGAIN[context.again]',
  ],
  'gate/blocks/calendar/event.ts': ['ID_LETTERS[byte % 32]'],
  'gate/blocks/calendar/index.ts': ['schemas[name]', 'descriptions[name]'],
  'gate/blocks/calendar/read.ts': ['NOT_READ[kind]'],
  'gate/blocks/calendar/undo-store.ts': ['all[at]'],
  'gate/blocks/calendar/problems.ts': ['CALENDAR_FAILED[kind]'],
  'gate/blocks/calendar/perform.ts': ['CALENDAR_FAILED[error.kind]'],
  'gate/blocks/calendar/approved.ts': ['WHY[why]'],
};
/**
 * All that the file of the chat connection exports. It may use the network, so a new export could be
 * a way for any other file to send a request.
 */
const CHAT = 'chat/telegram.ts';
const CHAT_EXPORTS = [
  'MAX_TEXT_LENGTH',
  'MAX_REPLY_BYTES',
  'MAX_SEARCH_BYTES',
  'MAX_REPLY_MARKS',
  'TelegramTiming',
  'TelegramFault',
  'TelegramOptions',
  'TelegramSendError',
  'TelegramChat',
];
/**
 * By class of that file, all the members that another file can reach. Every other one has a name
 * that starts with "#": also a field, or a method of an error, could send a request.
 */
const CHAT_MEMBERS: Record<string, string[]> = {
  TelegramSendError: ['certainlyNotSent'],
  TelegramChat: ['onMessage', 'send', 'close'],
};
/** These listen, for the assistant and for "stop": of `node:net` they have only what that takes. */
const LISTENS = ['server/mcp.ts', 'server/stop-socket.ts'];
/** The one file that serves the web page. Of `node:http` it has `createServer` and types only. */
const PAGE_SERVER = ['web/server.ts'];
/** All that a file of the page may import from outside its folder. */
const PAGE_MAY = ['node:crypto', 'node:http'];
/** What reads a mail may import nothing through which it could act (R73.1). */
const READER = 'mail/anthropic.ts';
const READER_MAY = ['google/http.ts', 'mail/types.ts', 'zod'];
/**
 * What of mail/ reaches a service or opens what is sealed: all but its types. Outside mail/, only
 * these may import it.
 */
const MAIL_USERS = ['gate/connect.ts', 'main.ts'];
/** Typed secrets must not be echoed: this file has `process.stdin`, and no other has. */
const TERMINAL = ['main.ts'];
/** Every list above that lets something through, under the name that a failure shows. */
const LISTS: Record<string, string[]> = {
  'network files': NETWORK,
  packages: PACKAGE_NAMES,
  ...PACKAGES,
  'modules of Node': NODE,
  'modules of Node for the network files': NETWORK_NODE,
  process: PROCESS,
  ...COMPUTED,
  'exports of the chat': CHAT_EXPORTS,
  ...CHAT_MEMBERS,
  'files that listen': LISTENS,
  'the page server': PAGE_SERVER,
  'modules of the page': PAGE_MAY,
  'imports of the mail reader': READER_MAY,
  'users of the mail connections': MAIL_USERS,
  'files that read the terminal': TERMINAL,
};

/** True for an import of `createServer`, and of the type `Socket`, and of nothing else. */
function onlyListens(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  const bindings = clause?.namedBindings;
  if (!clause || clause.name || !bindings || !ts.isNamedImports(bindings)) return false;
  return bindings.elements.every((one) => {
    const name = (one.propertyName ?? one.name).text;
    return name === 'createServer' || (name === 'Socket' && (one.isTypeOnly || clause.isTypeOnly));
  });
}

/** True for an import of `createServer`, and of types of `node:http`, and of nothing else. */
function onlyServes(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  const bindings = clause?.namedBindings;
  if (!clause || clause.name || !bindings || !ts.isNamedImports(bindings)) return false;
  const types = ['IncomingMessage', 'Server', 'ServerResponse'];
  return bindings.elements.every((one) => {
    const name = (one.propertyName ?? one.name).text;
    const typeOnly = one.isTypeOnly || clause.isTypeOnly;
    return name === 'createServer' || (types.includes(name) && typeOnly);
  });
}

const isCalendar = (path: string) => path.split(sep).join('/').startsWith('calendar/');
/** What sends to Google, which only the calendar's connections may use. */
const isGoogle = (path: string) => /^google(\/|$)/.test(path.split(sep).join('/'));

/**
 * The one file of the calendar folder that other files may get values from. So that it can hand on
 * no connection, it may import and export again types only.
 */
const TYPES = 'calendar/types.ts';
const CONNECT = 'gate/connect.ts';
const GATE = 'gate/gate.ts';

/** True if `name` is what `new` makes, and the result goes into `new Gate` or nowhere. */
function intoTheGate(name: ts.Identifier): boolean {
  let node: ts.Node = name;
  while (ts.isPropertyAccessExpression(node.parent)) node = node.parent;
  if (!ts.isNewExpression(node.parent) || node.parent.expression !== node) return false;
  node = node.parent;
  if (ts.isExpressionStatement(node.parent)) return true;
  // Up through what only chooses between values, to a property of the argument of `new Gate`. An
  // assignment is a binary expression too, and would keep the connection.
  const choosing = [
    ts.SyntaxKind.QuestionQuestionToken,
    ts.SyntaxKind.BarBarToken,
    ts.SyntaxKind.AmpersandAmpersandToken,
  ];
  while (
    ts.isConditionalExpression(node.parent) ||
    ts.isParenthesizedExpression(node.parent) ||
    (ts.isBinaryExpression(node.parent) && choosing.includes(node.parent.operatorToken.kind))
  ) {
    node = node.parent;
  }
  const property = node.parent;
  if (!ts.isPropertyAssignment(property) || property.name.getText() !== 'calendar') return false;
  const made = property.parent.parent;
  return ts.isNewExpression(made) && made.expression.getText() === 'Gate';
}

/**
 * True where `serveAssistant` is declared, imported under its own name, or called with the narrow
 * object. Anywhere else it could get another name, under which the call would not be checked.
 */
function servesNarrowly(name: ts.Identifier, file: string): boolean {
  const { parent } = name;
  if (ts.isImportSpecifier(parent)) return !parent.propertyName;
  if (ts.isFunctionDeclaration(parent)) return file === 'server/mcp.ts';
  if (!ts.isCallExpression(parent) || parent.expression !== name) return false;
  const [api] = parent.arguments;
  return !!api && ts.isCallExpression(api) && api.expression.getText() === 'assistantApi';
}

/** The names of the values that an import or export declaration takes, or `*` for all of them. */
function valuesTaken(node: ts.ImportDeclaration | ts.ExportDeclaration): string[] {
  if (ts.isExportDeclaration(node)) {
    if (node.isTypeOnly) return [];
    const clause = node.exportClause;
    if (!clause || !ts.isNamedExports(clause)) return ['*'];
    return clause.elements
      .filter((one) => !one.isTypeOnly)
      .map((one) => (one.propertyName ?? one.name).text);
  }
  const clause = node.importClause;
  if (!clause || clause.isTypeOnly) return [];
  const bindings = clause.namedBindings;
  const rest = clause.name ? ['default'] : [];
  if (!bindings) return rest;
  if (ts.isNamespaceImport(bindings)) return [...rest, '*'];
  const named = bindings.elements.filter((one) => !one.isTypeOnly);
  return [...rest, ...named.map((one) => (one.propertyName ?? one.name).text)];
}

/** True where `self` names a property, as in `guest.self`, and not the global of that name. */
function namesProperty(name: ts.Identifier): boolean {
  const { parent } = name;
  return (
    (ts.isPropertyAccessExpression(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent)) &&
    parent.name === name
  );
}

/**
 * What one statement of a file exports: under which name, and of which value of the file itself,
 * where it names one that is there already.
 */
function exportedBy(statement: ts.Statement): { as: string; of?: string }[] {
  if (ts.isExportAssignment(statement)) {
    return [{ as: 'default', of: statement.expression.getText() }];
  }
  if (ts.isExportDeclaration(statement)) {
    const clause = statement.exportClause;
    if (!clause) return [{ as: '*' }];
    if (!ts.isNamedExports(clause)) return [{ as: clause.name.text }];
    return clause.elements.map((one) => ({
      as: one.name.text,
      of: statement.moduleSpecifier ? undefined : (one.propertyName ?? one.name).text,
    }));
  }
  const modifiers = ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []) : [];
  if (!modifiers.some((one) => one.kind === ts.SyntaxKind.ExportKeyword)) return [];
  if (modifiers.some((one) => one.kind === ts.SyntaxKind.DefaultKeyword))
    return [{ as: 'default' }];
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.map((one) => ({ as: one.name.getText() }));
  }
  return [{ as: (statement as ts.DeclarationStatement).name!.getText() }];
}

/**
 * Each breach in the TypeScript and JavaScript files under `root`, as "file: what". The entries of
 * each list that the files need are added to `used`.
 */
function violations(root: string, used = new Map<string[], Set<string>>()): string[] {
  const found: string[] = [];
  /** True if `list` holds `entry`, which is then used. */
  const allows = (list: string[], entry: string): boolean => {
    if (!list.includes(entry)) return false;
    used.set(list, (used.get(list) ?? new Set()).add(entry));
    return true;
  };
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((name) =>
    /\.[cm]?[jt]sx?$/.test(name),
  );
  for (const name of files) {
    const file = name.split(sep).join('/');
    const path = join(root, name);
    const gate = file.startsWith('gate/');
    const allowed = gate || file.startsWith('calendar/');
    const report = (what: string) => found.push(`${file}: ${what}`);
    const tree = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    /** Names a gate file got from the calendar folder as values, which it must not hand on. */
    const values = new Set<string>();
    /** Names of values from the chat connection, which may only be used to make one with `new`. */
    const chats = new Set<string>();

    const target = (specifier: string): string | undefined => {
      if (specifier.startsWith('file:')) return relative(root, fileURLToPath(specifier));
      if (!/^[./]/.test(specifier)) return undefined;
      return relative(root, resolve(dirname(path), specifier));
    };
    const isChat = (to: string | undefined) =>
      to
        ?.split(sep)
        .join('/')
        .replace(/\.\w+$/, '') === CHAT.replace('.ts', '');
    /** Checks one import of the values `taken`. True if it is from the calendar folder. */
    const imports = (
      specifier: ts.Node | undefined,
      taken: string[],
      listening = false,
      serving = false,
    ): boolean => {
      if (!specifier) return false;
      if (file === TYPES && taken.length > 0) {
        report('the types of the calendar take a value from elsewhere');
      }
      if (!ts.isStringLiteralLike(specifier)) {
        report('an import that is not a literal');
        return false;
      }
      const text = specifier.text;
      // A path, which must stay under src/. All else names a module from outside.
      const to = target(text);
      if (
        file.startsWith('web/') &&
        !(to === undefined ? allows(PAGE_MAY, text) : to.startsWith(`web${sep}`))
      ) {
        report('the page sees more than its own files');
      }
      if (file === READER && !allows(READER_MAY, to?.split(sep).join('/') ?? text)) {
        report('the reader of mail imports more than it may');
      }
      // The chat may send requests, so only the start of the program may get hold of it.
      if (isChat(to)) {
        if (file !== 'main.ts') report('imports the chat connection');
        // Also the start of the program only imports it: it hands on nothing of it.
        else if (!ts.isImportDeclaration(specifier.parent)) report('hands on the chat connection');
      }
      if (to !== undefined) {
        if (to.startsWith('..') || text.includes('node_modules')) report(`imports ${text}`);
      } else if (allows(PACKAGE_NAMES, text)) {
        for (const one of taken) {
          if (!allows(PACKAGES[text]!, one)) report(`imports ${one} of ${text}`);
        }
      } else if (!allows(NODE, text)) {
        const network = allows(NETWORK_NODE, text) && allows(NETWORK, file);
        const listens = listening && text === 'node:net';
        const serves = serving && text === 'node:http';
        if (!network && !listens && !serves) report(`imports ${text}`);
      }
      const inside = to?.split(sep).join('/');
      const mail = inside !== undefined && /^mail(\/(?!types(\.ts)?$)|$)/.test(inside);
      if (mail && !file.startsWith('mail/') && !allows(MAIL_USERS, file)) {
        report('imports a mail connection');
      }
      const calendar = to !== undefined && isCalendar(to);
      if (calendar && !allowed) report('imports the calendar');
      if (to !== undefined && isGoogle(to) && !/^(calendar|google|mail)\//.test(file)) {
        report('imports Google');
      }
      return calendar;
    };

    /** Values from the calendar that make or are a connection: all but those of `types.ts`. */
    const connections = new Set<string>();

    // A script, which is not strict, finds the global object as `this`.
    if (!name.endsWith('.ts')) report('a file that is not TypeScript');

    const visit = (node: ts.Node): void => {
      // Beside the rules below, whatever else the node is.
      if (ts.isComputedPropertyName(node)) report('a computed property name');
      if (ts.isElementAccessExpression(node)) {
        const key = node.argumentExpression;
        const written = ts.isStringLiteralLike(key) || ts.isNumericLiteral(key);
        if (!written && !allows(COMPUTED[file] ?? [], node.getText())) {
          report(`a computed name: ${node.getText()}`);
        }
      }
      const word = ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : undefined;
      if (word !== undefined && NEVER.includes(word)) report(`uses ${word}`);
      if (word === 'self' && !(ts.isIdentifier(node) && namesProperty(node))) report('uses self');
      if (ts.isIdentifier(node) && word === 'process') {
        const { parent } = node;
        const property = ts.isPropertyAccessExpression(parent) && parent.expression === node;
        const typed = property && parent.name.text === 'stdin' && allows(TERMINAL, file);
        if (!property || !(typed || allows(PROCESS, parent.name.text))) {
          report('uses process for more than the listed properties');
        }
        if (file.startsWith('web/')) report('the page uses process');
      }

      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        const listening = onlyListens(node) && allows(LISTENS, file);
        const serving = onlyServes(node) && allows(PAGE_SERVER, file);
        const calendar = imports(node.moduleSpecifier, valuesTaken(node), listening, serving);
        if (calendar && gate && clause && !clause.isTypeOnly) {
          if (clause.name) values.add(clause.name.text);
          const bindings = clause.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings)) values.add(bindings.name.text);
          if (bindings && ts.isNamedImports(bindings)) {
            for (const one of bindings.elements) if (!one.isTypeOnly) values.add(one.name.text);
          }
          const from = (node.moduleSpecifier as ts.StringLiteral).text;
          if (target(from)?.split(sep).join('/') !== TYPES) {
            if (file !== CONNECT) report('gets a calendar connection outside connect.ts');
            for (const one of values) connections.add(one);
          }
        }
        const to = target((node.moduleSpecifier as ts.StringLiteral).text);
        if (isChat(to) && clause && !clause.isTypeOnly) {
          const bindings = clause.namedBindings;
          if (clause.name) chats.add(clause.name.text);
          if (bindings && ts.isNamespaceImport(bindings)) chats.add(bindings.name.text);
          if (bindings && ts.isNamedImports(bindings)) {
            for (const one of bindings.elements) if (!one.isTypeOnly) chats.add(one.name.text);
          }
        }
        if (file.startsWith('server/') && to !== undefined && /^(gate|calendar|main)/.test(to)) {
          report('the server sees more than the gate interface');
        }
      } else if (ts.isExportDeclaration(node)) {
        if (imports(node.moduleSpecifier, valuesTaken(node)) && gate && !node.isTypeOnly) {
          report('hands on the calendar');
        }
      } else if (ts.isExternalModuleReference(node)) {
        imports(node.expression, ['*']);
        const from = node.expression;
        if (ts.isStringLiteralLike(from) && target(from.text) === undefined) {
          report(`takes all of ${from.text}`);
        }
      } else if (ts.isImportTypeNode(node)) {
        imports(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : node.argument, []);
      } else if (ts.isCallExpression(node)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          if (imports(node.arguments[0], ['*'])) report('loads the calendar while running');
        }
      } else if (ts.isStringLiteralLike(node) && node.text === 'sendDirect') {
        if (file !== GATE) report('uses sendDirect');
      } else if (ts.isStringLiteralLike(node) && GLOBALS.includes(node.text)) {
        // As in `globalThis['fetch']`.
        if (!allows(NETWORK, file)) report(`uses ${node.text}`);
      } else if (ts.isStringLiteralLike(node) && node.text === 'serveAssistant') {
        report('serves more than the assistant interface');
      } else if (ts.isIdentifier(node)) {
        if (node.text === 'sendDirect' && file !== GATE) report('uses sendDirect');
        // What the server gets is the narrow object, never the gate itself.
        if (node.text === 'serveAssistant' && !servesNarrowly(node, file)) {
          report('serves more than the assistant interface');
        }
        if (node.text === 'require' || node.text === 'eval') report(`uses ${node.text}`);
        if (GLOBALS.includes(node.text) && !allows(NETWORK, file)) report(`uses ${node.text}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);

    if (file === CHAT) {
      for (const { as } of tree.statements.flatMap(exportedBy)) {
        if (!allows(CHAT_EXPORTS, as)) report(`exports ${as}`);
      }
      const members = (node: ts.Node): void => {
        if (ts.isClassLike(node)) {
          const name = node.name?.text ?? '';
          for (const member of node.members) {
            if (ts.isConstructorDeclaration(member)) {
              // `constructor(readonly post: Post)` would make a field.
              if (member.parameters.some((one) => one.modifiers)) report(`a field of ${name}`);
            } else if (member.name && !ts.isPrivateIdentifier(member.name)) {
              const one = member.name.getText();
              if (!allows(CHAT_MEMBERS[name] ?? [], one)) report(`${name} has ${one}`);
            }
          }
        }
        ts.forEachChild(node, members);
      };
      members(tree);
    }

    // A connection is made only as it is given to the gate, or thrown away: never kept, returned,
    // exported or extended, so there is no factory.
    const check = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) {
        if (!ts.isExpressionWithTypeArguments(node)) return;
      }
      if (ts.isIdentifier(node) && connections.has(node.text) && !intoTheGate(node)) {
        report('gives a calendar connection to something other than the gate');
      }
      if (ts.isIdentifier(node) && chats.has(node.text)) {
        const made = ts.isNewExpression(node.parent) && node.parent.expression === node;
        if (!made) report('hands on the chat connection');
      }
      ts.forEachChild(node, check);
    };
    check(tree);

    // An imported value named in an export.
    for (const { of } of tree.statements.flatMap(exportedBy)) {
      if (of !== undefined && values.has(of)) report('hands on the calendar');
    }
  }
  return found;
}

const folders: string[] = [];
afterAll(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

/** A made-up source tree with a calendar connection and one more file. */
function planted(file: string, text: string, others: Record<string, string> = {}): string[] {
  const root = mkdtempSync(join(tmpdir(), 'inky-boundary-'));
  folders.push(root);
  const files = { 'calendar/google.ts': 'export class Google {}\n', ...others, [file]: text };
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content.replace('ROOT', pathToFileURL(root).href));
  }
  return violations(root);
}

describe('only the gate can reach a calendar connection (R1.6)', () => {
  test('the source keeps to it', () => {
    expect(readdirSync(join(source, 'gate'))).toContain('gate.ts');
    expect(violations(source)).toEqual([]);
  });

  test('every entry of the lists that let something through is used', () => {
    const used = new Map<string[], Set<string>>();
    violations(source, used);
    const unused = Object.entries(LISTS).flatMap(([name, list]) =>
      list.filter((one) => !used.get(list)?.has(one)).map((one) => `${name}: ${one}`),
    );
    expect(unused).toEqual([]);
  });

  test('only the start of the program knows the name of the Telegram token', () => {
    const files = readdirSync(source, { recursive: true, encoding: 'utf8' });
    const naming = files.filter(
      (name) =>
        name.endsWith('.ts') &&
        /\[['"`]TELEGRAM_BOT_TOKEN/.test(readFileSync(join(source, name), 'utf8')),
    );
    expect(naming).toEqual(['main.ts']);
  });

  test('the chat connection, which may send requests, has no other method', () => {
    expect(Reflect.ownKeys(TelegramChat)).toEqual(['length', 'name', 'prototype']);
    const methods = ['constructor', 'onMessage', 'send', 'close'];
    expect(Reflect.ownKeys(TelegramChat.prototype)).toEqual(methods);
  });

  test.each<[string, string]>([
    ['main.ts', "import { Google } from './calendar/google.ts';"],
    ['main.ts', "import type { Google } from './calendar/google.ts';"],
    ['server/mcp.ts', "export * from '../calendar/google.ts';"],
    ['server/mcp.ts', "const a = await import('../calendar/google.ts');"],
    ['server/mcp.ts', "type A = import('../calendar/google.ts').Google;"],
    ['chat/telegram.ts', "import { Google } from '../server/../calendar/google.ts';"],
    ['main.ts', "import { Google } from 'ROOT/calendar/google.ts';"],
    ['main.ts', "const name = './calendar/google.ts'; await import(name);"],
    ['main.ts', "const load = require; load('./calendar/google.ts');"],
    ['gate/gate.ts', "import { GmailBox } from '../mail/gmail.ts';"],
    ['gate/gate.ts', "import type { GmailBox } from '../mail/gmail.ts';"],
    ['gate/blocks/mail/round.ts', "import { sealer } from '../../../mail/sealed.ts';"],
    ['gate/page.ts', "const a = await import('../mail/anthropic.ts');"],
    ['server/mcp.ts', "export * from '../mail/secrets.ts';"],
    ['web/server.ts', "type S = import('../mail/secrets.ts').MailSecrets;"],
    ['gate/connect.ts', "import { ReadStream } from 'node:tty';"],
    ['main.ts', "import { WriteStream } from 'node:tty';"],
    ['main.ts', "import * as tty from 'node:tty';"],
    ['main.ts', "export { ReadStream } from 'node:tty';"],
    ['main.ts', "import { ReadStream } from 'node:tty';"],
    ['gate/connect.ts', 'process.stdin.setRawMode(true);'],
    ['web/server.ts', 'const input = process.stdin;'],
    ['main.ts', 'process.stdout.write(secret);'],
    ['main.ts', "process.binding('tty_wrap');"],
    ['main.ts', 'const { stdin } = process;'],
    ['main.ts', "import { createRequire } from 'node:module';"],
    ['server/mcp.ts', "await fetch('https://example.com');"],
    ['server/mcp.ts', 'const send = globalThis.fetch;'],
    ['gate/connect.ts', "await fetch('https://example.com');"],
    ['server/mcp.ts', "import https from 'node:https';"],
    ['gate/connect.ts', "export { Google } from '../calendar/google.ts';"],
    ['gate/connect.ts', "import { Google } from '../calendar/google.ts'; export { Google as G };"],
    ['gate/connect.ts', "import * as g from '../calendar/google.ts'; export default g;"],
    ['gate/connect.js', "export * from '../calendar/google.ts';"],
    [
      'gate/connect.ts',
      "import { Google } from '../calendar/google.ts'; export const make = () => new Google();",
    ],
    [
      'gate/connect.ts',
      "import { Google } from '../calendar/google.ts'; export function make() { return new Google(); }",
    ],
    [
      'gate/connect.ts',
      "import { Google } from '../calendar/google.ts'; export const calendar = new Google();",
    ],
    [
      'gate/connect.ts',
      "import { Google } from '../calendar/google.ts'; const c = new Google(); export function get() { return c; }",
    ],
    [
      'gate/connect.ts',
      "import { Google } from '../calendar/google.ts'; export const Factory = Google;",
    ],
    [
      'gate/connect.ts',
      "import { Google } from '../calendar/google.ts'; export class Mine extends Google {}",
    ],
    ['gate/connect.ts', "import { Google } from '../calendar/google.ts'; hand(new Google());"],
    [
      'gate/connect.ts',
      "import { Google } from '../calendar/google.ts'; new Server({ calendar: new Google() });",
    ],
    [
      'gate/connect.ts',
      "import { Google } from '../calendar/google.ts'; new Gate({ other: new Google() });",
    ],
    ['gate/gate.ts', "import { Google } from '../calendar/google.ts'; new Google();"],
    ['gate/connect.ts', "export const load = () => import('../calendar/google.ts');"],
    ['server/mcp.ts', "import type { Gate } from '../gate/gate.ts';"],
    ['server/mcp.ts', "import { connectGate } from '../gate/connect.ts';"],
    ['main.ts', 'serveAssistant(gate, path);'],
    ['main.ts', 'serveAssistant(connectGate(parts), path);'],
    [
      'gate/connect.ts',
      "import { Google } from '../calendar/google.ts'; export let kept; new Gate({ calendar: (kept = new Google()) });",
    ],
    [
      'gate/connect.ts',
      "import { Google } from '../calendar/google.ts'; let kept; new Gate({ calendar: (kept ??= new Google()) });",
    ],
    ['main.ts', "import { serveAssistant as serve } from './server/mcp.ts'; serve(gate, path);"],
    ['main.ts', 'const serve = serveAssistant; serve(gate, path);'],
    ['main.ts', "import * as mcp from './server/mcp.ts'; mcp.serveAssistant(gate, path);"],
    ['main.ts', "mcp['serveAssistant'](gate, path);"],
    ['main.ts', "const { serveAssistant: serve } = await import('./server/mcp.ts');"],
    ['main.ts', "export { serveAssistant as serve } from './server/mcp.ts';"],
    ['main.ts', 'gate.sendDirect(operation, write, send);'],
    ['server/mcp.ts', "api['sendDirect']();"],
    ['gate/connect.ts', 'export const send = (gate) => gate.sendDirect.bind(gate);'],
    ['main.ts', "import { connect } from 'node:net';"],
    ['main.ts', "import { createServer } from 'node:net';"],
    ['gate/connect.ts', "import net from 'net';"],
    ['server/mcp.ts', "import { connect as raw } from 'node:net';"],
    ['server/mcp.ts', "import { createServer, Socket } from 'node:net';"],
    ['server/stop-socket.ts', "import { connect } from 'node:net';"],
    ['server/stop-socket.ts', "import { createServer, Socket } from 'node:net';"],
    ['server/stop-socket.ts', "import * as net from 'node:net';"],
    ['server/stop-socket.ts', "import http from 'node:http';"],
    ['server/stop-socket.ts', "import { ChatRoute } from '../gate/chat.ts';"],
    ['server/stop-socket.ts', "import { TelegramChat } from '../chat/telegram.ts';"],
    ['server/other.ts', "import { createServer } from 'node:net';"],
    ['server/mcp.ts', "import * as net from 'node:net';"],
    ['server/mcp.ts', "export { connect } from 'node:net';"],
    ['server/mcp.ts', "const net = await import('node:net');"],
    ['server/mcp.ts', "import tls from 'node:tls';"],
    ['server/mcp.ts', "import http2 from 'node:http2';"],
    ['server/mcp.ts', "import { createSocket } from 'node:dgram';"],
    ['server/mcp.ts', "import { lookup } from 'node:dns/promises';"],
    ['server/mcp.ts', "await globalThis['fetch']('https://example.com');"],
    ['server/mcp.ts', "await globalThis['fe' + 'tch']('https://example.com');"],
    ['server/mcp.ts', "const { 'fetch': send } = globalThis;"],
    ['server/mcp.ts', "new WebSocket('wss://example.com');"],
    ['main.ts', "process.getBuiltinModule('node:net');"],
    ['gate/gate.ts', "import { setTimeout } from 'node:timers/promises';"],
    ['gate/gate.ts', "import timers from 'node:timers';"],
    ['gate/write.ts', "import { setTimeout as wait } from 'timers/promises';"],
    ['gate/write.ts', "const { setTimeout: wait } = await import('node:timers/promises');"],
    ['google/http.ts', "import { setImmediate } from 'node:timers';"],
    ['server/mcp.ts', "export * from 'node:timers/promises';"],
    ['gate/gate.ts', 'const signal = AbortSignal.timeout(200);'],
    ['gate/gate.ts', "const signal = AbortSignal['timeout'](200);"],
    ['gate/gate.ts', 'const { timeout } = AbortSignal;'],
    ['gate/gate.ts', 'globalThis.AbortSignal.timeout(200);'],
    ['server/mcp.ts', "globalThis['fe' + name]('https://example.com');"],
    ['server/mcp.ts', '(globalThis as any)[name]();'],
    ['server/mcp.ts', '(globalThis)[name]();'],
    ['server/mcp.ts', 'globalThis![name]();'],
    ['server/mcp.ts', '(globalThis satisfies object)[name];'],
    ['server/mcp.ts', 'global[name]();'],
    ['server/mcp.ts', 'globalThis.globalThis[name]();'],
    ['server/mcp.ts', 'globalThis.global[name]();'],
    ['server/mcp.ts', 'const all = globalThis; all[name]();'],
    ['server/mcp.ts', 'Reflect.get(globalThis, name);'],
    ['server/mcp.ts', 'const { [name]: send } = globalThis;'],
    ['server/mcp.ts', "import { Client } from '@modelcontextprotocol/sdk/client/index.js';"],
    [
      'gate/gate.ts',
      "import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';",
    ],
    [
      'gate/gate.ts',
      "import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';",
    ],
    ['chat/telegram.ts', "await import('@modelcontextprotocol/sdk/client/websocket.js');"],
    [
      'server/mcp.ts',
      "import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';",
    ],
    [
      'server/mcp.ts',
      "import '../../node_modules/@modelcontextprotocol/sdk/dist/esm/client/sse.js';",
    ],
    ['server/mcp.ts', "(globalThis['globalThis'] as any)[name](url);"],
    ['server/mcp.ts', '(<any>globalThis)[name](url);'],
    ['server/mcp.ts', '((globalThis as unknown) as Record<string, any>)[name](url);'],
    ['server/mcp.ts', 'const all = globalThis as any; all[name](url);'],
    ['server/mcp.ts', 'let all; all = globalThis; all.fetch(url);'],
    ['server/mcp.ts', 'const [all] = [globalThis]; all[name](url);'],
    ['server/mcp.ts', 'const { globalThis: all } = globalThis;'],
    ['server/mcp.ts', 'global\\u0054his[name](url);'],
    ['server/mcp.ts', 'self[name](url);'],
    ['server/mcp.ts', 'self.fetch(url);'],
    ['server/mcp.ts', 'const all = self;'],
    ['server/mcp.ts', 'const holder = { self };'],
    ['server/mcp.ts', "window['self'][name](url);"],
    ['server/mcp.ts', 'global.process.mainModule;'],
    ['server/mcp.ts', 'Reflect.get(all, name);'],
    ['server/mcp.ts', 'const get = Reflect.get;'],
    ['server/mcp.ts', 'Object.getOwnPropertyDescriptor(all, name)!.value(url);'],
    ['server/mcp.ts', 'Object.getOwnPropertyDescriptors(all);'],
    ['server/mcp.ts', "Object['getOwnPropertyDescriptor'](all, name);"],
    ['server/mcp.ts', "Function('return this')()[name](url);"],
    ['server/mcp.ts', "new Function('return this')();"],
    ['server/mcp.ts', "(() => {}).constructor('return this')();"],
    ['server/mcp.ts', "(async () => {})['constructor']('return this')();"],
    ['server/mcp.ts', 'const { constructor: make } = () => {};'],
    ['server/mcp.ts', "(() => {})['construct' + 'or']('return this')();"],
    ['server/mcp.ts', '(() => {})[name](text);'],
    ['server/mcp.ts', 'const { [name]: make } = () => {};'],
    ['server/mcp.ts', '({ [name]: make } = run);'],
    ['server/mcp.ts', 'Object.getPrototypeOf(run).__proto__;'],
    ['server/mcp.ts', 'process[name](url);'],
    ['server/mcp.ts', "process['getBuiltin' + 'Module']('node:net');"],
    ['server/mcp.ts', 'const all = process; all.getBuiltinModule(name);'],
    ['server/mcp.ts', "process.binding('tcp_wrap');"],
    ['server/mcp.ts', 'const { env, ...rest } = process;'],
    ['server/mcp.ts', "import all from 'node:process';"],
    ['server/mcp.ts', "import { Session } from 'node:inspector';"],
    ['gate/log.ts', 'record[other](url);'],
    ['google/http.ts', '(globalThis as any)[name](url);'],
    ['google/http.ts', 'globalThis.fetch(url);'],
    ['gate/gate.ts', 'globalThis.structuredClone({});'],
    ['gate/gate.ts', 'globalThis["queueMicrotask"](run);'],
    ['gate/run.cjs', '(function () { return this; })();'],
    ['server/mcp.ts', "import { google } from 'googleapis';"],
    ['gate/gate.ts', "import axios from 'axios';"],
    ['gate/write.ts', "import { request } from 'undici';"],
    ['main.ts', "import type { Options } from 'undici';"],
    ['main.ts', "await import('googleapis');"],
    ['main.ts', "export * from 'axios';"],
    ['main.ts', "import axios = require('axios');"],
    ['main.ts', "type A = import('undici').Agent;"],
    ['main.ts', "import '#network';"],
    ['main.ts', "import { x } from '../fakes/calendar.ts';"],
    ['gate/gate.ts', "import { z, fromJSONSchema } from 'zod';"],
    ['gate/gate.ts', "import * as yaml from 'yaml';"],
    ['gate/gate.ts', "import yaml from 'yaml';"],
    ['gate/gate.ts', "export { z, config } from 'zod';"],
    ['gate/gate.ts', "const { z } = await import('zod');"],
    ['server/mcp.ts', "import { McpServer } from '@modelcontextprotocol/sdk/server/index.js';"],
    ['main.ts', "import { open } from 'node:sqlite';"],
    ['main.ts', "import { readFile } from 'fs';"],
    ['main.ts', "import { run } from 'node:test';"],
    ['google/http.ts', "import { connect } from 'node:tls';"],
    ['calendar/google.ts', "import https from 'node:https';"],
    ['main.ts', "import { sendOnce } from './google/http.ts';"],
    ['gate/connect.ts', "import { sendOnce } from '../google/http.ts';"],
    ['gate/write.ts', "import type { GoogleError } from '../google/http.ts';"],
    ['server/mcp.ts', "export * from '../google/http.ts';"],
    ['web/server.ts', "const google = await import('../google/http.ts');"],
    ['chat/telegram.ts', "import { sendOnce } from '../google';"],
    ['chat/telegram.ts', "import { exec } from 'node:child_process';"],
    ['chat/telegram.ts', 'export function post(body: string) {}'],
    ['chat/telegram.ts', 'export const post = () => {};'],
    ['chat/telegram.ts', 'function post() {} export { post };'],
    ['chat/telegram.ts', 'function post() {} export { post as TelegramChat, post };'],
    ['chat/telegram.ts', 'export default function () {}'],
    ['chat/telegram.ts', "export * from './more.ts';"],
    ['gate/chat.ts', "import { TelegramChat } from '../chat/telegram.ts';"],
    ['gate/connect.ts', "import type { TelegramChat } from '../chat/telegram.ts';"],
    ['server/mcp.ts', "const chat = await import('../chat/telegram.js');"],
    ['chat/telegram.ts', 'export class TelegramChat { post = (body: string) => body; }'],
    ['chat/telegram.ts', 'export class TelegramChat { readonly token?: string; }'],
    ['chat/telegram.ts', 'export class TelegramChat { static post() {} }'],
    ['chat/telegram.ts', 'export class TelegramChat { constructor(public post: () => void) {} }'],
    ['chat/telegram.ts', 'export class TelegramSendError extends Error { retry() {} }'],
    ['chat/telegram.ts', 'export class TelegramSendError extends Error { static retry = run; }'],
    ['chat/telegram.ts', 'export class TelegramChat {} class Other { send() {} }'],
    ['main.ts', "export { TelegramChat } from './chat/telegram.ts';"],
    ['main.ts', "export * from './chat/telegram.ts';"],
    ['main.ts', "export * as chat from './chat/telegram.ts';"],
    ['main.ts', "import { TelegramChat } from './chat/telegram.ts'; export { TelegramChat };"],
    ['main.ts', "import { TelegramChat } from './chat/telegram.ts'; export default TelegramChat;"],
    [
      'main.ts',
      "import { TelegramChat } from './chat/telegram.ts'; export const C = TelegramChat;",
    ],
    [
      'main.ts',
      "import { TelegramChat } from './chat/telegram.ts'; export class Mine extends TelegramChat {}",
    ],
    ['main.ts', "export const load = () => import('./chat/telegram.ts');"],
    ['gate/page.ts', "import { createServer } from 'node:http';"],
    ['web/other.ts', "import { createServer } from 'node:http';"],
    ['web/server.ts', "import { request } from 'node:http';"],
    ['web/server.ts', "import http from 'node:http';"],
    ['web/server.ts', "import https from 'node:https';"],
    ['web/server.ts', "import { readFileSync } from 'node:fs';"],
    ['web/server.ts', "import { createServer } from 'node:net';"],
    ['web/server.ts', "import type { Gate } from '../gate/gate.ts';"],
    ['web/server.ts', 'const { env } = process.env;'],
    ['mail/anthropic.ts', "import { readFileSync } from 'node:fs';"],
    ['mail/anthropic.ts', "import type { Gate } from '../gate/gate.ts';"],
    ['mail/anthropic.ts', "import { StopState } from '../gate/stop.ts';"],
    ['mail/anthropic.ts', "import type { CalendarConnection } from '../calendar/types.ts';"],
    ['mail/anthropic.ts', "import { GmailBox } from './gmail.ts';"],
    ['mail/anthropic.ts', "import { McpClient } from '../google/mcp.ts';"],
    ['mail/anthropic.ts', "import { GoogleSignIn } from '../google/signin.ts';"],
    ['mail/anthropic.ts', "export * from '../files.ts';"],
    ['mail/anthropic.ts', "const a = await import('./sealed.ts');"],
    ['mail/anthropic.ts', "type A = import('../gate/settings.ts').Settings;"],
    ['mail/anthropic.ts', "import { parseDocument } from 'yaml';"],
    ['mail/anthropic.ts', "await fetch('https://example.com');"],
    ['gate/connect.ts', "import { sendOnce } from '../google/http.ts';"],
    ['server/mcp.ts', "import { GoogleSignIn } from '../google/signin.ts';"],
  ])('a violation planted in %s is found: %s', (file, text) => {
    expect(planted(file, text)).not.toEqual([]);
  });

  const write = (name: string, from = 'types') =>
    `import { ${name} } from '../calendar/${from}.ts'; export const use = () => new ${name}();`;
  test.each<[string, string, string, Record<string, string>?]>([
    ['as it is', "export { Google } from './google.ts';", write('Google')],
    [
      'under another name',
      "export { Google as CalendarError } from './google.ts';",
      write('CalendarError'),
    ],
    ['with all else', "export * from './google.ts';", write('Google')],
    ['as a namespace', "export * as all from './google.ts';", write('all')],
    [
      'after an import',
      "import { Google } from './google.ts'; export { Google };",
      write('Google'),
    ],
    [
      'by a factory',
      "import { Google } from './google.ts'; export const make = () => new Google();",
      write('make'),
    ],
    [
      'as a base class',
      "import { Google } from './google.ts'; export class Mine extends Google {}",
      write('Mine'),
    ],
    [
      'by require',
      "import all = require('./google.ts'); export import G = all.Google;",
      write('G'),
    ],
    ['loaded late', "export const load = () => import('./google.ts');", write('load')],
    [
      'through a third file',
      "export { Google } from './more.ts';",
      write('Google'),
      { 'calendar/more.ts': "export { Google } from './google.ts';" },
    ],
  ])('a connection that the types hand on %s is found', (_, types, user, others) => {
    const found = planted('gate/write.ts', user, { ...others, 'calendar/types.ts': types });
    expect(found.filter((one) => one.startsWith('calendar/types.ts: '))).not.toEqual([]);
  });

  test('a connection that another file of the calendar hands on is found where it is taken', () => {
    const others = { 'calendar/more.ts': "export { Google } from './google.ts';" };
    expect(planted('gate/write.ts', write('Google', 'more'), others)).toContain(
      'gate/write.ts: gets a calendar connection outside connect.ts',
    );
  });

  test.each<[string, string]>([
    [
      'calendar/types.ts',
      "import type { Google } from './google.ts'; export class CalendarError {}",
    ],
    ['calendar/types.ts', "export type { Google } from './google.ts';"],
    ['gate/gate.ts', "import { z } from 'zod'; import { visit, isMap } from 'yaml';"],
    [
      'server/mcp.ts',
      "import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';",
    ],
    [
      'chat/telegram.ts',
      "import https from 'node:https'; import http, { type Server } from 'node:http';",
    ],
    ['gate/connect.ts', "import { Google } from '../calendar/google.ts'; new Google();"],
    ['main.ts', "import { x } from './gate/connect.ts'; // fetch"],
    [
      'gate/connect.ts',
      "import { Google } from '../calendar/google.ts'; new Gate({ clock, calendar: on ? new Google() : undefined });",
    ],
    [
      'gate/connect.ts',
      "import { Google } from '../calendar/google.ts'; new Gate({ calendar: given ?? (on ? new Google() : undefined) });",
    ],
    [
      'gate/write.ts',
      "import { CalendarError } from '../calendar/types.ts'; throw new CalendarError();",
    ],
    ['main.ts', 'serveAssistant(assistantApi(gate), path);'],
    ['server/mcp.ts', "import { createServer, type Socket } from 'node:net';"],
    ['server/stop-socket.ts', "import { createServer, type Socket } from 'node:net';"],
    ['google/http.ts', 'const signal: AbortSignal = AbortSignal.timeout(200);'],
    ['calendar/google.ts', "import { sendOnce } from '../google/http.ts';"],
    ['google/signin.ts', "import { sendOnce } from './http.ts';"],
    ['mail/gmail.ts', "import { McpClient } from '../google/mcp.ts';"],
    ['gate/connect.ts', "import { GmailBox } from '../mail/gmail.ts';"],
    ['main.ts', "import { saveSecrets } from './mail/secrets.ts';"],
    ['mail/secrets.ts', "import { sealer } from './sealed.ts';"],
    ['gate/gate.ts', "import type { MailService } from '../mail/types.ts';"],
    ['main.ts', 'const input = process.stdin;'],
    [
      'mail/anthropic.ts',
      "import { z } from 'zod'; import { sendOnce } from '../google/http.ts'; import { MailError } from './types.ts';",
    ],
    ['server/mcp.ts', "import { Server } from '@modelcontextprotocol/sdk/server/index.js';"],
    ['gate/gate.ts', 'structuredClone({}); queueMicrotask(run); items[0]; items["a b"];'],
    ['gate/read.ts', 'const mine = guests.filter((guest) => guest.self === true);'],
    ['gate/read.ts', 'type Guest = { self?: boolean }; const made = { self: true };'],
    ['gate/connect.ts', 'const value = process.env[name];'],
    ['main.ts', "process.on('SIGINT', end); process.exit(0);"],
    ['gate/gate.ts', 'class Gate { constructor() {} }'],
    ['chat/telegram.ts', 'function post() {} export class TelegramChat {}'],
    ['main.ts', "import { TelegramChat } from './chat/telegram.ts';"],
    [
      'main.ts',
      "import { TelegramChat } from './chat/telegram.ts'; let t: TelegramChat; t = new TelegramChat(o);",
    ],
    [
      'chat/telegram.ts',
      'export class TelegramChat { #token = 1; #post() {} constructor(o: object) {} send() {} close() {} }',
    ],
  ])('what is allowed in %s passes: %s', (file, text) => {
    expect(planted(file, text)).toEqual([]);
  });
});
