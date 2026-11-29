// Started with --inspect-brk: keeps a pool of 4 workers that each live 5 to
// 30 ms and are replaced as they end, as a busy task pool does. Every worker
// of such a process waits for a debugger as it starts. It writes how many
// workers it started every 250 ms.

import { Worker } from 'node:worker_threads';

let started = 0;

function startWorker() {
  started += 1;
  const lifeMs = 5 + Math.floor(Math.random() * 25);
  const worker = new Worker(`setTimeout(() => undefined, ${String(lifeMs)});`, { eval: true });
  worker.on('exit', startWorker);
}

function report() {
  process.stdout.write(`started ${String(started)}\n`); // cf-inspector-inspect-brk-pool
}

for (let index = 0; index < 4; index += 1) {
  startWorker();
}
setInterval(report, 250);
