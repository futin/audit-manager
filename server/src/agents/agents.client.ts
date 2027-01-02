import { Injectable } from '@nestjs/common';

import type { AgentsHealth } from '../../../shared/types';

/*
 * The one place the board talks to claude-agents-dashboard (health, project list, spawn). The three variables are read per call, so a test overriding
 * process.env between cases sees the override. Every call carries the bearer token: from Docker the dashboard sees the board as a LAN peer and refuses
 * writes without it. Nothing here throws: a dashboard that is down, slow or refusing is an answer, and the callers branch on it.
 */

export const AGENTS_TIMEOUT_MS = 3_000;
/** A spawn may take longer than a health or project read. */
export const SPAWN_TIMEOUT_MS = 15_000;

type Answer = { ok: boolean; status: number; json: unknown };
/** The status line and headers came back, then the body read failed: the dashboard took the request and its reply was lost. */
type Lost = { lost: true; ok: boolean; status: number };

/**
 * A spawn's outcome. `refused`: the dashboard said no (a non-2xx, its body read or not) or no connection to it was ever made, so nothing started. `unknown`:
 * it took the request, or may have, but no session id came back — the budget ran out before any headers or after a 2xx's, the connection dropped before any
 * headers, a 2xx reply was cut off after them, or a desktop launch is held in the app — so a session may exist and the launch must not be marked failed.
 */
export type SpawnAnswer = { sessionId: string } | { refused: string } | { unknown: string };

/**
 * The fetch failures that prove no connection was made, so the dashboard never saw the request. Any other failure before the headers counts as "may have
 * started": a wrong `unknown` leaves a `starting` record that can still end (a Dashboard launch by its liveness window, a Desktop one, which has no window,
 * when the user dismisses it), while a wrong `refused` writes a `failed` that nothing can take back and frees the repo for a second launch.
 */
const NEVER_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL', 'UND_ERR_CONNECT_TIMEOUT']);

/** The system or undici code of a fetch rejection, which fetch nests one level down in `cause`. */
const causeCode = (e: unknown): unknown => (e as { cause?: { code?: unknown } | null } | null)?.cause?.code;

export type AgentsConfig = { url: string; publicUrl: string; token: string };

export type SpawnRequest = {
  project: string;
  prompt: string;
  model?: string;
  effort?: string;
  surface: 'dashboard' | 'desktop';
  permissionMode: 'auto';
  oneShot: boolean;
};

export type HealthAnswer = AgentsHealth & { spawnMaxPermission: string | null };

/** The dashboard's project for a repo; `no-match`: its whole list came back without the repo; `lookup-failed`: no list came back, so nothing is known. */
export type ProjectAnswer = { dirName: string } | 'no-match' | 'lookup-failed';

const OFF: HealthAnswer = { reachable: false, spawnAvailable: false, desktopAvailable: false, spawnMaxPermission: null };
/** The dashboard's permission modes, lowest first. */
export const MODES = ['plan', 'acceptEdits', 'auto', 'bypassPermissions'];

@Injectable()
export class AgentsClient {
  /** Budgets, injectable for tests: reads (health, projects) and spawn. */
  timeoutMs = AGENTS_TIMEOUT_MS;
  spawnTimeoutMs = SPAWN_TIMEOUT_MS;

  config(env: NodeJS.ProcessEnv = process.env): AgentsConfig {
    const clean = (v: string | undefined, fallback: string) => ((v ?? '').trim() || fallback).replace(/\/+$/, '');
    return {
      url: clean(env.AM_AGENTS_URL, 'http://host.docker.internal:4173'),
      publicUrl: clean(env.AM_AGENTS_PUBLIC_URL, 'http://localhost:4173'),
      token: (env.AM_AGENTS_TOKEN ?? '').trim()
    };
  }

  /** The dashboard's `/api/health`, strictly read; all false and a null ceiling on a refusal, a failure or a 3 s hang. */
  async health(): Promise<HealthAnswer> {
    const res = await this.call('GET', '/api/health');
    if (!res || !res.ok) return OFF;
    const body = res.json as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') return OFF;
    const ceiling = typeof body.spawnMaxPermission === 'string' && MODES.includes(body.spawnMaxPermission) ? body.spawnMaxPermission : null;
    return { reachable: true, spawnAvailable: body.spawnAvailable === true, desktopAvailable: body.desktopAvailable === true, spawnMaxPermission: ceiling };
  }

  /** The dashboard project whose path is `repoPath`. */
  async projectFor(repoPath: string): Promise<ProjectAnswer> {
    const res = await this.call('GET', '/api/configs');
    const projects = res?.ok ? (res.json as { projects?: unknown } | null)?.projects : undefined;
    if (!Array.isArray(projects)) return 'lookup-failed';
    const hit = (projects as ({ dirName?: unknown; path?: unknown } | null)[]).find((p) => typeof p?.dirName === 'string' && p.path === repoPath);
    return hit ? { dirName: hit.dirName as string } : 'no-match';
  }

  async spawn(req: SpawnRequest): Promise<SpawnAnswer> {
    const body = {
      project: req.project,
      prompt: req.prompt,
      ...(req.model === undefined ? {} : { model: req.model }),
      ...(req.effort === undefined ? {} : { effort: req.effort }),
      surface: req.surface,
      permissionMode: req.permissionMode,
      oneShot: req.oneShot
    };
    const res = await this.send('POST', '/api/spawn', body, this.spawnTimeoutMs);
    if (res === 'timeout') return { unknown: 'the dashboard did not answer in time' };
    if (res === 'dropped') return { unknown: 'the connection to the dashboard dropped before it answered' };
    if (res === 'unreachable') return { refused: 'the dashboard did not answer' };
    // The headers arrived, so the dashboard took the request: a 2xx may have started a session, a non-2xx said no before the body was lost.
    if ('lost' in res) {
      return res.ok ? { unknown: 'the dashboard took the spawn but its reply was cut off' } : { refused: `the dashboard answered ${res.status}` };
    }
    const answer = res.json as { sessionId?: unknown; error?: unknown } | null;
    if (!res.ok) return { refused: typeof answer?.error === 'string' ? answer.error : `the dashboard answered ${res.status}` };
    // A desktop launch may come back without an id: the app holds the session until the owner's go.
    if (typeof answer?.sessionId !== 'string') return { unknown: 'the dashboard returned no session id' };
    return { sessionId: answer.sessionId };
  }

  /** One call under its budget, the body read included; null when nothing complete came back (no connection, a dropped one, a timeout, a cut body). */
  private async call(method: 'GET' | 'POST', path: string, body?: unknown, budgetMs = this.timeoutMs): Promise<Answer | null> {
    const res = await this.send(method, path, body, budgetMs);
    return typeof res === 'string' || 'lost' in res ? null : res;
  }

  /**
   * `call`, telling apart why no complete answer came back: its own budget ran out (`timeout`: the request may have been taken), the status and headers
   * arrived but the body read failed (`Lost`: the request was taken, the reply was cut off), the connection failed before any headers (`dropped`: the request
   * may have been taken), or no connection was ever made (`unreachable`). A non-2xx whose body ran out of budget is `Lost` too: its status is the answer.
   */
  private async send(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    budgetMs = this.timeoutMs
  ): Promise<Answer | Lost | 'timeout' | 'dropped' | 'unreachable'> {
    const cfg = this.config();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), budgetMs);
    let head: { ok: boolean; status: number } | null = null;
    try {
      const res = await fetch(`${cfg.url}${path}`, {
        method,
        headers: { ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: ctl.signal
      });
      head = { ok: res.ok, status: res.status };
      const text = await res.text();
      let json: unknown = null;
      try {
        json = JSON.parse(text);
      } catch {
        // not JSON: callers treat it as no body
      }
      return { ok: res.ok, status: res.status, json };
    } catch (e) {
      if (ctl.signal.aborted && (!head || head.ok)) return 'timeout';
      if (head) return { lost: true, ...head };
      return NEVER_CONNECTED.has(causeCode(e) as string) ? 'unreachable' : 'dropped';
    } finally {
      clearTimeout(timer);
    }
  }
}
