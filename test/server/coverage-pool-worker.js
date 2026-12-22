// A stand-in for the coverage worker: each job says what to do, so the pool's order, cap and failures can be driven from the test.
const { parentPort, threadId } = require('node:worker_threads');

parentPort.on('message', ({ args: [job] }) => {
  const { name, hold, fail } = job;
  if (hold) {
    // Says it started, then blocks like a long synchronous aggregation until the test releases it.
    Atomics.add(hold, 1, 1);
    Atomics.notify(hold, 1);
    while (Atomics.load(hold, 0) === 0) Atomics.wait(hold, 0, 0, 5);
  }
  if (fail === 'throw') return parentPort.postMessage({ ok: false, error: 'bug in the aggregator' });
  if (fail === 'exit') process.exit(3);
  if (fail === 'crash') {
    setImmediate(() => {
      throw new Error('crashed');
    });
    return;
  }
  parentPort.postMessage({ ok: true, value: { name, threadId } });
});
