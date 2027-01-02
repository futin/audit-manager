/**
 * The wire contract of the read-only coverage API (audit-observability spec §6): the response types, and the filter types the server and the
 * client share. What each route accepts is `server/src/coverage/filters.ts`. Plain data only, so a result crosses the worker boundary by structured
 * clone and the client imports these types as they are. Read numbers are *observed* unless a field says ledger credit.
 *
 * A file version is `(path, byte_sha256)`. On the wire it is the opaque `fileKey` `<evidenceId>:<fileId>` of the newest selected run that lists it.
 */

export const CONFIDENCES = ['observed', 'both'] as const;
export const VERSION_MODES = ['anchor', 'all'] as const;
export const FILE_SORTS = ['repeats', 'path', 'lines', 'coverage', 'calls'] as const;
export const SIGNAL_CODES = [
  'missing_evidence', 'assigned_no_read', 'overlap', 'repeated_within_agent', 'outside_assignment', 'ledger_discrepancy', 'reassigned_unchanged', 'stuck',
] as const;
/** The signals that say something about the repo now rather than about one audit. */
export const CURRENT_SIGNALS = ['missing_evidence', 'stuck', 'reassigned_unchanged'] as const;
/** The scheduler's seven buckets, the seven totals of `/next`. */
export const PLAN_BUCKETS = ['changed', 'dependents', 'unread', 'stale', 'sample', 'deferred', 'skipped'] as const;
/** Line frequency buckets; `unknown` is a line with no read where evidence is missing, never to be drawn or counted as never-read. */
export const BUCKETS = ['0', '1', '2-3', '4-9', '10+', 'unknown'] as const;

export type Confidence = (typeof CONFIDENCES)[number];
export type VersionMode = (typeof VERSION_MODES)[number];
export type FileSort = (typeof FILE_SORTS)[number];
export type SignalCode = (typeof SIGNAL_CODES)[number];
export type PlanBucket = (typeof PLAN_BUCKETS)[number];
export type Bucket = (typeof BUCKETS)[number];

/** The bucket of a line read `occurrences` times; null is unknown. */
export function bucketOf(occurrences: number | null): Bucket {
  if (occurrences === null) return 'unknown';
  if (occurrences <= 1) return occurrences === 0 ? '0' : '1';
  if (occurrences <= 3) return '2-3';
  return occurrences <= 9 ? '4-9' : '10+';
}

// ---- requests -------------------------------------------------------------------------------------------------------------------------------------

/** The distinct deep audits current coverage adds up, at most: the newest ones, evidence that several reports list counted once. */
export const CURRENT_WINDOW = 10;

// What the server's retention pass keeps (`server/src/coverage/retention.ts`) and the board's notices say it keeps. README.md ("What is removed") states both
// numbers as text: change them there too.
/** The newest runs of one project (a repo and scope) that keep their detail rows: as many as the longest range of the API selects (`filters.ts`). */
export const KEEP_RUNS = 50;
/** How many days a repo is missing from the registry before the detail rows of its runs go, from the first pass that missed it. */
export const UNREGISTERED_GRACE_DAYS = 30;

/**
 * `last` and `loop` are exclusive; neither means the anchor run alone. `last` counts distinct deep audits through the anchor, as `CURRENT_WINDOW` does:
 * reports that list one evidence id are one audit, which stands for the report the evidence was stored for. The anchor is the last of them, and always its
 * own report. A loop counts its rounds.
 */
export type CoverageRange = { last?: number; loop?: string };

export type CoverageFilters = {
  dim?: string;
  /** Requires `dim`; selects that shard's eligible auditor attempts. Excludes `agent`. */
  shard?: number;
  /** Single run only. */
  agent?: string;
  /** Default `observed`. */
  confidence?: Confidence;
  /** Adds every auditor retry. Default false. */
  attempts?: boolean;
  /** Adds skeptics. Default false. */
  verification?: boolean;
  /** Default `anchor`. */
  versions?: VersionMode;
};

export type PageQuery = { offset?: number; limit?: number };
export type PlanBucketFilter = PlanBucket | 'picked';

// ---- shared parts ---------------------------------------------------------------------------------------------------------------------------------

/**
 * `missing`: no evidence of the run was ever stored here, or none joins its report. `removed`: it was stored, and the retention pass deleted it to save
 * space (README "Audit evidence"); it does not come back.
 */
export type CoverageStatus = 'ok' | 'partial' | 'missing' | 'pending' | 'rejected' | 'removed' | 'unsupported-schema' | 'range-too-large';
/**
 * Why a range was not read: its evidence rows passed the server's limit. `rows` is how many were counted before the count stopped, a lower bound of what
 * the range holds; `runs` is how many audits the request selected, runs without evidence included (they cost no row); `fit` is how many of the newest of
 * those are within the limit. Only for a `last` range does `last=<fit>` select exactly those: a loop's newest rounds need not be the newest deep reports, so
 * for a loop `fit` is a count and no range. 0 when what is counted for the anchor alone is over the limit; on `/next` that takes in the later run's plan,
 * so 0 there does not mean that the anchor's own evidence is over it.
 */
export type RangeTooLarge = { rows: number; limit: number; runs: number; fit: number };
/** An evidence package naming an already ingested run that is still waiting, or was rejected. */
export type PackageState = { state: 'pending' } | { state: 'rejected'; code: string };
/**
 * A selected run without evidence. `runId` names a visible report only. A loop selection gives `round`; a round no visible report matches has `runId` null
 * and, in `file`, the report name its loop.json gives, when that is one.
 */
export type MissingRun = {
  runId: string | null;
  round: number | null;
  file: string | null;
  state: 'missing' | 'pending' | 'rejected' | 'removed';
  code: string | null;
  /** Only with state `removed`: when, as an ISO time. */
  removedAt?: string;
};

export type Page<T> = { items: T[]; total: number; offset: number; limit: number };

export type Signal = {
  code: SignalCode;
  /** A stable reason code; the board supplies the words. */
  reason: string;
  /** The run it was seen in; the last of the streak for `stuck`. Null for a loop round no visible report matches. */
  runId: string | null;
  path: string | null;
  fileKey: string | null;
  /** The version's byte SHA-256, null when unknown. */
  version: string | null;
  dim: string | null;
  shard: number | null;
  agentId: string | null;
  /** Repeated occurrences, overlapping lines or assigned shards, or streak length, by code. */
  count: number | null;
  /** `reassigned_unchanged`: the scheduler's cause. */
  cause?: string | null;
  /** `reassigned_unchanged`: the charge. */
  units?: number | null;
  /** `stuck`: the runs of the streak, oldest first. */
  runIds?: string[];
};

/** Tokens come from messages, once per agent. `partial` when any selected agent or run has no usage. */
export type Usage = { input: number; cacheRead: number; cacheCreation: number; output: number; agents: number; agentsWithoutUsage: number; partial: boolean };

/** Reads kept out of the confirmed totals: outside the selected scope, of another version, or of a file whose version is unconfirmed (run-local). */
export type Effort = { files: number; calls: number; occurrences: number; uniqueLines: number };

/** The four parts of `repeated`: within an agent, between agents of a dimension, across dimensions, across runs. */
export type Repeats = { withinAgent: number; betweenAgents: number; acrossDimensions: number; acrossRuns: number };

export type Totals = {
  filesInScope: number;
  filesTouched: number;
  /** L. */
  lines: number;
  /** U. */
  uniqueLines: number;
  /** T. */
  occurrences: number;
  /** R = T − U. */
  repeated: number;
  repeats: Repeats;
  /** Distinct lines seen more than once. */
  linesRepeated: number;
  /** U/L, null when L is 0. A lower bound when `lowerBound`. */
  coverage: number | null;
  /** R/T, null when T is 0 or evidence is incomplete. */
  repeatShare: number | null;
  /** Every numerator above is a lower bound. */
  lowerBound: boolean;
  calls: number;
  failedCalls: number;
  unsupportedCalls: number;
  agents: number;
  runs: number;
  /** `targets`: charged nonempty assignments. `count` is judged only among the `targetsWithTrace`. */
  assignedWithoutRead: { count: number; targetsWithTrace: number; targets: number };
  /** Expected shards, and those with a complete accepted trace. */
  shards: { expected: number; complete: number };
};

/** `not_dispatched`: a shard of a census-only dimension, which nobody audits. */
export type TraceState = 'complete' | 'missing' | 'unavailable' | 'parse_failed' | 'not_dispatched';

export type AgentRow = {
  agentId: string;
  role: string | null;
  attempt: number | null;
  /** For the shard whose card it is on: a pair can have one half accepted and the other not. */
  accepted: boolean | null;
  status: string | null;
  sessionId: string | null;
  /** The whole agent's, so both cards of a pair show the same ones. */
  tokens: { input: number | null; cacheRead: number | null; cacheCreation: number | null; output: number | null };
  /** The other shard of a paired auditor, seen from the card it is on. */
  pairedWith: { dim: string; k: number } | null;
};

export type ShardRow = {
  dim: string;
  k: number;
  status: string | null;
  trace: TraceState;
  assignedFiles: number;
  units: number;
  dispatchBytes: number | null;
  uniqueLines: number;
  repeated: number;
  /** Unique lines read outside the shard's assignment. */
  incidentalLines: number;
  /** Null without a complete trace: unknown, not zero. */
  missedTargets: number | null;
  /** The accepted auditor. */
  agent: AgentRow | null;
  /** The shard's other auditors. A verification agent is in `CoverageSummary.verificationAgents` instead. */
  otherAttempts: AgentRow[];
};

export type DimensionRow = {
  dim: string;
  mode: string | null;
  reason: string | null;
  dispatchState: string | null;
  censusOnly: boolean | null;
  /** Assigned files. */
  files: number;
  /** Charged units. */
  units: number;
  picked: number;
  deferred: number;
  deferredUnits: number;
  /** picked units ÷ (picked + deferred units), null when both are zero. */
  pickedShare: number | null;
  /** Observed, under the selected filters. */
  uniqueLines: number;
  /** Ledger credit, not observed reads. */
  ledger: { creditedFiles: number; ledgerLines: number };
  shards: ShardRow[];
  /** Only without shard rows: it was dispatched and left no complete trace, or the run cannot say, so `uniqueLines` is a lower bound. */
  traceMissing?: true;
};

export type LoopOption = { loopId: string; rounds: number };

export type PreviewSummary = {
  status: string | null;
  reasons: { code: string; dim: string | null }[];
  /** Null when no preview rows were saved: never zeros for an unavailable preview. A file counts once in each dimension that decided on it. */
  totals: Record<PlanBucket, number> | null;
  /** Distinct files picked, so one that two dimensions pick counts once. */
  files: number | null;
  shards: number | null;
};

// ---- responses ------------------------------------------------------------------------------------------------------------------------------------

/**
 * The summary keeps one shape under every status, so its zeros are not all measurements: read `status` first. Under `range-too-large` nothing was read, and
 * `comparison`, `versions`, `totals`, `outsideScope`, `otherVersions`, `uncertain`, `excluded`, `usage`, `allAttemptUsage`, `signals`, `dimensions`,
 * `verificationAgents` and `preview` mean nothing. Under `missing`, `pending`, `rejected` and `removed` the anchor run has no evidence, and the same fields say
 * nothing about it: they are zero or null, or cover only the other selected runs.
 */
export type CoverageSummary = {
  status: CoverageStatus;
  /** The rejection or schema code. */
  code: string | null;
  /** Only with status `removed`: when the anchor's evidence was removed, as an ISO time. */
  removedAt?: string;
  /** As `CoverageFiles.snapshot`: a list with another one was counted from other evidence. */
  snapshot?: string;
  update: PackageState | null;
  anchorRunId: string | null;
  runs: { included: string[]; missing: MissingRun[] };
  comparison: 'available' | 'anchor-unavailable';
  /** `listed`: versions in scope; `changedPaths`: paths with more than one version; `excludedFiles`: paths with an unconfirmed version, left out. */
  versions: { listed: number; paths: number; changedPaths: number; excludedFiles: number };
  /** Null when the anchor comparison is unavailable or no run has evidence. */
  totals: Totals | null;
  outsideScope: Effort;
  otherVersions: Effort;
  uncertain: Effort;
  /** What the default filters left out. */
  excluded: { retryAgents: number; skepticAgents: number; inferredFragments: number };
  usage: Usage;
  allAttemptUsage: Usage;
  signals: Record<SignalCode, number>;
  /** The anchor run's plan against what was observed. */
  dimensions: DimensionRow[];
  /** Every verification agent of the anchor run, whatever the filters: they belong to no dimension and no shard. Empty when it has no evidence. */
  verificationAgents: AgentRow[];
  parentSession: string | null;
  loops: LoopOption[];
  preview: PreviewSummary | null;
  verificationCommand: string | null;
  /** Only with status `range-too-large`, and then there are no numbers. */
  tooLarge?: RangeTooLarge;
};

export type FileRow = {
  fileKey: string;
  path: string;
  version: string | null;
  /** Set when the path has more than one listed version. */
  versionTag: string | null;
  lines: number | null;
  evidence: 'complete' | 'partial' | 'uncertain';
  strip: Bucket[];
  uniqueLines: number;
  coverage: number | null;
  calls: number;
  repeated: number;
  runs: number;
  /** This run's decision per dimension; `shard` is null for a file that was deferred or skipped. */
  plan: { dim: string; shard: number | null; bucket: string | null; reason: string | null }[];
  credit: { dim: string; disposition: string | null; ledgerLines: number | null }[];
  next: { dim: string; bucket: string | null; reason: string | null; shard: number | null }[];
  /** The listed signal's reason, when the list is filtered by one. */
  signalReason?: string;
  /** Under `reassigned_unchanged` only: the scheduler's cause and the charge of the decision that gave the reason. Null where the plan saved none. */
  signalCause?: string | null;
  signalUnits?: number | null;
};

export type CoverageFiles = Page<FileRow> & {
  status: CoverageStatus;
  code: string | null;
  /** Names the evidence behind the answer: a page with another one than the list it would continue is of other evidence. On every readable answer. */
  snapshot?: string;
  sort: FileSort;
  /** Only with status `range-too-large`, and then the page is empty. */
  tooLarge?: RangeTooLarge;
};

export type BandReader = { reader: string; occurrences: number };
/**
 * Inclusive lines read the same number of times by the same readers. `occurrences` null: unknown (no read, evidence missing). `inferred`: only
 * inferred reads cover these lines, so the board shows `~N×`.
 */
export type Band = { lo: number; hi: number; occurrences: number | null; runs: number; readers: BandReader[]; inferred: boolean };

export type FileEvent = {
  runId: string;
  agentId: string;
  toolId: string;
  reader: string;
  role: string | null;
  dim: string | null;
  shard: number | null;
  attempt: number | null;
  toolKind: string | null;
  outcome: string | null;
  confidence: string | null;
  lo: number | null;
  hi: number | null;
  /** Why the file was assigned to this reader, when it was. */
  reason: string | null;
  timestamp: string | null;
};

export type CoverageFile = {
  status: CoverageStatus;
  code: string | null;
  /** As `CoverageFiles.snapshot`. */
  snapshot?: string;
  fileKey: string;
  path: string;
  /** The commit of the audit `fileKey` names; null when it saved none, or when nothing was read. */
  commit: string | null;
  version: string | null;
  lines: number | null;
  evidence: { state: FileRow['evidence']; missingShards: { runId: string; dim: string; shard: number }[]; missingRuns: MissingRun[] };
  /** Every band of the version, never paged: the tints, the rail and the jumps need the whole file. */
  bands: Band[];
  events: Page<FileEvent>;
  /** Only with status `range-too-large`, and then there are no numbers. */
  tooLarge?: RangeTooLarge;
};

/** `/file/source` states other than the bytes. */
export type SourceState = 'not-mounted' | 'commit-missing' | 'mismatch' | 'too-large' | 'binary';
/** What `/file/source` answers instead of bytes: the version's source state, or the run state every coverage route answers. */
export type CoverageSource = { state: SourceState | 'missing' | 'pending' | 'rejected' | 'removed' | 'unsupported-schema'; code?: string };

export type Transition = {
  fileKey: string;
  path: string;
  dim: string;
  current: string | null;
  next: string | null;
  /** Lines the ledger holds for the file in this run, of `lines`, and the disposition that left it with. Ledger credit, not observed reads. */
  ledgerLines: number | null;
  lines: number | null;
  disposition: string | null;
  shard: number | null;
  reason: string | null;
  cause: string | null;
};

export type CoverageNext = {
  status: CoverageStatus;
  code: string | null;
  /** As `CoverageSummary.removedAt`. */
  removedAt?: string;
  /** As `CoverageFiles.snapshot`. */
  snapshot?: string;
  assumptions: {
    previewStatus: string | null;
    reasons: { code: string; dim: string | null }[];
    dimensions: { dim: string; mode: string | null; reason: string | null; censusOnly: boolean | null }[];
  };
  /** Null for an unavailable preview. A file counts once in each dimension that decided on it. */
  totals: Record<PlanBucket, number> | null;
  /** Distinct picked files of the whole plan, whatever the list is filtered to; null for an unavailable preview. */
  files: number | null;
  /** Charged units across the next plan's shards. */
  charge: number | null;
  /** Lines already seen in reassigned files, and files assigned to two shards. */
  overlap: { seenLines: number; multiShardFiles: number } | null;
  /** Distinct picked files with no earlier ledger entry in a dimension that picks them. */
  newFiles: number | null;
  comparison: { runId: string; result: 'match' | 'differ'; differingFiles: number } | null;
  transitions: Page<Transition>;
  verificationCommand: string | null;
  /** Only with status `range-too-large`, and then there are no numbers. */
  tooLarge?: RangeTooLarge;
};

// ---- current coverage ------------------------------------------------------------------------------------------------------------------------------

export type CurrentSignal = (typeof CURRENT_SIGNALS)[number] & SignalCode;
/** With `dim`: that dimension's files, and only its own auditors' reads. */
export type CurrentFilesQuery = PageQuery & { dim?: string; q?: string; signal?: CurrentSignal; sort?: FileSort };

/** Files per signal: what the files list holds once it is picked. A whole audit without evidence is in `runs.missing`, not here. */
export type CurrentSignals = Record<CurrentSignal, number>;

export type CurrentTotals = {
  filesInScope: number;
  filesTouched: number;
  lines: number;
  /** Lines of the current version that any audit of the window returned to an auditor. */
  uniqueLines: number;
  /** uniqueLines ÷ lines, null when lines is 0. */
  coverage: number | null;
  /** Evidence is missing, so the numerators are lower bounds. */
  lowerBound: boolean;
};

/** One dimension's files, and what that dimension's own auditors have read of them. */
export type CurrentDimension = CurrentTotals & {
  dim: string;
  /** Measured by a script: no auditor reads for it, and its numbers are zero. */
  censusOnly: boolean;
  /** The newest audit of the window that decided on this dimension's files. Null when none did, and then the numbers are zero. */
  runId: string | null;
  signals: CurrentSignals;
};

/**
 * What has been read of the repo up to now: the window's deep audits added up. Each dimension's files come from the newest audit that decided on them, and
 * each file counts at the version the newest audit that measured it saw, so an audit of some dimensions does not hide the others.
 */
export type CoverageCurrent = {
  status: CoverageStatus;
  /** The schema code, or the newest rejected audit's code. */
  code: string | null;
  /** Only with status `removed`: when the evidence of the last removed audit of the window went, as an ISO time. */
  removedAt?: string;
  /** As `CoverageSummary.snapshot`. */
  snapshot?: string;
  /** The newest audit with evidence, whose saved plan `preview` is. Null when none has evidence. */
  newestRunId: string | null;
  /** The window, newest first, without the audits `leftOut` counts. */
  runs: { included: string[]; missing: MissingRun[] };
  /** Older audits of the window left out because its evidence rows passed the server's limit. */
  leftOut: number;
  /** Null when no audit has evidence. */
  totals: CurrentTotals | null;
  dimensions: CurrentDimension[];
  signals: CurrentSignals;
  preview: PreviewSummary | null;
  /** Only with status `range-too-large`: not even the newest audit fits, and there are no numbers. */
  tooLarge?: RangeTooLarge;
};
