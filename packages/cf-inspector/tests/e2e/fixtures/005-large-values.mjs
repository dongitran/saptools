// Large-value fixture. A busy frame holds values that a capture must not read in
// full: a long array of objects, a sparse array whose only element sits at a
// huge index, and an object keyed by large numeric IDs.

const rows = Array.from({ length: 1_000_000 }, (_, index) => ({ index }));
const sparse = [];
sparse[50_000_000] = 'last';
const byId = { 50000000: 'order', 50000001: 'invoice' };
const small = [1, 2, 3];
let tick = 0;

function hold(k) {
  const holder = { rows, sparse, byId, small };
  return holder.rows.length + k; // cf-inspector-large-values
}

setInterval(() => {
  tick += 1;
  hold(tick);
}, 50);

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

process.stdout.write('large-values ready\n');
