// Worker of 011-inspect-brk-host.mjs: it runs the marked line every 50 ms.

import { parentPort } from 'node:worker_threads';

let beats = 0;

function beat() {
  beats += 1; // cf-inspector-inspect-brk-worker
  return beats;
}

parentPort.postMessage('running');
setInterval(() => {
  beat();
}, 50);
