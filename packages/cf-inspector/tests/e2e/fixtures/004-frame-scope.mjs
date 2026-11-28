// Frame-scope fixture. A method frame whose receiver, arguments, and short local
// names must stay visible to logpoint expressions and breakpoint conditions.
// Lines written to stdin are echoed to stdout so a test can prove that every
// earlier stdout write has been flushed without waiting on a timer.
// FRAME_SCOPE_BURST runs the frame that many times per tick, so the line is hit
// again immediately after a resume unless its breakpoint is already gone.
// FRAME_SCOPE_THROW makes every call throw and catch an error.
// `shadowedGlobal` runs once per tick, in a frame with a local `globalThis`.
// A stdin line containing "exit-now" makes the process exit, as an app does on
// a restart; Node then waits for attached debugger clients to disconnect.

class Responder {
  constructor() {
    this.name = 'responder-instance';
  }

  respond(k, payload) {
    const r = { statusCode: 200 };
    const s = 'local-s';
    const v = 'local-v';
    const m = 7;
    if (throwEveryCall) {
      try {
        throw new Error('frame-scope-caught');
      } catch {
        // Caught on purpose: `exception --type caught` pauses here.
      }
    }
    return r.statusCode + s.length + v.length + m + k + payload.id; // cf-inspector-frame-scope
  }

  // At the marked line, this frame's own `globalThis` is hoisted but still
  // undefined, so generated code must not reach the global object by that name.
  shadowedGlobal(k) {
    const next = k + 1; // cf-inspector-shadowed-global
    var globalThis = undefined;
    return globalThis === undefined ? next : 0;
  }
}

const responder = new Responder();
const burst = Math.max(1, Number.parseInt(process.env['FRAME_SCOPE_BURST'] ?? '1', 10) || 1);
const throwEveryCall = process.env['FRAME_SCOPE_THROW'] === '1';
let tick = 0;

globalThis.__frameScopeTick = 0;

setInterval(() => {
  tick += 1;
  globalThis.__frameScopeTick = tick;
  for (let call = 0; call < burst; call += 1) {
    responder.respond(tick, { id: tick });
  }
  responder.shadowedGlobal(tick);
}, 100);

process.stdin.on('data', (chunk) => {
  if (chunk.toString().includes('exit-now')) {
    process.exit(0);
  }
  process.stdout.write(chunk);
});

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

process.stdout.write('frame-scope ready\n');
