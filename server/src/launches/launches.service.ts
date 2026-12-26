import { randomBytes } from 'node:crypto';
import { BadGatewayException, BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';

import { ERROR_CODES } from '../../../shared/errors';
import { composeCommand, launchContext, validateLaunchBody, type LaunchContext } from '../../../shared/launch';
import { toBox, type LaunchRec, type LoopRec } from '../../../shared/run-box';
import type { RegistryEntry, RunRecord, RunView } from '../../../shared/types';
import { AgentsClient, MODES } from '../agents/agents.client';
import { amHome } from '../paths';
import { readRow, type RowData } from '../records/reader';
import { readable } from '../records/unreadable';
import { RegistryService } from '../registry/registry.service';
import { RepoStateReader } from '../rows/repo-state';
import { SettingsService } from '../settings/settings.service';
import { SKILL, type Listed, type ReadCache, type Skill } from '../skill/skill';
import { busyOf, dismissText, repoBusyText, severalHolder, severalText } from './run-busy';
import { buildRunView, collectRuns, wellFormedLaunch, wellFormedLoop } from './run-view';

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The wait of a post-spawn write's second try: past the lock's stale limit (10 s), so a lock left by a crashed writer is reclaimed, not waited out. */
const RETRY_WAIT_MS = 12_000;

@Injectable()
export class LaunchesService {
  private readonly locks = new Map<string, Promise<void>>();
  private readonly logger = new Logger(LaunchesService.name);
  private readonly logged = new Set<string>();
  /** One for the service's lifetime, under every listing and busy check: a 5 s poll of an unchanged home costs a readdir and a stat per file, no read. */
  private readonly cache: ReadCache;
  /** By repo path, the last context and the records it was folded from: the reader hands back the same objects while no file changed, so a poll folds none. */
  private readonly contexts = new Map<string, { runs: RunRecord[]; ctx: LaunchContext }>();

  constructor(
    @Inject(SKILL) private readonly skill: Skill,
    private readonly registry: RegistryService,
    private readonly agents: AgentsClient,
    private readonly settings: SettingsService
  ) {
    this.cache = skill.launch.newReadCache();
  }

  private skip(file: string, why: string): void {
    if (this.logged.has(file)) return;
    this.logged.add(file);
    this.logger.warn(`run view skips ${file}: ${why}`);
  }

  /** One listing of the repo's launch records and loops, as the busy gate reads them; a file of the wrong schema is skipped and logged once. */
  private list(home: string, repo: string): Listed {
    const { launches, skippedFiles } = this.skill.launch.listLaunches(home, repo, this.cache);
    for (const f of skippedFiles) this.skip(f, 'not a readable schema-1 launch record');
    return { launches, loops: this.skill.launch.listLoops(home, repo, this.cache) };
  }

  /** The part of a listing the run view can read; a record or loop with foreign field shapes is skipped and logged once. */
  private readable(listed: Listed): { launches: { file: string; record: LaunchRec }[]; loops: LoopRec[] } {
    const launches = listed.launches.filter((l) => wellFormedLaunch(l.record) || (this.skip(l.file, 'launch record fields have the wrong shape'), false));
    const loops = listed.loops
      .filter((l) => wellFormedLoop(l.loop) || (this.skip(l.file, 'loop.json fields have the wrong shape'), false))
      .map((l) => l.loop);
    return { launches, loops };
  }

  private entry(id: string): RegistryEntry {
    const entry = this.registry.read().entries.find((e) => e.id === id);
    if (!entry) throw new NotFoundException({ message: 'No such repo.', code: ERROR_CODES.noSuchRepo });
    return entry;
  }

  /** The row's dimension vocabulary as its state says it (`launchContext`, which the Run modal calls too): names, those applicable, and each score. */
  private context({ entry, runs }: RowData): LaunchContext {
    const held = this.contexts.get(entry.path);
    if (held && held.runs.length === runs.length && held.runs.every((r, i) => r === runs[i])) return held.ctx;
    const ctx = launchContext(this.skill.DIMENSIONS, new RepoStateReader(runs, this.skill).state?.dims ?? {});
    this.contexts.set(entry.path, { runs, ctx });
    return ctx;
  }

  /**
   * A post-spawn write of the board's own field (`sessionId`, or `failed` after a refusal). It never throws and never fails the request: a session may
   * already be running, and an error would invite a second launch. A busy lock (or a throw) gets a second try the request does not await, waiting past the
   * lock's stale limit; if that fails too, a warning names the launch and the field. Not awaited because the calls before it can already take 21 s of the
   * client's 30 s launch timeout.
   */
  private async writeAfterSpawn(file: string, launchId: string, field: string, patch: Record<string, unknown>): Promise<void> {
    const attempt = async (opts: { waitMs?: number }): Promise<string | null> => {
      try {
        const out = await this.skill.launch.updateLaunchAsync(file, 'board', patch, new Date(), opts);
        return 'error' in out ? out.error : null;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    };
    if ((await attempt({})) === null) return;
    void attempt({ waitMs: RETRY_WAIT_MS }).then((second) => {
      if (second !== null) this.logger.warn(`launch ${launchId}: ${field} not saved: ${second}`);
    });
  }

  /** Runs `fn` after every earlier call under `key` has finished: the per-repo lock around check-then-create (one process serves the board). */
  private async locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const chain = previous.then(() => gate);
    this.locks.set(key, chain);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === chain) this.locks.delete(key);
    }
  }

  private runLive(message: string): ConflictException {
    return new ConflictException({ message, code: ERROR_CODES.runLive });
  }

  async create(id: string, raw: unknown): Promise<{ launchId: string }> {
    const entry = this.entry(id);
    // Records that could not be read are a 500 here: scored dimensions would else be refused as never scored.
    const checked = validateLaunchBody(raw, this.context(readable(readRow(entry, this.skill))));
    if ('error' in checked) throw new BadRequestException({ message: checked.error });
    const body = checked.ok;
    const home = amHome();
    const lib = this.skill.launch;

    const made = await this.locked(entry.path, async () => {
      // The claim: the dimensions this launch would run on (none for a whole-repo Measure). A run on another dimension does not block it.
      const claim = body.kind === 'improve' ? [body.dim] : body.dims ?? null;
      const at = new Date();
      const busy = lib.isRepoBusy(home, entry.path, at, { cache: this.cache, ...(claim ? { dims: claim } : {}) });
      if (busy.busy) throw this.runLive(claim ? lib.oneRunPerDimension(busy, claim) : repoBusyText(busy.holders));
      if (claim && claim.length > 1) {
        const all = lib.isRepoBusy(home, entry.path, at, { cache: this.cache });
        const several = all.busy ? severalHolder(all.holders) : null;
        if (several) throw this.runLive(severalText(several.what));
      }
      const health = await this.agents.health();
      if (!health.spawnAvailable) {
        throw new ConflictException({
          message: 'The dashboard on this machine did not answer, so nothing can be started from here. Copy the command and type it instead.',
          code: ERROR_CODES.agentsDown
        });
      }
      if (body.surface === 'desktop' && !health.desktopAvailable) {
        throw new ConflictException({ message: 'The desktop app is not available to the dashboard: run on Dashboard', code: ERROR_CODES.desktopUnavailable });
      }
      if (health.spawnMaxPermission !== null && MODES.indexOf(health.spawnMaxPermission) < MODES.indexOf('auto')) {
        throw new ConflictException({
          message: "The dashboard's permission ceiling is below auto: raise it in the dashboard to run from the board",
          code: ERROR_CODES.permissionCeiling
        });
      }
      const project = await this.agents.projectFor(entry.path);
      if (project === 'lookup-failed') {
        throw new ConflictException({
          message: 'The dashboard on this machine did not list its projects, so nothing can be started from here. Retry, or copy the command and type it instead.',
          code: ERROR_CODES.agentsDown
        });
      }
      if (project === 'no-match') throw new ConflictException({ message: 'open this repo once in Claude Code, or pin it in the dashboard', code: ERROR_CODES.projectUnknown });

      const now = new Date();
      const launchId = lib.newLaunchId(now, randomBytes(3).toString('hex'));
      const file = lib.launchFile(home, launchId);
      // Only an improve command carries a setting.
      const defaulted = body.kind === 'improve' && this.settings.source() === 'defaults';
      const command = composeCommand(body, this.settings.get().firmReadPct, launchId);
      lib.writeLaunch(file, {
        schema: 1,
        launchId,
        row: id,
        repo: entry.path,
        ...body,
        command,
        status: 'starting',
        startedAt: now.toISOString(),
        updatedAt: now.toISOString()
      });
      if (defaulted) this.logger.warn(`launch ${launchId} uses default settings: the saved ones have not loaded from the database`);
      return { launchId, file, project: project.dirName, command };
    });

    const spawned = await this.agents.spawn({
      project: made.project,
      prompt: made.command,
      ...(body.model === undefined ? {} : { model: body.model }),
      ...(body.effort === undefined ? {} : { effort: body.effort }),
      surface: body.surface,
      permissionMode: 'auto',
      oneShot: body.surface === 'dashboard'
    });
    if ('unknown' in spawned) {
      // The dashboard took the request, or may have, so a session may be running: the record stays `starting` until the skill's own `started`, the liveness
      // window (Dashboard only) or a dismiss (a Desktop launch has no window) decides what it becomes. Only a definite refusal is a `failed`, which the skill
      // can never take back.
      this.logger.warn(`launch ${made.launchId}: ${spawned.unknown}; left starting`);
      return { launchId: made.launchId };
    }
    if ('refused' in spawned) {
      await this.writeAfterSpawn(made.file, made.launchId, 'status failed', { status: 'failed', reason: spawned.refused });
      throw new BadGatewayException({ message: spawned.refused });
    }
    await this.writeAfterSpawn(made.file, made.launchId, 'sessionId', { sessionId: spawned.sessionId });
    return { launchId: made.launchId };
  }

  live(id: string): RunView {
    const entry = this.entry(id);
    // The boxes and the busy gate come from the launch records, so an unreadable row still has them; only `applicable` is then every dimension.
    const ctx = this.context(readRow(entry, this.skill));
    const home = amHome();
    const now = new Date();
    const listed = this.list(home, entry.path);
    const view = buildRunView({
      ...this.readable(listed),
      applicable: ctx.applicable,
      now,
      liveness: (a) => this.skill.launch.liveness(a),
      pair: (r, l) => this.skill.launch.pairLoop(r, l),
      claim: (r, l) => this.skill.launch.boxClaim(r, l),
      agentsPublicUrl: this.agents.config().publicUrl
    });
    // The busy gate decides `live` and `busy`, in its own wording, so a greyed Run and the 409 it would have drawn read the same. It reads every record,
    // a malformed one included, which the boxes above skip: such a record greys Run with its reason and draws no box.
    const gate = this.skill.launch.isRepoBusy(home, entry.path, now, { listed });
    const busy = busyOf({
      holders: gate.busy ? gate.holders : [],
      dimensions: ctx.dimensions,
      applicable: ctx.applicable,
      perDim: (b, dims) => this.skill.launch.oneRunPerDimension(b, dims)
    });
    return { ...view, live: gate.busy, busy };
  }

  async dismiss(id: string, raw: unknown): Promise<void> {
    const entry = this.entry(id);
    if (!isObject(raw)) throw new BadRequestException({ message: 'the body must be an object' });
    const { launchId, loopId } = raw;
    if ((launchId === undefined) === (loopId === undefined)) throw new BadRequestException({ message: 'name one run: launchId or loopId' });
    const named = launchId ?? loopId;
    if (typeof named !== 'string' || !ID.test(named) || named.includes('..')) throw new BadRequestException({ message: 'the id is not valid' });

    const home = amHome();
    const lib = this.skill.launch;
    const now = new Date();
    const listed = this.list(home, entry.path);
    const runs = collectRuns({
      ...this.readable(listed),
      now,
      liveness: (a) => lib.liveness(a),
      pair: (r, l) => lib.pairLoop(r, l)
    });
    // A box's loopId is the loop's, or the record's when its loop.json is missing or unreadable (shared/run-box.ts), so either one finds the run.
    const run = runs.find((r) => (launchId !== undefined ? r.file !== null && r.launch.launchId === named : r.loop?.loopId === named || r.launch.loopId === named));
    if (!run) throw new NotFoundException({ message: 'No such run.', code: ERROR_CODES.noSuchRun });

    const box = toBox({ launch: run.launch, loop: run.loop, liveness: run.liveness, agentsPublicUrl: this.agents.config().publicUrl });
    if (run.liveness.state === 'live' && !box.dismissable) {
      const gate = lib.isRepoBusy(home, entry.path, now, { listed });
      const holder = gate.busy ? gate.holders.find((h) => (launchId !== undefined ? h.launchId === named : h.loopId === named)) : undefined;
      throw this.runLive(dismissText(holder ? holder.what : 'A run'));
    }
    const stamp = now.toISOString();
    if (run.file !== null) {
      const written = await lib.updateLaunchAsync(run.file, 'board', { dismissedAt: stamp }, now);
      // Another writer held the record past the lock's wait (or it vanished): nothing was written, and the client leaves the box for the next try.
      if ('error' in written) throw new ConflictException({ message: 'The run record is being written by another process: try again.' });
      return;
    }
    // A loop typed by hand has no record: a small one, carrying the loop id and the dismissal, stands in for it from here on.
    const launch = lib.newLaunchId(now, randomBytes(3).toString('hex'));
    const loop = run.loop as LoopRec;
    lib.writeLaunch(lib.launchFile(home, launch), {
      schema: 1,
      launchId: launch,
      origin: 'typed',
      row: id,
      repo: entry.path,
      kind: loop.kind ?? 'improve',
      loopId: loop.loopId,
      status: 'started',
      startedAt: loop.startedAt ?? stamp,
      dismissedAt: stamp,
      updatedAt: stamp
    });
  }
}
