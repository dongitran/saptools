// Debugger-statement fixture. Every tick runs a `debugger;` statement, which
// stops the app whenever an attached session accepts the pause, as it would in
// application code left with one.

let tick = 0;

function step(n) {
  const next = n + 1; // cf-inspector-debugger-statement
  debugger;
  return next;
}

setInterval(() => {
  tick += 1;
  step(tick);
}, 50);

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

process.stdout.write('debugger-statement ready\n');
