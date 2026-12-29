// Run from the App root: node tools/history-baseline.mjs
// No browser, live service, dependency installation or output directory required.
import { startVitest } from 'vitest/node';

const target = 'tools/history-baseline.spec.ts';
const suite = await startVitest('test', [target], {
  include: [target], watch: false, run: true, cache: false, configLoader: 'runner',
  environment: 'jsdom', pool: 'forks', fileParallelism: false, maxWorkers: 1,
  execArgv: ['--max-old-space-size=192'], globals: true, testTimeout: 30000,
  disableConsoleIntercept: true, silent: false,
  setupFiles: ['tools/production-merge.setup.ts', 'src/test-setup.ts'],
});
await suite.close();
