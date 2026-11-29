// Started with --inspect-brk: once a debugger lets it run, it starts one
// worker, which waits for a debugger as well, as every worker of such a
// process does. With SPAWN_EVERY_MS it starts another worker that often, also
// while no debugger is attached.

import { Worker } from 'node:worker_threads';

const spawnEveryMs = Number(process.env['SPAWN_EVERY_MS'] ?? 0);
let started = 0;

function startWorker() {
  started += 1;
  const number = started;
  const worker = new Worker(new URL('./011-inspect-brk-worker.mjs', import.meta.url));
  process.stdout.write(`worker ${String(number)} started\n`);
  worker.on('message', (message) => {
    process.stdout.write(`worker ${String(number)} says ${String(message)}\n`);
  });
}

process.stdout.write('inspect-brk host started\n');
startWorker();
if (spawnEveryMs > 0) {
  setInterval(startWorker, spawnEveryMs);
}
setInterval(() => undefined, 1000);
