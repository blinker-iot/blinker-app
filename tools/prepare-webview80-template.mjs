// Only the WebView build calls this, after Vite generated the isolated template.
// This is a separate JS realm. Penpal needs crypto.randomUUID before its initial
// handshake, and device rendering calls Object.hasOwn before the first repaint.
import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = join(root, 'dist/webview80-stage/template/assets/device-template.js');
const code = await readFile(script, 'utf8');
const marker = '/* WebView 80 frame bootstrap */';
if (!code.startsWith(marker)) {
  const bundle = await build({absWorkingDir:root, write:false, format:'iife', target:'chrome80',
    bundle:true, minify:true, entryPoints:['src/compat/modern-apis.ts']});
  await writeFile(script, marker + '\n' + bundle.outputFiles[0].text + '\n' + code);
}
