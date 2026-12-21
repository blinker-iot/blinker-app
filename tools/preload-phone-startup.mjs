// Angular only hints at the first ten chunks. On Android WebView 80 the
// remaining imports can take several sequential rounds through local assets.
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const firstPages = new Set(['HomePage', 'TabDeviceComponent', 'LoginPage']);
const chunk = /^\.\/(chunk-[A-Z0-9_-]+\.js)$/;

// Recognise just the router's import('./chunk-…').then(m => m.HomePage).
// All other lazy routes and native plugins stay demand-loaded.
function firstPageImport(node) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) ||
      node.expression.name.text !== 'then') return;
  const load = node.expression.expression;
  const select = node.arguments[0];
  if (!ts.isCallExpression(load) || load.expression.kind !== ts.SyntaxKind.ImportKeyword ||
      !load.arguments.length || !ts.isStringLiteral(load.arguments[0]) ||
      !select || !ts.isArrowFunction(select) || !ts.isPropertyAccessExpression(select.body) ||
      !firstPages.has(select.body.name.text) || !ts.isIdentifier(select.body.expression) ||
      select.parameters[0]?.name.text !== select.body.expression.text) return;
  return load.arguments[0].text;
}

export function hintPhoneStartup(html, read) {
  const entries = Array.from(html.matchAll(/<script src="((?:main|polyfills)-[A-Z0-9_-]+\.js)" type="module">/g), m => m[1]);
  if (!entries.some(name => name.startsWith('main-')) || !html.includes('</head>')) {
    throw new Error('Expected a hashed Angular phone build');
  }
  const files = new Set(entries);
  function add(specifier) {
    const name = chunk.exec(specifier)?.[1];
    if (name) files.add(name);
  }
  for (const name of files) {
    const tree = ts.createSourceFile(name, read(name), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    for (const node of tree.statements) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier?.text);
    }
    if (name.startsWith('main-')) {
      const visit = node => {
        add(firstPageImport(node));
        ts.forEachChild(node, visit);
      };
      visit(tree);
    }
  }
  // Reuse Angular hints wherever they occur in the document.
  for (const match of html.matchAll(/<link rel="modulepreload" href="([^"]+)"/g)) files.delete(match[1]);
  const hints = Array.from(files, name => '<link rel="modulepreload" href="' + name + '">').join('');
  return html.replace('</head>', hints + '</head>');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = resolve(process.argv[2]);
  if (existsSync(join(dir, 'ngsw.json'))) throw new Error('Cannot change a service-worker manifest build');
  const read = name => {
    const file = join(dir, name);
    if (!lstatSync(file).isFile() || realpathSync(file) !== file) throw new Error('Expected a local phone asset');
    return readFileSync(file, 'utf8');
  };
  const original = read('index.html');
  const hinted = hintPhoneStartup(original, read);
  if (original !== hinted) writeFileSync(join(dir, 'index.html'), hinted);
}
