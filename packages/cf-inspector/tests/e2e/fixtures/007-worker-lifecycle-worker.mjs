// Worker of 007-worker-lifecycle.mjs. Executes the marked line every 100 ms,
// and ends on its own after workerData.exitAfterMs when that is set.

import { parentPort, workerData } from 'node:worker_threads';

let n = 0;

function work(k) {
  const tripled = k * 3; // cf-inspector-worker-lifecycle
  return tripled;
}

const timer = setInterval(() => {
  n += 1;
  work(n);
}, 100);

if (workerData.exitAfterMs > 0) {
  setTimeout(() => {
    clearInterval(timer);
    parentPort.unref();
  }, workerData.exitAfterMs);
}
