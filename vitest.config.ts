import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    maxWorkers: 2,
    server: {
      deps: {
        inline: [/@ionic\/angular/, /@ionic\/core/],
      },
    },
  },
  resolve: {
    dedupe: ['@capacitor/core'],
    alias: [
      // The locally built plugin may contain only ESM. Avoid falling back
      // to its optional Rollup CJS bundle during Vitest's SSR resolution.
      {
        find: /^capacitor-wifiprov$/,
        replacement: fileURLToPath(new URL('./node_modules/capacitor-wifiprov/dist/esm/index.js', import.meta.url)),
      },
      {
        find: /^src\//,
        replacement: fileURLToPath(new URL('./src/', import.meta.url)),
      },
      {
        find: /^@ionic\/core\/components$/,
        replacement: fileURLToPath(
          new URL('./node_modules/@ionic/core/components/index.js', import.meta.url),
        ),
      },
    ],
  },
});
