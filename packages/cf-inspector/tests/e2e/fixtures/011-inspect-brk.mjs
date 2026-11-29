// Started with --inspect-brk: it runs only once a debugger lets it. Its first
// call of `startup`, with 7, happens at once; a breakpoint must be set before
// the process runs to see it.

let total = 0;

function startup(value) {
  total += value; // cf-inspector-inspect-brk
  return total;
}

startup(7);
process.stdout.write('inspect-brk started\n');
setInterval(() => {
  startup(1);
}, 100);
