'use strict';
// Audit the three exact syntax failures observed in the real WebView80.
// This is not a complete browser compatibility database or runtime test.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { createHash } = require('node:crypto');
const localRequire = createRequire(require.resolve('@angular/build/package.json'));
const acorn = localRequire('acorn');
const build = path.resolve(process.argv[2] || 'dist/webview80-candidate/browser');
const output = process.argv[3] && path.resolve(process.argv[3]);
const sha = value => createHash('sha256').update(value).digest('hex');
const inputs = [];
function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const name = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(name);
    else if (entry.isFile() && (name.endsWith('.js') || name.endsWith(path.join('custom-panel-runtime', 'runtime.json')))) inputs.push(name);
  }
}
walk(build);
const relativeFiles = inputs.map(name => path.relative(build, name).replaceAll('\\', '/'));
const missing = [/^main(?:-[\w-]+)?\.js$/, /^polyfills(?:-[\w-]+)?\.js$/,
  /^device-template\/assets\/device-template\.js$/, /^custom-panel-runtime\/runtime\.json$/]
  .filter(pattern => !relativeFiles.some(file => pattern.test(file))).map(String);
const files = [], violations = [], parseFailures = [];
for (const file of inputs.sort()) {
  const data = fs.readFileSync(file), name = path.relative(build, file).replaceAll('\\', '/');
  const source = file.endsWith('.json') ? JSON.parse(data).script : data.toString('utf8');
  let ast;
  try { ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true }); }
  catch (error) { parseFailures.push({ path: name, message: error.message }); continue; }
  files.push({ path: name, sha256: sha(data), scriptSha256: sha(source) });
  const queue = [ast];
  while (queue.length) {
    const node = queue.pop();
    if (!node || typeof node !== 'object') continue;
    let feature;
    if (node.type === 'StaticBlock') feature = 'class-static-blocks';
    if (node.type === 'MethodDefinition' && node.key?.type === 'PrivateIdentifier') feature = 'class-private-method';
    if (node.type === 'AssignmentExpression' && ['??=', '||=', '&&='].includes(node.operator)) feature = 'logical-assignment';
    if (feature) violations.push({ path: name, feature, offset: node.start, line: node.loc.start.line, column: node.loc.start.column });
    for (const [key, value] of Object.entries(node)) {
      if (key === 'loc') continue;
      if (Array.isArray(value)) queue.push(...value);
      else if (value && typeof value === 'object') queue.push(value);
    }
  }
}
const result = { scope: 'AST audit of three observed WebView80 syntax families; not full runtime acceptance',
  build, parser: 'acorn ' + acorn.version, files, violations, parseFailures,
  missing, passed: missing.length === 0 && violations.length === 0 && parseFailures.length === 0 };
if (output) fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify({ passed: result.passed, scripts: files.length, missing, violations: violations.slice(0, 15), parseFailures }));
process.exitCode = result.passed ? 0 : 1;
