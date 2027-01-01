import type { PlansView } from './plans';
import type { BOARD_SETTING_VALUES } from './settings';

export type Grade = 'A' | 'B' | 'C' | 'D' | 'E' | 'F';

/** Finding counts by severity: Critical, Important, Minor. */
export type Counts = { C: number; I: number; M: number };

export type Severity = 'Critical' | 'Important' | 'Minor';
export type FindingStatus = 'new' | 'still-open' | 'carried-unchanged' | 'carried-deferred' | 'carried-not-run' | 'resolved' | 'refuted';

/** One finding of a run record (`docs/subsystems/run-json.md`, *findings*). Only the fields `validateRun` checks are required. */
export type Finding = {
  id: string;
  severity: Severity;
  dimensions: string[];
  status: FindingStatus;
  reason?: 'dimension not run' | 'auditor at line cap';
  file?: string;
  line?: number;
  claim?: string;
  evidence?: string;
  failureScenario?: string;
  verification?: string;
  firstSeen?: string;
  cited?: { path: string; v?: string }[];
  fix?: string;
  /**
   * Set only on a finding a script filed: `tests-sync:<source>`, `tests-stamp`, `docs-sync:<doc>`, `docs-budget:<doc>`, `deps:<package>` or `deps-behind`
   * (`run-json.md`).
   */
  key?: string;
  /** Only on a `new` finding without a `key`; absent when it cannot be told. */
  origin?: 'introduced' | 'older';
  /** How many files a grouped finding stands for. */
  standsFor?: number;
};

export type Buckets = {
  inScope: number;
  changed: number;
  unread?: number;
  stale?: number;
  deferred?: number;
  dependents: number;
  sample: number;
  skipped: number;
  dispatched: number | null;
  read: number | null;
  listed: number | null;
  changedNotRead: number | null;
  neverCovered: number | null;
  oldestCoverage: string | null;
  readShare: number | null;
  sampleOldest: string | null;
};

export type DimensionResult = {
  grade: Grade | null;
  score?: number | null;
  note?: string;
  C?: number;
  I?: number;
  M?: number;
  /** The weight of the Minors in the score, only when it differs from `M`. */
  minorsWeighed?: number;
  summary?: string;
  buckets?: Buckets;
};

export type AgentUsage = { inputTotal: number; input: number; cacheRead: number; cacheCreation: number; output: number; messages: number; toolCalls?: number; peakContext?: number; compacted?: number };

/** One dimension in a `RepoState`: its latest measurement (`depth: 'check'` is reserved for a lighter, non-audit measurement) or why it does not apply. */
export type StateEntry =
  | {
      status: 'measured';
      depth: 'audit' | 'check';
      score: number;
      grade: Grade;
      C: number;
      I: number;
      M: number;
      /** The weight of the Minors in the score, only when it differs from `M`. */
      minorsWeighed?: number;
      runId: string;
      commit: string | null;
      tier: 'quick' | 'deep' | null;
      inScope: number | null;
      readShare: number | null;
      /** Files of the dimension's scope that changed since it was measured; null when a reader folded the state and could not run git. */
      changedSince: number | null;
    }
  | { status: 'not-applicable'; reason: string; runId: string };

/**
 * The state block of a run record: `basis` is the run ids folded in, ending in the record's own `runId`; a reconciled block ends in its own id, which need
 * not be the newest.
 */
export type RepoState = {
  basis: string[];
  overall: { grade: Grade | null; score: number | null; heldBy: string | null };
  dims: Record<string, StateEntry>;
};

/** A run record, `audits/<date>-audit[-N].json` (`docs/subsystems/run-json.md`, schema 1). Optional fields are absent from a minimal valid record. */
export type Run = {
  schema: 1;
  runId: string;
  /** The deep run's evidence identity (a lowercase UUID); absent on quick, imported and older records. */
  evidenceId?: string;
  repo?: string;
  scope?: string;
  commit?: string | null;
  date: string;
  tier?: 'quick' | 'deep';
  serial?: boolean;
  /** How many auditors filled the shards of two dimensions; absent when none did. */
  paired?: number;
  mode?: Record<string, { mode: 'delta' | 'full'; reason?: string }>;
  dims: { run: string[]; skipped: { dim: string; reason: string }[] };
  priorReport?: string | null;
  reportPath?: string;
  overall?: { grade: Grade | null; bump: boolean; score?: number | null; heldBy?: string };
  /** Set on a record rebuilt from older audit reports (`legacy-chain.mjs`). */
  imported?: { from: string; at: string };
  census?: {
    files: number;
    loc: { total: number; source: number | null; docs: number | null } | null;
    topLanguages: [string, number][];
    deadCode: unknown;
    stamps: string[];
  };
  notCovered?: string[];
  unparsed?: string[];
  dimensions: Record<string, DimensionResult>;
  findings: Finding[];
  /** Null on imported records (`legacy-chain.mjs`). */
  cost?: { agents: number; auditors: AgentUsage; skeptics: AgentUsage; auditorAgent?: string; orchestrator?: AgentUsage } | null;
  /** The repo's state as of this run (`skills/audit/state.mjs`): every dimension's latest measurement plus one overall. Absent on older records. */
  state?: RepoState;
};

/** One value from each list in `BOARD_SETTING_VALUES` (`shared/settings.ts`), so adding a value there is the one edit. */
export type BoardSettings = { -readonly [K in keyof typeof BOARD_SETTING_VALUES]: (typeof BOARD_SETTING_VALUES)[K][number] };

export type RegistryEntry = { id: string; path: string; scope: string; name: string; registeredAt: string; updatedAt: string };
/** Whether a repo's folder is at its registered path. `unreadable`: it could not be looked at, for the reason in `cause`, so it may well be there. */
export type FolderState = { state: 'found' } | { state: 'not-found' } | { state: 'unreadable'; cause: string };
export type RegistryView = { readable: boolean; cause?: string; entries: (RegistryEntry & { folder: FolderState })[] };
/** `bands` is `skills/audit/grade.mjs`'s `BANDS`, best first, each `[letter, min]` as `{ letter, min }`; the floor band's `min` is 0. */
/** `scriptDimensions` are the `dimensions` a script measures: no agent reads files for them. */
export type Meta = {
  /** The agents dashboard as the browser reaches it, for links to a session; no link without it. */
  agentsUrl?: string;
  projectsRoot: string;
  /** Null when `registry.json` could not be read: how many repos it holds is then not known. */
  registryCount: number | null;
  dimensions: string[];
  scriptDimensions: string[];
  bands: { letter: string; min: number }[];
};

/** How a run was scoped: `tier`, plus the per-dimension delta/full choice rolled up into one label (`shared/derive.ts`). */
export type Mode = { tier: string | null; label: 'incremental' | 'full' | null; fullDims: { dim: string; reason?: string }[] };

/** One valid run record read from `audits/`: its basename, the run day (the filename's leading date, never `run.date`) and the parsed run. */
/** `regraded` is set when the board recomputed the scores (the record had none); `printed` is the letter the record itself carried. */
export type RunRecord = { file: string; runDay: string; run: Run; regraded?: { printed: string | null } };

/**
 * `unreadable`: the repo folder, its `audits/` or every record in it is there and could not be read (permissions, too many open files), so nothing is known
 * about its records; the row's `unreadable` list says which and why. A record that was read and is not valid leaves `no-run-record`.
 */
export type RowState = 'ok' | 'no-run-record' | 'folder-not-found' | 'unreadable';

/** The overall result as the API serves it: letter and score, the dimension that capped it, and the printed letter when the board regraded the record. */
export type OverallView = { grade: string | null; score: number | null; heldBy: string | null; regraded: { printed: string | null } | null };

/** The newest record as a row carries it: its run id (the sort and refetch key) and its open findings. The overall a row shows is `repoState`'s. */
export type LatestSummary = {
  runId: string;
  open: Counts;
};

/** One dimension of the repo state as the board draws it: the measurement with its run's day, or why it does not apply. */
export type DimCell =
  | { status: 'measured'; grade: string; score: number; runDay: string; depth: 'audit' | 'check'; changedSince: number | null }
  | { status: 'not-applicable'; reason: string };

/** The newest record: its day, its mode label (`tierMode`), and the dimensions it measured — null when it measured every applicable one. */
export type LastMeasured = { runDay: string; modeLabel: string; dims: string[] | null };

export type StateSummary = {
  overall: { grade: string | null; score: number | null; heldBy: string | null };
  /** Every dimension key; null when nobody has requested the dimension yet. */
  dims: Record<string, DimCell | null>;
  lastMeasured: LastMeasured;
  /** The overall of the state after the record before the newest; null with one record. */
  prior: { grade: string | null; score: number | null } | null;
  /** `overall.score` minus `prior.score`; null with one record or when either side has no score. */
  delta: number | null;
};

/**
 * `buckets` holds the counts behind the Run modal's Deep estimate, from the last record whose coverage a deep run would build on: the importers and the 15%
 * sample that record read, and `backfill`, an estimate of the files a deep run would read for lacking valid coverage. Null when that record has none.
 */
export type StateCard = DimCell & {
  status: 'measured';
  runId: string;
  tier: string | null;
  inScope: number | null;
  readShare: number | null;
  open: Counts;
  /** The weight of the Minors in the score, only when it differs from their count. */
  minorsWeighed?: number;
  buckets: { dependents: number; sample: number; backfill: number } | null;
};

/** One of the newest five records on the State view, with the state's overall after it and its change from the record before. */
export type Measurement = {
  runDay: string;
  runId: string;
  modeLabel: string;
  /** The dimensions that record scored; null when it measured every dimension applicable in the state after it (`measuredAll`). */
  dims: string[] | null;
  /** How many dimensions that record scored (the length of the list `dims` stands for). */
  dimCount: number;
  /** `cost.auditors.inputTotal + cost.skeptics.inputTotal`; null when the record has no cost (imported records). */
  inputTokens: number | null;
  overall: { grade: string | null; score: number | null };
  delta: number | null;
};

/** `GET /api/rows/:id/state`: what the State view draws; `state` is null for every `rowState` but `ok`. */
export type StateView = {
  rowState: RowState;
  state: null | {
    overall: { grade: string | null; score: number | null; heldBy: string | null; mean: number | null };
    basis: { size: number; first: string; last: string };
    newest: LastMeasured;
    open: Counts;
    dims: Record<string, StateCard | (DimCell & { status: 'not-applicable' }) | null>;
    measurements: Measurement[];
    /** Whether the repo's checkout has its tests-sync and docs-sync plans. */
    plans: PlansView;
  };
};

export type RowSummary = {
  id: string;
  name: string;
  path: string;
  scope: string;
  state: RowState;
  latest: LatestSummary | null;
  /** The repo's state (`skills/audit/state.mjs` `stateOf`) as a row draws it; null when the row has no valid record. */
  repoState: StateSummary | null;
  runCount: number;
  mdOnly: number;
  unreadable: { file: string; cause: string }[];
};

export type RowsResponse = { registry: { readable: boolean; cause?: string }; rows: RowSummary[] };

export type RunListItem = {
  runId: string;
  runDay: string;
  tier: string | null;
  overall: OverallView;
  open: Counts;
  /** `dims`: the dimensions the record ran and scored, in skill order. `all`: it measured every dimension applicable in the state after it. */
  measured: { dims: string[]; all: boolean };
  /** True for a record `legacy-chain.mjs` imported (`run.imported` set); the board hides its time of day, which the import made up. */
  imported: boolean;
  /** A deep, not imported audit of the registered scope: the runs whose evidence the coverage reads join. */
  inCoverage: boolean;
};

export type RunDetail = {
  run: Run;
  runDay: string;
  file: string;
  /** `imported`: as on `RunListItem`. */
  prior: { runId: string; runDay: string; imported: boolean } | null;
  open: Counts;
  mode: Mode;
  regraded: { printed: string | null } | null;
  /** The overall of the state after this run; null when this run measured every applicable dimension of that state. */
  stateAfter: { grade: string | null; score: number | null } | null;
  /** As on `RunListItem`: whether the run's reads can be looked up, which `run.evidenceId` alone does not say. */
  inCoverage: boolean;
  /** True when the record's sibling `.md` exists as a regular file — the same lookup `GET …/report` serves, so the board shows the link only then. */
  hasReport: boolean;
};

/** A run's `new` findings by where they come from. `script`: filed by a script (it has a `key`), so never dated; `undated`: no `key` and no `origin`. */
export type NewParts = { introduced: number; older: number; script: number; undated: number };

export type TrendColumn = {
  runId: string;
  runDay: string;
  tier: string | null;
  overall: string | null;
  overallScore: number | null;
  /** True when the board regraded this run's record (it carried no scores). */
  regraded: boolean;
  /** Findings with status `new` / `resolved` in this run's own record. */
  added: number;
  resolved: number;
  /** `added` split into parts; null when no `new` finding of the run has an origin, as in every record from before origins. */
  addedParts: NewParts | null;
  /** `carried`: the state's entry for the dimension came from an earlier run than this column's. `notApplicable`: the state holds it as not applicable. */
  grades: Record<string, { grade: string | null; score: number | null; carried: boolean; notApplicable?: { reason: string } }>;
  open: Counts;
  /** `cost.auditors.inputTotal + cost.skeptics.inputTotal`; null when the record has no cost (imported records). */
  inputTokens: number | null;
  /** As on `RunListItem`. */
  imported: boolean;
};

/** An open finding of the newest run in range, whole, with that run's id. `firstSeen` is the finding's own day, else that run's. */
export type AgingItem = Finding & { runId: string; firstSeen: string };

export type TrendsResponse = {
  /** Valid runs in the row, whatever the range. */
  total: number;
  mdOnly: number;
  unreadable: number;
  columns: TrendColumn[];
  aging: AgingItem[];
  /**
   * The day to count the ages in `aging` to: the run day of the newest run in range when the row has a newer one outside it, since what is open today is then
   * not known from `aging`. Null means up to today, and also that the range holds no run.
   */
  agingAsOf: string | null;
};

/** Where a launched session runs: the claude-agents-dashboard's headless session, or the Claude desktop app. */
export type LaunchSurface = 'dashboard' | 'desktop';

type LaunchCommon = { surface: LaunchSurface; model?: string; effort?: string };

/** `POST /api/rows/:row/launches` body (board-run spec §5). `dims: null` is every applicable dimension, recon picks. */
export type LaunchBody =
  | (LaunchCommon & { kind: 'measure'; dims: string[] | null; depth: 'quick' | 'deep'; serial: boolean; full: boolean })
  | (LaunchCommon & { kind: 'improve'; dim: string; target: number; rounds: number });

/** `GET /api/agents/health`: all false when the dashboard did not answer. */
export type AgentsHealth = { reachable: boolean; spawnAvailable: boolean; desktopAvailable: boolean };

export type BoxState =
  | 'starting'
  | 'waiting'
  | 'auditing'
  | 'improving'
  | 'measured'
  | 'reached'
  | 'provisional'
  | 'stopped'
  | 'needs-human'
  | 'budget'
  | 'stalled'
  | 'opened'
  | 'failed'
  | 'lost'
  | 'refused'
  | 'audited';

/** The mock's tone of a box: green reached or measured, amber provisional, needs-human or opened, red failed, grey stopped. */
export type BoxTone = 'green' | 'amber' | 'red' | 'grey';

/** One box of the run view: the board-run spec's §6 table row as data. */
export type Box = {
  state: BoxState;
  head: string;
  sub: string | null;
  steps: { label: string; at: boolean; done: boolean }[] | null;
  stepAt: string | null;
  trail: (number | null)[];
  elapsedFrom: string | null;
  reason: string | null;
  /** `hover` is the Session button's tooltip: "To stop it, run: <stopCommand>" on a live loop. */
  session: { surface: LaunchSurface; id: string; url: string; stopCommand: string | null; hover: string | null } | null;
  prs: { number: number; url: string }[];
  /** The ended boxes' total-time end; null while the run is live. */
  elapsedTo: string | null;
  tone: BoxTone | null;
  /** Hover on the current step: "fixing a red check" on a CI-fix. */
  stepTip: string | null;
  /** Whether the box carries a dismiss x: ended, lost, refused, a Desktop launch still starting, a typed or pre-driver audit with no word. */
  dismissable: boolean;
  launchId: string;
  loopId: string | null;
};

/** `GET /api/rows/:row/live`. */
export type RunView = {
  /** The busy gate found a live run: every launch record counts, one the boxes skip for a malformed field included. */
  live: boolean;
  repo: Box | null;
  dims: Record<string, Box>;
  allowAutoMerge: boolean | null;
  /** What a launch would be refused for: the server's own sentences, so a greyed control and the 409 it would draw read the same. */
  busy: RunBusy;
};

/** The run view's `busy` block. */
export type RunBusy = {
  /** Why a whole-repo run waits: non-null exactly when `live`. */
  repo: string | null;
  /** Per dimension a live run claims (applicable ones only, in dimension order): why a run on it waits. */
  dims: Record<string, string>;
  /** Why a launch of several dimensions waits, when a live run claims more than one; else null. */
  several: string | null;
};
