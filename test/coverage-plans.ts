import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { REPO_ROOT } from '../server/src/skill/skill';
import type { Batch } from './coverage-seed';

/** Batches planned by the host's real planner over small repositories built here. */

/* eslint-disable @typescript-eslint/no-explicit-any */
const skill = (name: string): Promise<any> => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const importEsm = require(join(REPO_ROOT, 'server/src/skill/import-esm.cjs')) as (url: string) => Promise<any>;
  return importEsm(pathToFileURL(join(REPO_ROOT, 'skills/audit', name)).href);
};

/** Starts a git repository over `dir`, commits what is there and returns the step that commits the next state. */
function committer(dir: string): () => void {
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' });
  const commitAll = () => {
    git('add', '-A');
    git('commit', '-q', '-m', 'c');
  };
  git('init', '-q');
  commitAll();
  return commitAll;
}

const batchOf = ({ facts }: any, e: string): Batch => ({
  runs: [{ ...facts.run, e }], files: facts.files, dimensions: facts.dimensions, decisions: facts.decisions, shards: facts.shards,
  assignments: facts.assignments, agents: [], events: [], event_files: [], spans: [], issues: []
});

/** Over one unchanged repository: the first audit with its next-run preview, and the run after it. */
export async function realPlans(root: string): Promise<{ anchor: Batch; after: Batch }> {
  // One at a time: Jest's module linker fails on parallel imports that share a dependency.
  const { runCensus } = await skill('census.mjs');
  const ledger = await skill('ledger.mjs');
  const record = await skill('record.mjs');
  const { capturePlan } = await skill('plan-facts.mjs');
  const { previewNext } = await skill('next-plan.mjs');
  const { withOutcome } = await skill('evidence-batch.mjs');
  const dir = join(root, 'planned');
  mkdirSync(dir);
  const sources = ['a.ts', 'b.ts', 'c.ts', 'd.ts'];
  for (const name of sources) writeFileSync(join(dir, name), Array.from({ length: 100 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n');
  const commitAll = committer(dir);

  const dims = ['bugs', 'security'];
  const dimensionsMd = readFileSync(join(REPO_ROOT, 'skills/audit/references/dimensions.md'), 'utf8');
  const census = runCensus(dir);
  const inventory = { paths: sources, status: 'complete' };
  const common = { repoRoot: dir, census, tier: 'deep', dims, full: false, dimensionsMd, inventory };
  const first = capturePlan({ ...common, ledgerResult: { missing: true }, now: new Date('2026-11-30T09:05:03Z') });
  const scope = { ...first.scope, scopePath: '.' };

  // What a finished first audit writes: a and b read whole, c just under half, d dispatched and unread.
  const reads = { 'a.ts': [[1, 100]], 'b.ts': [[1, 50]], 'c.ts': [[1, 49]] };
  const spansByDim = new Map(dims.map((dim) => [dim, new Map(Object.entries(reads).map(([p, spans]) => [p, { spans, okReads: 1, errored: 0 }]))]));
  const entries = record.buildEntries({
    scope, spansByDim, tier: 'deep', currentVersions: ledger.contentVersions(dir, Object.keys(scope.versions), { git: true }), reportedShards: new Map(),
    ledger: null
  });
  const written = record.applyRun(null, entries, scope, { full: true, inScope: new Map(dims.map((dim) => [dim, record.dimUniverse(scope, dim)])) });
  ledger.writeLedgerFile(dir, ledger.serializeLedger(written));
  commitAll();

  const later = new Date('2026-12-02T10:00:00Z');
  const preview = previewNext({ repoRoot: dir, scope, census, inventory, after: written, dimensionsMd, now: later, dims });
  const second = capturePlan({ ...common, ledgerResult: ledger.readLedger(join(dir, 'audits', 'coverage.json'), { scope: '.' }), now: later });

  return { anchor: withOutcome(batchOf(first, ''), { ledgerStatus: 'written', ledgerDigest: null, preview }), after: batchOf(second, '') };
}

/**
 * One first deep plan per set of dimensions, over one pnpm repository: `a.ts` of 100 lines and two `package.json`, which only the script dimension
 * `dependencies` has in scope (the census lists them for it only while a `pnpm-lock.yaml` sits at the audited root). Versions are stored as confirmed, as a
 * finished run stores those of an unchanged tree.
 */
export async function dependencyPlans(root: string, dimSets: string[][]): Promise<Batch[]> {
  const { runCensus } = await skill('census.mjs');
  const { capturePlan } = await skill('plan-facts.mjs');
  const dir = join(root, 'pnpm');
  mkdirSync(join(dir, 'packages', 'x'), { recursive: true });
  const files: Record<string, string> = {
    'a.ts': Array.from({ length: 100 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n',
    'package.json': '{\n  "name": "root",\n  "private": true\n}\n',
    'packages/x/package.json': '{\n  "name": "x"\n}\n',
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n"
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  committer(dir);
  const dimensionsMd = readFileSync(join(REPO_ROOT, 'skills/audit/references/dimensions.md'), 'utf8');
  const census = runCensus(dir);
  const inventory = { paths: Object.keys(files), status: 'complete' };
  const common = { repoRoot: dir, census, tier: 'deep', full: false, dimensionsMd, inventory, ledgerResult: { missing: true } };
  return dimSets.map((dims) => {
    const planned = batchOf(capturePlan({ ...common, dims, now: new Date('2026-11-30T09:05:03Z') }), '');
    planned.files = planned.files.map((f) => (f.version_state === 'measured' ? { ...f, version_state: 'confirmed' } : f));
    return planned;
  });
}
