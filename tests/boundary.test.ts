// R1.6: only the gate's own path can reach a calendar connection. The check reads the source.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterAll, describe, expect, test } from 'vitest';

const source = fileURLToPath(new URL('../src', import.meta.url));
/** The only files that may use the network. */
const NETWORK = ['calendar/google.ts', 'chat/telegram.ts'];
/** Modules that reach the network, or load others by a text. */
const MODULES =
  /^(node:)?(http|https|http2|tls|net|dgram|dns|dns\/promises|child_process|module|vm|worker_threads)$/;
/** Timers that the fake timers of the tests do not move, so that a late send would not be seen. */
const TIMERS = /^(node:)?timers(\/promises)?$/;
/** All of the MCP SDK that the server needs. The rest holds clients and servers over HTTP. */
const SDK = '@modelcontextprotocol/sdk';
const SDK_USED = ['server/index.js', 'shared/stdio.js', 'shared/transport.js', 'types.js'].map(
  (module) => `${SDK}/${module}`,
);
/**
 * Globals that reach the network, or hand out any module. `AbortSignal` is one of them for its
 * `timeout`, a timer that the tests do not move: only the network files need it.
 */
const GLOBALS = ['fetch', 'WebSocket', 'EventSource', 'getBuiltinModule', 'AbortSignal'];
/** The names of the object that holds every global. */
const ALL_GLOBALS = ['globalThis', 'global'];
/** The server listens for the assistant: of `node:net` it may have only what that takes. */
const LISTENS = 'server/mcp.ts';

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

const isCalendar = (path: string) => path.split(sep).join('/').startsWith('calendar/');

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

/**
 * True where the global object is used for one global that is written out, as `globalThis.x` or
 * `globalThis['x']`. In any other place it could be kept, or asked for a name that is put together.
 */
function takesOneByName(name: ts.Identifier): boolean {
  const { parent } = name;
  if (ts.isPropertyAccessExpression(parent)) return parent.expression === name;
  return (
    ts.isElementAccessExpression(parent) &&
    parent.expression === name &&
    ts.isStringLiteralLike(parent.argumentExpression)
  );
}

/** Each breach in the TypeScript and JavaScript files under `root`, as "file: what". */
function violations(root: string): string[] {
  const found: string[] = [];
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

    const target = (specifier: string): string | undefined => {
      if (specifier.startsWith('file:')) return relative(root, fileURLToPath(specifier));
      if (!/^[./]/.test(specifier)) return undefined;
      return relative(root, resolve(dirname(path), specifier));
    };
    const imports = (specifier: ts.Node | undefined, listening = false): boolean => {
      if (!specifier) return false;
      if (!ts.isStringLiteralLike(specifier)) {
        report('an import that is not a literal');
        return false;
      }
      const listens = listening && /^(node:)?net$/.test(specifier.text);
      if (MODULES.test(specifier.text) && !NETWORK.includes(file) && !listens) {
        report(`imports ${specifier.text}`);
      }
      if (TIMERS.test(specifier.text)) report(`imports ${specifier.text}`);
      const sdk = specifier.text.startsWith(SDK) && !SDK_USED.includes(specifier.text);
      // By its path, a package is reached without its name.
      if (sdk || specifier.text.includes('node_modules')) report(`imports ${specifier.text}`);
      const to = target(specifier.text);
      const calendar = to !== undefined && isCalendar(to);
      if (calendar && !allowed) report('imports the calendar');
      return calendar;
    };

    /** Values from the calendar that make or are a connection: all but those of `types.ts`. */
    const connections = new Set<string>();

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        const listening = file === LISTENS && onlyListens(node);
        if (imports(node.moduleSpecifier, listening) && gate && clause && !clause.isTypeOnly) {
          if (clause.name) values.add(clause.name.text);
          const bindings = clause.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings)) values.add(bindings.name.text);
          if (bindings && ts.isNamedImports(bindings)) {
            for (const one of bindings.elements) if (!one.isTypeOnly) values.add(one.name.text);
          }
          const from = (node.moduleSpecifier as ts.StringLiteral).text;
          if (!from.endsWith('calendar/types.ts')) {
            if (file !== CONNECT) report('gets a calendar connection outside connect.ts');
            for (const one of values) connections.add(one);
          }
        }
        const to = target((node.moduleSpecifier as ts.StringLiteral).text);
        if (file.startsWith('server/') && to !== undefined && /^(gate|calendar|main)/.test(to)) {
          report('the server sees more than the gate interface');
        }
      } else if (ts.isExportDeclaration(node)) {
        if (imports(node.moduleSpecifier) && gate && !node.isTypeOnly) {
          report('hands on the calendar');
        }
      } else if (ts.isExternalModuleReference(node)) {
        imports(node.expression);
      } else if (ts.isImportTypeNode(node)) {
        imports(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : node.argument);
      } else if (ts.isCallExpression(node)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          if (imports(node.arguments[0])) report('loads the calendar while running');
        }
      } else if (ts.isStringLiteralLike(node) && node.text === 'sendDirect') {
        if (file !== GATE) report('uses sendDirect');
      } else if (ts.isStringLiteralLike(node) && GLOBALS.includes(node.text)) {
        // As in `globalThis['fetch']`.
        if (!NETWORK.includes(file)) report(`uses ${node.text}`);
      } else if (ts.isPropertyAccessExpression(node) && ALL_GLOBALS.includes(node.name.text)) {
        report('reaches the global object by another way');
      } else if (ts.isStringLiteralLike(node) && node.text === 'serveAssistant') {
        report('serves more than the assistant interface');
      } else if (ts.isIdentifier(node)) {
        if (node.text === 'sendDirect' && file !== GATE) report('uses sendDirect');
        // What the server gets is the narrow object, never the gate itself.
        if (node.text === 'serveAssistant' && !servesNarrowly(node, file)) {
          report('serves more than the assistant interface');
        }
        const named = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
        if (ALL_GLOBALS.includes(node.text) && !named && !takesOneByName(node)) {
          report('uses the global object for more than one written name');
        }
        if (node.text === 'require' || node.text === 'eval') report(`uses ${node.text}`);
        if (GLOBALS.includes(node.text) && !NETWORK.includes(file)) report(`uses ${node.text}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);

    // A connection is made only as it is given to the gate, or thrown away: never kept, returned,
    // exported or extended, so there is no factory.
    const check = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) {
        if (!ts.isExpressionWithTypeArguments(node)) return;
      }
      if (ts.isIdentifier(node) && connections.has(node.text) && !intoTheGate(node)) {
        report('gives a calendar connection to something other than the gate');
      }
      ts.forEachChild(node, check);
    };
    check(tree);

    // An imported value named in an export.
    for (const statement of tree.statements) {
      const names =
        ts.isExportDeclaration(statement) && statement.exportClause && !statement.moduleSpecifier
          ? ts.isNamedExports(statement.exportClause)
            ? statement.exportClause.elements.map((one) => (one.propertyName ?? one.name).text)
            : []
          : ts.isExportAssignment(statement)
            ? [statement.expression.getText()]
            : [];
      if (names.some((one) => values.has(one))) report('hands on the calendar');
    }
  }
  return found;
}

const folders: string[] = [];
afterAll(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

/** A made-up source tree with a calendar connection and one more file. */
function planted(file: string, text: string): string[] {
  const root = mkdtempSync(join(tmpdir(), 'inky-boundary-'));
  folders.push(root);
  const files = { 'calendar/google.ts': 'export class Google {}\n', [file]: text };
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
    ['calendar/google.ts', "import { setImmediate } from 'node:timers';"],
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
  ])('a violation planted in %s is found: %s', (file, text) => {
    expect(planted(file, text)).not.toEqual([]);
  });

  test.each<[string, string]>([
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
    ['calendar/google.ts', 'const signal: AbortSignal = AbortSignal.timeout(200);'],
    ['server/mcp.ts', "import { Server } from '@modelcontextprotocol/sdk/server/index.js';"],
    ['gate/gate.ts', 'globalThis.structuredClone({}); globalThis["queueMicrotask"](run);'],
  ])('what is allowed in %s passes: %s', (file, text) => {
    expect(planted(file, text)).toEqual([]);
  });
});
