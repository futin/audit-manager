import { Injectable } from '@nestjs/common';

import type { AgentsHealth } from '../../../shared/types';

/*
 * The one place the board talks to claude-agents-dashboard (health, project list, spawn). The three variables are read per call, so a test overriding
 * process.env between cases sees the override. Every call carries the bearer token: from Docker the dashboard sees the board as a LAN peer and refuses
 * writes without it. Nothing here throws: a dashboard that is down, slow or refusing is an answer, and the callers branch on it.
 */

export const AGENTS_TIMEOUT_MS = 3_000;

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
const MODES = ['plan', 'acceptEdits', 'auto', 'bypassPermissions'];

@Injectable()
export class AgentsClient {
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
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') return OFF;
    const ceiling = typeof body.spawnMaxPermission === 'string' && MODES.includes(body.spawnMaxPermission) ? body.spawnMaxPermission : null;
    return { reachable: true, spawnAvailable: body.spawnAvailable === true, desktopAvailable: body.desktopAvailable === true, spawnMaxPermission: ceiling };
  }

  /** The dashboard project (its `dirName`) whose path is `repoPath`; null when none matches or the dashboard did not answer. */
  async projectFor(repoPath: string): Promise<string | null> {
    const res = await this.call('GET', '/api/configs');
    if (!res || !res.ok) return null;
    const body = (await res.json().catch(() => null)) as { projects?: { dirName?: unknown; path?: unknown }[] } | null;
    const hit = (body?.projects ?? []).find((p) => typeof p.path === 'string' && typeof p.dirName === 'string' && p.path === repoPath);
    return hit ? (hit.dirName as string) : null;
  }

  async spawn(req: SpawnRequest): Promise<{ sessionId: string } | { refused: string }> {
    const body = {
      project: req.project,
      prompt: req.prompt,
      ...(req.model === undefined ? {} : { model: req.model }),
      ...(req.effort === undefined ? {} : { effort: req.effort }),
      surface: req.surface,
      permissionMode: req.permissionMode,
      oneShot: req.oneShot
    };
    const res = await this.call('POST', '/api/spawn', body);
    if (!res) return { refused: 'the dashboard did not answer' };
    const answer = (await res.json().catch(() => null)) as { sessionId?: unknown; error?: unknown } | null;
    if (!res.ok) return { refused: typeof answer?.error === 'string' ? answer.error : `the dashboard answered ${res.status}` };
    // A desktop launch may come back without an id: the app holds the session until the owner's go.
    if (typeof answer?.sessionId !== 'string') return { refused: 'the dashboard returned no session id' };
    return { sessionId: answer.sessionId };
  }

  /** One call under the 3 s budget; null when nothing came back (refused connection, timeout). */
  private async call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Response | null> {
    const cfg = this.config();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), AGENTS_TIMEOUT_MS);
    try {
      return await fetch(`${cfg.url}${path}`, {
        method,
        headers: { ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: ctl.signal
      });
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
