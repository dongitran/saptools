// Worker of 012-two-workers.mjs. Runs the marked line every periodMs.

import { workerData } from 'node:worker_threads';

let beats = 0;

function beat(name) {
  beats += 1;
  return `${name} ${String(beats)}`; // cf-inspector-two-workers
}

setInterval(() => {
  beat(workerData.name);
}, workerData.periodMs);
