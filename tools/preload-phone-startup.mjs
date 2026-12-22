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
function pageImport(node) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) ||
      node.expression.name.text !== 'then') return;
  const load = node.expression.expression;
  const select = node.arguments[0];
  if (!ts.isCallExpression(load) || load.expression.kind !== ts.SyntaxKind.ImportKeyword ||
      !load.arguments.length || !ts.isStringLiteral(load.arguments[0]) ||
      !select || !ts.isArrowFunction(select) || !ts.isPropertyAccessExpression(select.body) ||
      (!firstPages.has(select.body.name.text) && select.body.name.text !== 'DevicePage') || !ts.isIdentifier(select.body.expression) ||
      select.parameters[0]?.name.text !== select.body.expression.text) return;
  return { specifier: load.arguments[0].text, detail: select.body.name.text === 'DevicePage' };
}

// These exports are loaded indirectly by Ionic, storage and the screen
// guard before the first usable page on the Android phone build. Hinting
// these exact local modules does not run them or instantiate any plugins.
const bootstrapExports = new Set([
  'installLabScreenGuard', 'SecureStorageNative', 'createSwipeBackGesture',
  'startTapClick', 'startStatusTap', 'startHardwareBackButton',
  'startKeyboardAssist', 'startFocusVisible',
]);
const deviceMeta = '<meta name="blinker-device-modules" content="';

function bootstrapModule(tree) {
  return tree.statements.some(node => ts.isExportDeclaration(node) &&
    node.exportClause && ts.isNamedExports(node.exportClause) &&
    node.exportClause.elements.some(item => bootstrapExports.has(item.name.text)));
}

export function hintPhoneStartup(html, read) {
  const entries = Array.from(html.matchAll(/<script src="((?:main|polyfills)-[A-Z0-9_-]+\.js)" type="module">/g), m => m[1]);
  if (!entries.some(name => name.startsWith('main-')) || !html.includes('</head>')) {
    throw new Error('Expected a hashed Angular phone build');
  }
  const files = new Set(entries);
  const details = new Set();
  const candidates = new Set();
  const parse = name => ts.createSourceFile(name, read(name), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  function add(group, specifier) {
    const name = chunk.exec(specifier)?.[1];
    if (name) group.add(name);
  }
  function staticEdges(group, tree) {
    for (const node of tree.statements) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(group, node.moduleSpecifier?.text);
    }
  }
  // Walk only the entry points' static closure and first page routes.
  for (const name of files) {
    const tree = parse(name);
    staticEdges(files, tree);
    const visit = node => {
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
        add(candidates, node.arguments[0].text);
      }
      if (name.startsWith('main-')) {
        const page = pageImport(node);
        if (page) add(page.detail ? details : files, page.specifier);
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  // Inspect one lazy edge only. Do not follow arbitrary plugins or pages.
  const extra = new Set();
  for (const name of candidates) {
    if (!files.has(name) && bootstrapModule(parse(name))) extra.add(name);
  }
  function extend(group) {
    for (const name of group) {
      if (files.has(name)) group.delete(name);
      else staticEdges(group, parse(name));
    }
  }
  extend(extra);
  for (const name of extra) files.add(name);
  extend(details);
  // Keep the much larger device graph dormant until the home tab opens.
  const metadata = details.size && !html.includes(deviceMeta)
    ? deviceMeta + Array.from(details).join(' ') + '">' : '';
  for (const match of html.matchAll(/<link rel="modulepreload" href="([^"]+)"/g)) files.delete(match[1]);
  const hints = Array.from(files, name => '<link rel="modulepreload" href="' + name + '">').join('');
  return html.replace('</head>', metadata + hints + '</head>');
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
