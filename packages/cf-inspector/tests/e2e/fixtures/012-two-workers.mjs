// Two workers run the marked line of 012-two-workers-worker.mjs: a busy one
// every 3 ms and a quiet one every 60 ms, as two workers of one pool do.

import { Worker } from 'node:worker_threads';

const url = new URL('./012-two-workers-worker.mjs', import.meta.url);
new Worker(url, { workerData: { name: 'busy', periodMs: 3 } });
new Worker(url, { workerData: { name: 'quiet', periodMs: 60 } });

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

process.stdout.write('two-workers ready\n');
