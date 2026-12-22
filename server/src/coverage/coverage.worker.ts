import { parentPort } from 'node:worker_threads';

import { inProcess } from './aggregator';
import type { WorkerJob, WorkerReply } from './pool';

/** The pool's worker: one job at a time, each the in-process aggregator's method of the same name. */
parentPort!.on('message', async ({ kind, args }: WorkerJob) => {
  let reply: WorkerReply;
  try {
    reply = { ok: true, value: await (inProcess[kind] as (...a: unknown[]) => Promise<unknown>)(...args) };
  } catch (err) {
    reply = { ok: false, error: String((err as Error).stack ?? err) };
  }
  parentPort!.postMessage(reply);
});
