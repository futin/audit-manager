// The board's launch vocabulary: the closed lists a launch body is checked against, the command the session types, and the validator. Shared so the
// modal, the server and the tests read one definition.

import type { AgentsHealth, LaunchBody, LaunchSurface } from './types';

/** Mirrored from the dashboard's launch form (`server/lib/spawn.ts`); a value outside them is a 400. */
export const MODELS = ['opus', 'sonnet', 'haiku', 'fable'] as const;
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export const MAX_ROUNDS = 5;

/** The command the session types; `launchId` absent gives the modal's chip (the copy for typing it by hand). An Improve carries the board's firm read threshold. */
export function composeCommand(body: LaunchBody, readPct: number, launchId?: string): string {
  const tail = launchId === undefined ? [] : ['--launch', launchId];
  if (body.kind === 'measure') {
    const words = ['/improve', 'measure'];
    if (body.depth === 'deep') words.push('deep');
    if (body.serial) words.push('serial');
    if (body.full) words.push('full');
    if (body.dims !== null) words.push(body.dims.join(','));
    return [...words, ...tail].join(' ');
  }
  return ['/improve', body.dim, 'to', String(body.target), 'max', String(body.rounds), 'read', String(readPct), ...tail].join(' ');
}

/** Why the dashboard cannot start a session, or null when it can: one that did not answer and one that answered but cannot start sessions are told apart. */
export function cannotStartText(health: Pick<AgentsHealth, 'reachable' | 'spawnAvailable'>): string | null {
  if (health.spawnAvailable) return null;
  const why = health.reachable ? 'answered, but it cannot start sessions' : 'did not answer';
  return `The dashboard on this machine ${why}, so nothing can be started from here. Copy the command and type it instead.`;
}

/** The dimensions a launch would run on: an Improve's one, a Measure's list, or null for a whole-repo Measure, which names none. */
export function launchClaim(body: LaunchBody): string[] | null {
  return body.kind === 'improve' ? [body.dim] : body.dims;
}

/** What the row's current state says: every dimension name, those applicable, and each one's current score (null: unscored). */
export type LaunchContext = { dimensions: readonly string[]; applicable: readonly string[]; scores: Record<string, number | null> };

/** One dimension's cell in a row's state, as far as a launch reads it: a `measured` one carries its score. */
export type LaunchCell = { status: string; score?: number } | null | undefined;

/**
 * A row's `LaunchContext` from its state's cells: the one derivation the Run modal and the launch route share. A dimension with no cell stays applicable
 * with a null score; only a `not-applicable` cell takes it out.
 */
export function launchContext(dimensions: readonly string[], cells: Readonly<Record<string, LaunchCell>>): LaunchContext {
  const applicable = dimensions.filter((d) => cells[d]?.status !== 'not-applicable');
  const scores: Record<string, number | null> = {};
  for (const d of dimensions) {
    const cell = cells[d];
    scores[d] = cell && cell.status === 'measured' && typeof cell.score === 'number' ? cell.score : null;
  }
  return { dimensions, applicable, scores };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/** Checks every field against its closed vocabulary and the row's state; the `ok` body is rebuilt from the checked fields only. */
export function validateLaunchBody(raw: unknown, ctx: LaunchContext): { ok: LaunchBody } | { error: string } {
  if (!isObject(raw)) return { error: 'the launch body must be an object' };
  const { kind, surface, model, effort } = raw;
  if (kind !== 'measure' && kind !== 'improve') return { error: 'kind must be measure or improve' };
  if (surface !== 'dashboard' && surface !== 'desktop') return { error: 'surface must be dashboard or desktop' };
  if (surface === 'desktop' && (model !== undefined || effort !== undefined)) return { error: 'the desktop app uses its own model and effort' };
  if (model !== undefined && !(MODELS as readonly unknown[]).includes(model)) return { error: `model must be one of ${MODELS.join(', ')}` };
  if (effort !== undefined && !(EFFORTS as readonly unknown[]).includes(effort)) return { error: `effort must be one of ${EFFORTS.join(', ')}` };
  const common: { surface: LaunchSurface; model?: string; effort?: string } = { surface, ...(model === undefined ? {} : { model: model as string }), ...(effort === undefined ? {} : { effort: effort as string }) };

  if (kind === 'improve') {
    if (surface !== 'dashboard') return { error: 'an improve run needs the dashboard surface' };
    const { dim, target, rounds } = raw;
    if (typeof dim !== 'string' || !ctx.dimensions.includes(dim)) return { error: 'dim must be one dimension name' };
    if (!ctx.applicable.includes(dim)) return { error: `${dim} is not applicable to this repo` };
    const score = ctx.scores[dim];
    if (score === null || score === undefined) return { error: `${dim} has no score yet: measure it first` };
    if (score >= 100) return { error: `${dim} is already at 100` };
    if (!isInt(target, 1, 100)) return { error: 'target must be a whole number 1–100' };
    if (target <= score) return { error: `target must be above the current score ${score}` };
    if (!isInt(rounds, 1, MAX_ROUNDS)) return { error: `rounds must be a whole number 1–${MAX_ROUNDS}` };
    return { ok: { kind, ...common, dim, target, rounds } };
  }

  const { dims, depth, serial, full } = raw;
  if (depth !== 'quick' && depth !== 'deep') return { error: 'depth must be quick or deep' };
  if (typeof serial !== 'boolean') return { error: 'serial must be true or false' };
  if (typeof full !== 'boolean') return { error: 'full must be true or false' };
  if (full && depth !== 'deep') return { error: 'full needs deep' };
  if (dims !== null) {
    if (!Array.isArray(dims) || dims.length === 0) return { error: 'dims must be null (every dimension) or a non-empty list' };
    const names = new Set<string>();
    for (const d of dims) {
      if (typeof d !== 'string' || !ctx.dimensions.includes(d)) return { error: 'dims must be dimension names' };
      if (!ctx.applicable.includes(d)) return { error: `${d} is not applicable to this repo` };
      names.add(d);
    }
    return { ok: { kind, ...common, dims: [...names], depth, serial, full } };
  }
  return { ok: { kind, ...common, dims: null, depth, serial, full } };
}
