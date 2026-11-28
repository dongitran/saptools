// Worker-lifecycle fixture. The main thread runs one worker that executes the
// marked line in 007-worker-lifecycle-worker.mjs every 100 ms.
// WORKER_EXIT_AFTER_MS makes that worker end on its own after that long while
// the process keeps running, as a recycled pool worker would.
// A stdin line containing "exit-now" makes the process exit, as an app does on
// a restart.

import { Worker } from 'node:worker_threads';

let tick = 0;
setInterval(() => {
  tick += 1;
}, 100);

const worker = new Worker(new URL('./007-worker-lifecycle-worker.mjs', import.meta.url), {
  workerData: { exitAfterMs: Number(process.env['WORKER_EXIT_AFTER_MS'] ?? 0) },
});
worker.on('exit', () => {
  process.stdout.write('worker exited\n');
});

process.stdin.on('data', (chunk) => {
  if (chunk.toString().includes('exit-now')) {
    process.exit(0);
  }
});

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

process.stdout.write('worker-lifecycle ready\n');
