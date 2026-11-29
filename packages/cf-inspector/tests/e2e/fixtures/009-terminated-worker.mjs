// Terminated-worker fixture. The main thread starts worker 1, which runs the
// marked line in 009-terminated-worker-worker.mjs every 2 ms, and terminates
// it after TERMINATE_AFTER_MS, as a pool does with a task that took too long.
// It then starts worker 2, which runs the same line and is never terminated,
// unless TERMINATE_EVERY_WORKER is 1: then every worker is terminated after
// TERMINATE_AFTER_MS and replaced.

import { Worker } from 'node:worker_threads';

const terminateAfterMs = Number(process.env['TERMINATE_AFTER_MS'] ?? 2500);
const terminateEvery = process.env['TERMINATE_EVERY_WORKER'] === '1';
const url = new URL('./009-terminated-worker-worker.mjs', import.meta.url);
let started = 0;

function startWorker() {
  started += 1;
  const number = started;
  const worker = new Worker(url);
  if (number > 1 && !terminateEvery) {
    return;
  }
  setTimeout(() => {
    void worker.terminate().then(() => {
      process.stdout.write(`worker ${String(number)} terminated\n`);
      startWorker();
    });
  }, terminateAfterMs);
}

startWorker();

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

process.stdout.write('terminated-worker ready\n');
