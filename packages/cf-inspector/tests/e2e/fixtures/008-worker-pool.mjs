// Worker-pool fixture. The main thread keeps POOL_SIZE workers running, each
// executing the marked line in 008-worker-pool-worker.mjs every 2 ms. Each
// worker ends on its own after WORKER_LIFE_MIN_MS to WORKER_LIFE_MAX_MS, and
// the pool starts another in its place, as a pool that recycles its workers
// does. The lifetimes follow a fixed sequence, so runs are repeatable.

import { Worker } from 'node:worker_threads';

const poolSize = Number(process.env['POOL_SIZE'] ?? 4);
const lifeMin = Number(process.env['WORKER_LIFE_MIN_MS'] ?? 100);
const lifeMax = Number(process.env['WORKER_LIFE_MAX_MS'] ?? 400);
let spawned = 0;

function spawnWorker() {
  spawned += 1;
  const lifeMs = lifeMin + ((spawned * 97) % (lifeMax - lifeMin + 1));
  const worker = new Worker(new URL('./008-worker-pool-worker.mjs', import.meta.url), {
    workerData: { lifeMs },
  });
  worker.on('exit', spawnWorker);
  worker.on('error', () => undefined);
}

for (let i = 0; i < poolSize; i += 1) {
  spawnWorker();
}

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

process.stdout.write('worker-pool ready\n');
