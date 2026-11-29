// Large-value fixture. A busy frame holds values that a capture must not read in
// full: a long array of objects, a sparse array whose only element sits at a
// huge index, and an object keyed by large numeric IDs. `huge` is a string
// whose CDP answer is larger than the WebSocket's default 100 MiB message limit.

const huge = 'x'.repeat(110 * 1024 * 1024);
const rows = Array.from({ length: 1_000_000 }, (_, index) => ({ index }));
const sparse = [];
sparse[50_000_000] = 'last';
const byId = { 50000000: 'order', 50000001: 'invoice' };
const small = [1, 2, 3];
// An array subclass: copying it with Array.prototype.slice would call its
// constructor, which V8's side-effect guard refuses.
class Batch extends Array {}
const batch = Batch.from({ length: 2_000 }, (_, index) => index);
const mid = Array.from({ length: 1_000 }, (_, index) => index);
let tick = 0;

function hold(k) {
  const holder = { rows, sparse, byId, small, batch, mid };
  return holder.rows.length + huge.length + k; // cf-inspector-large-values
}

setInterval(() => {
  tick += 1;
  hold(tick);
}, 50);

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

process.stdout.write('large-values ready\n');
