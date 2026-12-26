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
const MODULES = /^(node:)?(http|https|http2|tls|child_process|module|vm|worker_threads)$/;

const isCalendar = (path: string) => path.split(sep).join('/').startsWith('calendar/');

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
    const imports = (specifier: ts.Node | undefined): boolean => {
      if (!specifier) return false;
      if (!ts.isStringLiteralLike(specifier)) {
        report('an import that is not a literal');
        return false;
      }
      if (MODULES.test(specifier.text) && !NETWORK.includes(file)) {
        report(`imports ${specifier.text}`);
      }
      const to = target(specifier.text);
      const calendar = to !== undefined && isCalendar(to);
      if (calendar && !allowed) report('imports the calendar');
      return calendar;
    };

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        if (imports(node.moduleSpecifier) && gate && clause && !clause.isTypeOnly) {
          if (clause.name) values.add(clause.name.text);
          const bindings = clause.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings)) values.add(bindings.name.text);
          if (bindings && ts.isNamedImports(bindings)) {
            for (const one of bindings.elements) if (!one.isTypeOnly) values.add(one.name.text);
          }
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
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) imports(node.arguments[0]);
      } else if (ts.isIdentifier(node)) {
        if (node.text === 'require' || node.text === 'eval') report(`uses ${node.text}`);
        if (node.text === 'fetch' && !NETWORK.includes(file)) report('uses fetch');
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);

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
  ])('a violation planted in %s is found: %s', (file, text) => {
    expect(planted(file, text)).not.toEqual([]);
  });

  test.each<[string, string]>([
    ['gate/connect.ts', "import { Google } from '../calendar/google.ts'; new Google();"],
    ['main.ts', "import { x } from './gate/connect.ts'; // fetch"],
  ])('what is allowed in %s passes: %s', (file, text) => {
    expect(planted(file, text)).toEqual([]);
  });
});
