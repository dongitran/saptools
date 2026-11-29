// Worker of 008-worker-pool.mjs. Executes the marked line every 2 ms, throws
// and catches an error on every 25th run, and ends on its own after
// workerData.lifeMs.

import { workerData } from 'node:worker_threads';

let n = 0;

function work(k) {
  const doubled = k * 2; // cf-inspector-worker-pool
  try {
    if (k % 25 === 0) {
      throw new Error('cf-inspector-worker-pool-caught');
    }
  } catch {
    return -doubled;
  }
  return doubled;
}

const timer = setInterval(() => {
  n += 1;
  work(n);
}, 2);

setTimeout(() => {
  clearInterval(timer);
  process.exit(0);
}, workerData.lifeMs);
