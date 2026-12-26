import { EventEmitter } from 'node:events';

import { inProcess } from '../../server/src/coverage/aggregator';
import type { WorkerJob, WorkerReply } from '../../server/src/coverage/pool';
import type { EvidenceRows, SelectedFacts } from '../../server/src/coverage/signals';
import { batch } from '../coverage-seed';

// The worker runs only as compiled code in a thread of its own, so here it is loaded in process with a stand-in for its end of the message channel.
const mockPort = Object.assign(new EventEmitter(), { postMessage: jest.fn() });
jest.mock('node:worker_threads', () => ({ ...jest.requireActual('node:worker_threads'), parentPort: mockPort }));

/** Sends one job and returns the worker's one reply. */
async function send(job: WorkerJob): Promise<WorkerReply> {
  const replied = new Promise<WorkerReply>((resolve) => mockPort.postMessage.mockImplementation(resolve));
  mockPort.emit('message', job);
  const reply = await replied;
  expect(mockPort.postMessage).toHaveBeenCalledTimes(1);
  return reply;
}

const { runs, ...tables } = batch('e1', 'r1');
const facts: SelectedFacts = {
  runs: [{ runId: 'r1', state: 'ingested', evidence: { run: runs[0], ...tables } as unknown as EvidenceRows }],
  loops: [],
  verificationCommand: 'verify x'
};

describe('the coverage worker', () => {
  beforeAll(async () => {
    await import('../../server/src/coverage/coverage.worker');
  });
  beforeEach(() => {
    mockPort.postMessage.mockReset();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('posts the result of the aggregator method the job names, called with every argument', async () => {
    const query = { offset: 1, limit: 1 };
    const reply = await send({ kind: 'files', args: [facts, {}, query] });
    expect(reply).toEqual({ ok: true, value: await inProcess.files(facts, {}, query) });
    expect(reply).toMatchObject({ value: { status: 'ok', total: 2, offset: 1, limit: 1 } });
  });

  it('posts the stack of a job that throws, and takes the next one', async () => {
    const err = new Error('bug in the aggregator');
    jest.spyOn(inProcess, 'summarize').mockRejectedValueOnce(err);
    expect(await send({ kind: 'summarize', args: [facts, {}] })).toEqual({ ok: false, error: err.stack });
    mockPort.postMessage.mockReset();
    expect(await send({ kind: 'summarize', args: [facts, {}] })).toMatchObject({ ok: true, value: { status: 'ok' } });
  });

  it('posts what was thrown when it is not an error', async () => {
    jest.spyOn(inProcess, 'summarize').mockRejectedValueOnce('plain text');
    expect(await send({ kind: 'summarize', args: [facts, {}] })).toEqual({ ok: false, error: 'plain text' });
  });
});
