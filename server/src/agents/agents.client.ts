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

/**
 * A spawn's outcome. `refused`: the dashboard said no (a non-2xx) or could not be reached, so nothing started. `unknown`: it took the request but no
 * session id came back — the budget ran out, or a desktop launch is held in the app — so a session may exist and the launch must not be marked failed.
 */
export type SpawnAnswer = { sessionId: string } | { refused: string } | { unknown: string };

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

  /** The dashboard project (its `dirName`) whose path is `repoPath`; null when none matches or the dashboard did not answer. */
  async projectFor(repoPath: string): Promise<string | null> {
    const res = await this.call('GET', '/api/configs');
    if (!res || !res.ok) return null;
    const body = res.json as { projects?: { dirName?: unknown; path?: unknown }[] } | null;
    const hit = (body?.projects ?? []).find((p) => typeof p.path === 'string' && typeof p.dirName === 'string' && p.path === repoPath);
    return hit ? (hit.dirName as string) : null;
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
    if (res === 'unreachable') return { refused: 'the dashboard did not answer' };
    const answer = res.json as { sessionId?: unknown; error?: unknown } | null;
    if (!res.ok) return { refused: typeof answer?.error === 'string' ? answer.error : `the dashboard answered ${res.status}` };
    // A desktop launch may come back without an id: the app holds the session until the owner's go.
    if (typeof answer?.sessionId !== 'string') return { unknown: 'the dashboard returned no session id' };
    return { sessionId: answer.sessionId };
  }

  /** One call under its budget, the body read included; null when nothing complete came back (refused connection, timeout, a body that stalls). */
  private async call(method: 'GET' | 'POST', path: string, body?: unknown, budgetMs = this.timeoutMs): Promise<Answer | null> {
    const res = await this.send(method, path, body, budgetMs);
    return typeof res === 'string' ? null : res;
  }

  /** `call`, telling its own budget running out (`timeout`: the request may have been taken) apart from a call that never got through (`unreachable`). */
  private async send(method: 'GET' | 'POST', path: string, body?: unknown, budgetMs = this.timeoutMs): Promise<Answer | 'timeout' | 'unreachable'> {
    const cfg = this.config();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), budgetMs);
    try {
      const res = await fetch(`${cfg.url}${path}`, {
        method,
        headers: { ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: ctl.signal
      });
      const text = await res.text();
      let json: unknown = null;
      try {
        json = JSON.parse(text);
      } catch {
        // not JSON: callers treat it as no body
      }
      return { ok: res.ok, status: res.status, json };
    } catch {
      return ctl.signal.aborted ? 'timeout' : 'unreachable';
    } finally {
      clearTimeout(timer);
    }
  }
}
