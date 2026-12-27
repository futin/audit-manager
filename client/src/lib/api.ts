import type { CoverageSource } from '../../../shared/coverage';
import type { AgentsHealth, LaunchBody, RunView, StateView } from '../../../shared/types';

/** The board API could not be reached: a network failure, or an empty or non-JSON 5xx from the dev proxy (the API container is down). */
export class ApiDownError extends Error {
  constructor(message = 'The board API is not reachable.') {
    super(message);
    this.name = 'ApiDownError';
  }
}

/** The API answered with an error: `status`, the `{ message }` it sent, and its machine `code` (`shared/errors.ts`) when the body carries a string one. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code: string | null = null
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** The API answered that what was asked for is not there or not valid (a 4xx), as opposed to failing to answer or answering that it failed. */
export const isRefusal = (e: Error): boolean => e instanceof ApiError && e.status < 500;

/**
 * How long one request may take, headers and body together, before it is abandoned as `ApiDownError`. Every request but a launch and a coverage read gets
 * this.
 */
export const REQUEST_TIMEOUT_MS = 15_000;

/**
 * How long `postLaunch` waits. It must exceed the server's launch chain — `agents.health()` and `agents.projectFor()` (`AGENTS_TIMEOUT_MS` each) then
 * `agents.spawn()` (`SPAWN_TIMEOUT_MS`), 2 × 3 s + 15 s = 21 s in `server/src/agents/agents.client.ts` — with margin for the per-repo lock wait and the two
 * launch-record writes; a shorter budget reports a failure for a launch the server goes on to start. `test/server/request-budgets.test.ts` guards the sum.
 */
export const LAUNCH_TIMEOUT_MS = 30_000;

/**
 * How long a coverage read (`getCoverage`) waits. It must exceed the slowest answer the server still gives, its typed “busy” included: the wait for a read
 * slot (`waitMs`), the read's deadline (`deadlineMs`, both in `server/src/coverage/gate.ts`) and the statement running when that passes (`STATEMENT_TIMEOUT_MS`
 * in `server/src/coverage/reader.ts`), 5 s + 15 s + 5 s = 25 s. A shorter budget reports the board as down while the server is still reading.
 * `test/server/request-budgets.test.ts` guards the sum.
 */
export const COVERAGE_TIMEOUT_MS = 30_000;

/**
 * How long a file's source (`getSource`) waits. The server reads the database as for any coverage read, 25 s at most, and then has `SOURCE_DEADLINE_MS`
 * (`server/src/coverage/source.ts`) to read the file from git: 55 s in all. The same test guards this sum.
 */
export const SOURCE_TIMEOUT_MS = 60_000;

/** `signal` cancels the request: it then rejects with an `AbortError` `DOMException` (see `isAbort`), never `ApiDownError`. */
export type RequestOpts = { signal?: AbortSignal };

/**
 * `sendJson`'s own options: `timeoutMs` replaces `REQUEST_TIMEOUT_MS` for this one request; `onHeaders` is called once with the response headers of a 2xx whose
 * body parsed, and never for a request that rejects.
 */
export type SendOpts = RequestOpts & { timeoutMs?: number; onHeaders?: (headers: Headers) => void };

/** True for the rejection a caller-aborted request gives: a superseded request, never a failure to show. */
export function isAbort(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError';
}

const abortError = () => new DOMException('The request was aborted.', 'AbortError');

/** `GET /api/rows/:id/state`: what the State view draws. */
export function getState(id: string, opts: RequestOpts = {}): Promise<StateView> {
  return getJson<StateView>(`/api/rows/${encodeURIComponent(id)}/state`, opts);
}

export function getJson<T>(path: string, opts: SendOpts = {}): Promise<T> {
  return sendJson<T>('GET', path, undefined, opts);
}

/**
 * One request under its own `AbortController`, aborted after `opts.timeoutMs` (default `REQUEST_TIMEOUT_MS`) or when the caller's signal aborts — forwarded
 * through an `abort` listener rather than `AbortSignal.any`, which jsdom lacks. Both the fetch and the body read race that abort, so a server that accepts
 * the connection and then stalls, before or during the body, still settles. A 2xx whose body cannot be read is `ApiDownError`, so a cut-off reply never
 * resolves as an empty success. The timer and the listener are cleared however the request ends.
 */
export async function sendJson<T>(method: string, path: string, body?: unknown, opts: SendOpts = {}): Promise<T> {
  const { res, text } = await send(method, path, body, opts);
  const reply = parseReply<T>(res, text);
  opts.onHeaders?.(res.headers);
  return reply;
}

/** A GET of any coverage route that answers JSON. */
export function getCoverage<T>(path: string, opts: RequestOpts = {}): Promise<T> {
  return getJson<T>(path, { signal: opts.signal, timeoutMs: COVERAGE_TIMEOUT_MS });
}

/**
 * `GET …/file/source`: the file's text, sent as `text/plain`, or the typed state answered as JSON in its place. The content type alone tells them apart,
 * so a source file that is JSON stays text.
 */
export async function getSource(path: string, opts: RequestOpts = {}): Promise<{ text: string } | CoverageSource> {
  const { res, text } = await send('GET', path, undefined, { signal: opts.signal, timeoutMs: SOURCE_TIMEOUT_MS });
  if (res.ok && res.headers.get('content-type')?.startsWith('text/plain')) return { text };
  return parseReply<CoverageSource>(res, text);
}

/** The request itself: the response and its body, not yet read as anything. */
async function send(method: string, path: string, body: unknown, opts: SendOpts): Promise<{ res: Response; text: string }> {
  const caller = opts.signal;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  if (caller?.aborted) throw abortError();
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, timeoutMs);
  const forward = () => ctl.abort();
  caller?.addEventListener('abort', forward);
  const aborted = new Promise<never>((_, reject) => ctl.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  aborted.catch(() => undefined);
  const raced = <V>(p: Promise<V>) => Promise.race([p, aborted]);
  // An abort is the caller's (AbortError) or the timeout's (ApiDownError); any other failure to get a response is the API being unreachable.
  const failure = () => (timedOut ? new ApiDownError(`The board API did not answer in ${timeoutMs / 1000} s.`) : ctl.signal.aborted ? abortError() : new ApiDownError());
  try {
    let res: Response;
    try {
      res = await raced(
        fetch(path, {
          method,
          signal: ctl.signal,
          ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
        })
      );
    } catch {
      throw failure();
    }
    let text: string;
    try {
      text = await raced(res.text());
    } catch {
      // A 2xx whose body cannot be read is the connection dropping mid-reply, never an empty success; a non-2xx keeps its status-based mapping.
      if (ctl.signal.aborted || res.ok) throw failure();
      text = '';
    }
    return { res, text };
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener('abort', forward);
  }
}

function parseReply<T>(res: Response, text: string): T {
  let parsed: unknown;
  let isJson = true;
  try {
    parsed = text === '' ? undefined : JSON.parse(text);
  } catch {
    isJson = false;
  }
  if (res.ok) {
    if (!isJson) throw new ApiDownError();
    return parsed as T;
  }
  // Vite's proxy answers an unreachable API with an empty-body 500, so an empty or non-JSON 5xx means the API is down; a JSON 5xx is the API's own error.
  if (res.status >= 500 && (text === '' || !isJson)) throw new ApiDownError();
  const message = isJson && parsed && typeof parsed === 'object' && typeof (parsed as { message?: unknown }).message === 'string' ? (parsed as { message: string }).message : `Request failed (${res.status})`;
  const code = isJson && parsed && typeof parsed === 'object' && typeof (parsed as { code?: unknown }).code === 'string' ? (parsed as { code: string }).code : null;
  throw new ApiError(res.status, message, code);
}

/**
 * `POST /api/rows/:row/launches`: starts a run, waiting up to `LAUNCH_TIMEOUT_MS`. 200 `{ launchId }`; an `ApiError` with the refusal's message and `code`
 * otherwise.
 */
export function postLaunch(rowId: string, body: LaunchBody, opts: RequestOpts = {}): Promise<{ launchId: string }> {
  return sendJson<{ launchId: string }>('POST', `/api/rows/${encodeURIComponent(rowId)}/launches`, body, { signal: opts.signal, timeoutMs: LAUNCH_TIMEOUT_MS });
}

/** `GET /api/rows/:row/live`: the run view (boxes of what is running or just ended on the repo). */
export function getLive(rowId: string, opts: RequestOpts = {}): Promise<RunView> {
  return getJson<RunView>(`/api/rows/${encodeURIComponent(rowId)}/live`, opts);
}

/** `POST /api/rows/:row/live/dismiss`: removes one ended box, named by its launch or loop id (204). */
export function dismissLive(rowId: string, id: { launchId: string } | { loopId: string }, opts: RequestOpts = {}): Promise<void> {
  return sendJson<void>('POST', `/api/rows/${encodeURIComponent(rowId)}/live/dismiss`, id, opts);
}

/** `GET /api/agents/health`: what the local dashboard can do; all false when it did not answer. */
export function getAgentsHealth(opts: RequestOpts = {}): Promise<AgentsHealth> {
  return getJson<AgentsHealth>('/api/agents/health', opts);
}
