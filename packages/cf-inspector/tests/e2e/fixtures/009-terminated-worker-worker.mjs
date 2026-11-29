// Worker of 009-terminated-worker.mjs. Runs the marked line every 2 ms.

let n = 0;

function work(k) {
  const tripled = k * 3; // cf-inspector-terminated-worker
  return tripled;
}

setInterval(() => {
  n += 1;
  work(n);
}, 2);
