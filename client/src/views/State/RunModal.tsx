import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { AgentsHealth, Box, LaunchBody, LaunchSurface, Meta, RunView } from '../../../../shared/types';
import { missingPlan, type PlanDim, PLANS } from '../../../../shared/plans';
import { composeCommand, EFFORTS, launchClaim, launchContext, MAX_ROUNDS, MODELS, validateLaunchBody } from '../../../../shared/launch';
import { useCopy } from '../../components/copy';
import { useDialogFocus } from '../../hooks/useDialogFocus';
import { GradeChip } from '../../components/GradeChip';
import { ERROR_CODES } from '../../../../shared/errors';
import { ApiDownError, ApiError, getAgentsHealth, getLive, isAbort, postLaunch } from '../../lib/api';
import { formatDay } from '../../lib/dates';
import { ageOf, ageText } from './age';
import { launchTaken } from './liveRun';
import { estimate } from './runEstimate';
import type { StateData } from './StateView';

export type RunModalProps = {
  rowId: string;
  repoName: string;
  state: StateData;
  /** Every dimension, in skill order. */
  dims: string[];
  /** The ones a script measures: they add no files to read. */
  scriptDims: string[];
  bands: Meta['bands'];
  /** The card it opened from, or null for the summary. */
  from: { dim: string | null };
  /** Called when the board accepted the launch, before the modal closes: the page reads the run view again so the card shows "Starting…". */
  onLaunched?: () => void;
  onClose: () => void;
  today: string;
  /** The board's firm read threshold: an Improve's command carries it as `read <pct>`. */
  firmReadPct: number;
};

type Tab = 'measure' | 'improve';

function Tile({ value, suffix, label, title }: { value: string; suffix?: string; label: string; title?: string }) {
  return (
    <div className="rm-st" title={title}>
      <b>
        <span data-v>{value}</span>
        {suffix && <i> {suffix}</i>}
      </b>
      <span>{label}</span>
    </div>
  );
}

const Note = ({ red, children }: { red?: boolean; children: ReactNode }) => (
  <div className={`rm-note${red ? ' r' : ''}`}>
    <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5.2v3.4M8 10.8v.1" />
    </svg>
    <span>{children}</span>
  </div>
);

const COPY_FAILED = 'Copy failed: the command is selected, press Ctrl+C';

const CopyIcon = () => (
  <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
    <path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" />
  </svg>
);

/** What an improve loop leaves out while the dimension's sync plan is missing. */
const LOOP_WITHOUT_PLAN: Record<PlanDim, string> = {
  tests: 'it does not measure coverage or write tests for under-covered files',
  docs: 'it does not check the docs against the code they describe'
};

/** The repo has no sync plan for the picked dimension: what the loop will not do, and the one-time setup command. It never blocks the launch. */
function PlanNote({ dim }: { dim: PlanDim }) {
  const { name, command } = PLANS[dim];
  const { ref, failed, copy } = useCopy<HTMLButtonElement>(command);
  return (
    <Note>
      {`No ${name} plan in this repo. This run fixes audit findings only: ${LOOP_WITHOUT_PLAN[dim]}. Set it up once, then merge the plan: `}
      <button ref={ref} type="button" className="rm-cmd" aria-label={`Copy ${command}`} title={failed ? COPY_FAILED : `Copy ${command}`} onClick={copy}>
        <CopyIcon />
        {command}
      </button>
    </Note>
  );
}

/** One row of the form grid: the label cell and its controls. */
const Field = ({ label, htmlFor, children, tight }: { label: string; htmlFor?: string; children: ReactNode; tight?: boolean }) => (
  <>
    {htmlFor ? (
      <label className="rm-fl" htmlFor={htmlFor}>
        {label}
      </label>
    ) : (
      <span className="rm-fl">{label}</span>
    )}
    <div className={`rm-fc${tight ? ' tight' : ''}`}>{children}</div>
  </>
);

/** The Run modal (`StateRunModal.dc.html`): Measure or Improve a dimension, and post the launch. */
export function RunModal({ rowId, repoName, state, dims, scriptDims, bands, from, onLaunched, onClose, today, firmReadPct }: RunModalProps) {
  const ctx = launchContext(dims, state.dims);
  const { applicable, scores } = ctx;
  const improvable = applicable.filter((d) => (scores[d] ?? 100) < 100);
  const weakest = improvable.reduce<string | null>((w, d) => (w === null || (scores[d] as number) < (scores[w] as number) ? d : w), null);

  const [tab, setTab] = useState<Tab>('measure');
  // Measure: null = every dimension (recon picks), else a list. A card opens it with its own dimension, the summary with All.
  const [sel, setSel] = useState<string[] | null>(from.dim !== null && applicable.includes(from.dim) ? [from.dim] : null);
  const [depth, setDepth] = useState<'quick' | 'deep'>('deep');
  const [serial, setSerial] = useState(false);
  const [full, setFull] = useState(false);
  const [surface, setSurface] = useState<LaunchSurface>('dashboard');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  // Improve: one dimension per loop; the summary starts on the weakest.
  const ownDim = from.dim !== null && improvable.includes(from.dim);
  const [idim, setIdim] = useState<string | null>(ownDim ? from.dim : weakest);
  // True until the user clicks an Improve chip, unless the modal opened on an improvable card's own dimension: only then may a run view moving the
  // fallback (a free dimension instead of a busy one) change the pick.
  const idimFallback = useRef(!ownDim);
  const [targetText, setTargetText] = useState('100');
  const [rounds, setRounds] = useState(3);

  // The run view: undefined while it loads, null when the read failed, else the view. A failed read leaves Run enabled and the route decides.
  const [view, setView] = useState<RunView | null | undefined>(undefined);
  const [health, setHealth] = useState<AgentsHealth | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The improvable dimension the Improve picker falls back to: the weakest one that no live run claims (all busy: null). Without a view, the plain weakest.
  const freeWeakest = (v: RunView | null | undefined): string | null => {
    const taken = v ? v.busy.dims : {};
    return improvable.filter((d) => !(d in taken)).reduce<string | null>((w, d) => (w === null || (scores[d] as number) < (scores[w] as number) ? d : w), null);
  };
  // Takes a run view (a null is a failed read): redraws the pickers and notes from it, and moves the Improve pick only while it is still the fallback.
  const applyViewNow = (v: RunView | null) => {
    setView(v);
    if (idimFallback.current) setIdim(freeWeakest(v));
  };
  const applyView = useRef(applyViewNow);
  applyView.current = applyViewNow;

  useEffect(() => {
    const ctl = new AbortController();
    const quiet = () => undefined;
    getLive(rowId, { signal: ctl.signal }).then(
      (v) => applyView.current(v),
      (e) => (isAbort(e) ? undefined : applyView.current(null))
    );
    getAgentsHealth({ signal: ctl.signal }).then(setHealth, quiet);
    return () => ctl.abort();
  }, [rowId]);

  // Once the modal unmounts, a launch still on its way calls nothing and reads nothing, and a re-read of the run view after a failure is aborted. The POST
  // itself is left to run: the server may have taken it already.
  const reread = useRef<AbortController | null>(null);
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      reread.current?.abort();
    };
  }, []);

  // While a launch is on its way the reader cannot close the modal: its answer, a refusal above all, would have nowhere to show.
  const dismiss = () => {
    if (!busy) onClose();
  };
  const panel = useDialogFocus(dismiss);

  const isMeasure = tab === 'measure';
  const deep = depth === 'deep';
  const desk = isMeasure && surface === 'desktop';
  const fullOn = deep && full;
  const now = idim === null ? null : (scores[idim] as number);
  const noPlan = isMeasure ? null : missingPlan(state.plans, idim);
  const target = /^\d+$/.test(targetText) ? Number(targetText) : NaN;
  const targetBad = now === null || !(target > now && target <= 100);

  const pick = (list: string[] | null, d: string): string[] => {
    const cur = list ?? [];
    const next = cur.includes(d) ? cur.filter((n) => n !== d) : [...cur, d];
    return applicable.filter((n) => next.includes(n));
  };

  const common = desk ? { surface } : { surface, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  const body: LaunchBody = isMeasure
    ? { kind: 'measure', ...common, dims: sel, depth, serial, full: fullOn }
    : { kind: 'improve', ...common, surface: 'dashboard', dim: idim ?? '', target: Number.isFinite(target) ? target : 0, rounds };
  const checked = validateLaunchBody(body, ctx);
  const command = composeCommand(body, firmReadPct);
  const { ref: cmdRef, failed: copyFailed, copy } = useCopy<HTMLButtonElement>(command);

  const busyDims = view ? view.busy.dims : {};
  const busyNames = dims.filter((d) => d in busyDims);
  const several = view ? view.busy.several : null;
  const emptySel = isMeasure && sel !== null && sel.length === 0;
  // Nothing to run yet: an empty Measure pick, or an Improve with no free dimension (every improvable one busy). No command, a "pick" title.
  const noPick = emptySel || (!isMeasure && idim === null);
  // A launch of several dimensions waits while one live run claims several: the red note, only for a Measure of more than one.
  const severalNote = isMeasure && sel !== null && sel.length > 1 ? several : null;
  const agentsDown = health !== null && !health.spawnAvailable;
  const autoMergeOff = view?.allowAutoMerge === false;
  const pickBusy = isMeasure ? sel !== null && sel.some((d) => d in busyDims) : idim !== null && idim in busyDims;
  const allBusy = isMeasure && sel === null && view?.live === true;
  const blocked =
    view === undefined || agentsDown || 'error' in checked || (!isMeasure && idim === null) || emptySel || pickBusy || allBusy || severalNote !== null || busy;

  // "One dimension" is a single pick, measured or not, as the mock takes it; only the card (score, run day, grade) needs a measured entry (#246).
  const one = isMeasure ? (sel !== null && sel.length === 1 ? sel[0] : null) : idim;
  const oneEntry = one === null ? null : state.dims[one];
  const oneCard = oneEntry && oneEntry.status === 'measured' ? oneEntry : null;
  const headGrade = oneCard ? oneCard.grade : one !== null ? null : state.overall.grade;
  const title = noPick ? 'Run · pick a dimension' : one ? `Run · ${one}` : sel === null ? 'Run · every dimension' : `Run · ${sel.length} dimensions`;
  // The mock's line: when it was measured, how long ago, and whether it holds the overall down.
  const ago = oneCard ? ageOf(oneCard.runDay, today) : 0;
  const caps = one !== null && state.overall.heldBy === one && state.overall.score !== null ? ` · caps overall at ${state.overall.score}` : '';
  const sub = oneCard
    ? `${oneCard.score} now · measured ${formatDay(oneCard.runDay, today)}, ${ago === 0 ? 'today' : `${ageText(ago)} ago`}${caps}`
    : one !== null
      ? `never measured · ${repoName}`
      : `overall ${state.overall.score ?? '–'} · ${repoName}`;
  const est = estimate(state, sel, dims, scriptDims, depth, fullOn);
  const band = (n: number) => bands.find((b) => n >= b.min)?.letter ?? '';
  const letters = bands.filter((b) => b.min > 0).slice(0, 4);
  const dash = (n: number | null) => (n === null ? '—' : String(n));

  const run = async () => {
    if ('error' in checked) return;
    const before = view;
    setBusy(true);
    setError(null);
    try {
      await postLaunch(rowId, checked.ok);
      if (gone.current) return;
      onLaunched?.();
      onClose();
    } catch (e) {
      if (gone.current) return;
      // Two answers say the run view may have changed under the modal: a 409 run-live (a run claimed the dimension first) and an ApiDownError (timed
      // out, or unreachable, so the server may have taken the launch). Read the run view once for either: it redraws the pickers and notes. Only an
      // ApiDownError can mean "taken" (`launchTaken`); a 409 keeps its own message.
      const refused = e instanceof ApiError && e.code === ERROR_CODES.runLive;
      if (e instanceof ApiDownError || refused) {
        const ctl = new AbortController();
        reread.current = ctl;
        let fresh: RunView | null = null;
        try {
          fresh = await getLive(rowId, { signal: ctl.signal });
        } catch (again) {
          if (isAbort(again)) return;
        }
        if (ctl.signal.aborted) return;
        if (fresh !== null) {
          const taken = launchTaken(launchClaim(checked.ok), before, fresh);
          // A taken launch keeps its pick: the fallback must not move to the next free dimension and leave Run enabled for an unwanted second launch.
          if (!refused && taken) idimFallback.current = false;
          applyView.current(fresh);
          if (!refused && taken) {
            setBusy(false);
            onLaunched?.();
            return;
          }
        }
      }
      setError(e instanceof Error ? e.message : 'The launch failed.');
      setBusy(false);
    }
  };

  const surfaceControl = (
    <div className="seg" role="group" aria-label="Run on">
      <button type="button" className={desk ? undefined : 'on'} onClick={() => setSurface('dashboard')}>
        Dashboard
      </button>
      {isMeasure ? (
        <button type="button" className={desk ? 'on' : undefined} disabled={health === null || !health.desktopAvailable} onClick={() => setSurface('desktop')}>
          Desktop
        </button>
      ) : (
        <button type="button" disabled title="A loop runs one headless session per round">
          Desktop
        </button>
      )}
    </div>
  );
  const modelId = isMeasure ? 'rm-model' : 'rm-model-i';
  const effortId = isMeasure ? 'rm-effort' : 'rm-effort-i';
  const modelControl = (hint: string) => (
    <Field label="Model" htmlFor={modelId}>
      <select className="rm-sel" id={modelId} value={model} disabled={desk} onChange={(e) => setModel(e.target.value)}>
        <option value="">default</option>
        {MODELS.map((m) => (
          <option key={m}>{m}</option>
        ))}
      </select>
      <label className="xs muted" htmlFor={effortId}>
        effort
      </label>
      <select className="rm-sel" id={effortId} value={effort} disabled={desk} onChange={(e) => setEffort(e.target.value)}>
        <option value="">default</option>
        {EFFORTS.map((m) => (
          <option key={m}>{m}</option>
        ))}
      </select>
      <span className="xs muted">{desk ? 'the desktop app uses its own' : hint}</span>
    </Field>
  );

  return (
    <div className="rm-scrim" onClick={(e) => e.target === e.currentTarget && dismiss()}>
      <div ref={panel} className="rm" role="dialog" aria-modal="true" aria-label="Run" tabIndex={-1}>
        <div className="rm-row">
          <GradeChip grade={headGrade} size="big" className="rm-g" />
          <div className="rm-ht">
            <div className="rm-title">{title}</div>
            <div className="xs muted">{sub}</div>
          </div>
          <span className="rv-sp" />
          <button type="button" className="ib" aria-label="Close" disabled={busy} onClick={dismiss}>
            <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
              <path d="m4 4 8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>

        <div className="seg lg" role="tablist" aria-label="What to run">
          <button type="button" role="tab" aria-selected={isMeasure} className={isMeasure ? 'on' : undefined} onClick={() => setTab('measure')}>
            Measure
          </button>
          <button type="button" role="tab" aria-selected={!isMeasure} className={!isMeasure ? 'on' : undefined} onClick={() => setTab('improve')}>
            Improve
          </button>
        </div>

        {busyNames.length > 0 && (
          <Note>
            {busyNames.join(', ')} {busyNames.length === 1 ? 'is' : 'are'} running on this repo, so {busyNames.length === 1 ? 'it is' : 'they are'} greyed: one run
            per dimension.
          </Note>
        )}
        {severalNote && <Note red>{severalNote}</Note>}
        {agentsDown && (
          <Note red>The dashboard on this machine did not answer, so nothing can be started from here. Copy the command and type it instead.</Note>
        )}
        {autoMergeOff && isMeasure && <Note>Auto-merge is off for this repo: the audit PR stays open for you to merge.</Note>}
        {autoMergeOff && !isMeasure && (
          <Note red>
            A loop needs auto-merge: every round must land on main before the next one measures. Turn it on in the repo settings. (as last seen; the session
            checks again)
          </Note>
        )}
        {noPlan && <PlanNote key={noPlan} dim={noPlan} />}

        {isMeasure ? (
          <>
            <div className="rm-stats">
              <Tile
                value={dash(est.files)}
                suffix={est.total === null ? undefined : `of ${est.total}`}
                label="files to read"
                title="Files this run hands to the auditors, of all files in the selected dimensions' scope: an estimate"
              />
              <Tile
                value={est.tokens === null ? '—' : `~${(est.tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`}
                label="est. tokens"
                title="An estimate: a per-file constant times the files to read"
              />
              <Tile value={dash(est.changed)} label="changed" title="Files that changed since these dimensions were measured" />
            </div>
            <div className="rm-form">
              <Field label="Dimensions" tight>
                <button
                  type="button"
                  className={`lt tk${sel === null ? ' on' : ''}`}
                  aria-pressed={sel === null}
                  disabled={view?.live === true}
                  title={view?.live ? 'Not while a dimension has a run: pick the free ones' : 'Every dimension that applies to this repo: recon picks them'}
                  onClick={() => setSel(null)}
                >
                  All
                </button>
                {dims.map((d) => {
                  const e = state.dims[d];
                  const off = e?.status === 'not-applicable';
                  const on = sel !== null && sel.includes(d);
                  const why = off ? e.reason : (busyDims[d] ?? null);
                  return (
                    <button key={d} type="button" className={`lt tk${on ? ' on' : ''}`} aria-pressed={on} disabled={why !== null && !on} title={why ?? `Audit ${d}`} onClick={() => setSel(pick(sel, d))}>
                      {d}
                    </button>
                  );
                })}
              </Field>
              <Field label="Depth">
                <div className="seg" role="group" aria-label="Depth">
                  <button type="button" className={!deep ? 'on' : undefined} onClick={() => setDepth('quick')}>
                    Quick
                  </button>
                  <button type="button" className={deep ? 'on' : undefined} onClick={() => setDepth('deep')}>
                    Deep
                  </button>
                </div>
                <span className="xs muted">{deep ? 'changed files, what imports them, files not yet read, and a 15% sample' : 'a sample of the scope · does not read the ledger'}</span>
              </Field>
              <Field label="Options" tight>
                <button type="button" className={`lt tk${serial ? ' on' : ''}`} aria-pressed={serial} title="serial: auditors are dispatched one at a time. Slower, lighter on rate limits" onClick={() => setSerial(!serial)}>
                  One agent at a time
                </button>
                <button type="button" className={`lt tk${fullOn ? ' on' : ''}`} aria-pressed={fullOn} disabled={!deep} title="Ignore prior coverage. The read budget still applies." onClick={() => setFull(!full)}>
                  Ignore the ledger
                </button>
                <span className="xs muted">{!deep ? 'the ledger is a deep-run thing' : fullOn ? 'read budget still applies' : ''}</span>
              </Field>
              <Field label="Run on">
                {surfaceControl}
                <span className="xs muted">{desk ? 'opens in the desktop app · you steer it' : 'headless · follow it from the card'}</span>
              </Field>
              {modelControl('')}
              <Field label="Result" tight>
                <span className="rm-rule">worktree at origin/main</span>
                <span className="rm-rule">audits-only PR</span>
                <span className="rm-rule">{autoMergeOff ? 'PR left open' : 'merged when green'}</span>
              </Field>
            </div>
          </>
        ) : improvable.length === 0 ? (
          <p className="rm-empty">Nothing to improve: no scored dimension is below 100</p>
        ) : (
          <>
            <div className="rm-stats">
              <Tile value={dash(now)} suffix={now === null ? undefined : band(now)} label="now" />
              <Tile value={Number.isFinite(target) ? String(target) : '—'} suffix={Number.isFinite(target) ? band(target) : undefined} label="target" />
              <Tile value={String(rounds)} label={rounds === 1 ? 'fix round' : 'fix rounds, at most'} title="Each round audits, then fixes what the audit found" />
              <Tile value={String(rounds + 1)} label="audits, at most" title="One audit per round, plus a last one that measures the final fixes" />
            </div>
            <div className="rm-form">
              <Field label="Dimension" tight>
                {dims.map((d) => {
                  const e = state.dims[d];
                  const s = scores[d];
                  const off = e?.status === 'not-applicable' ? e.reason : (busyDims[d] ?? (s === null ? 'Never scored: measure it first' : s >= 100 ? 'Already at 100' : null));
                  return (
                    <button
                      key={d}
                      type="button"
                      className={`lt tk${d === idim ? ' on' : ''}`}
                      aria-pressed={d === idim}
                      disabled={off !== null}
                      title={off ?? `Improve ${d}`}
                      onClick={() => {
                        idimFallback.current = false;
                        setIdim(d);
                        setTargetText('100');
                      }}
                    >
                      {d}
                      {s !== null && <i> {s}</i>}
                    </button>
                  );
                })}
              </Field>
              <Field label="Target" htmlFor="rm-target">
                <input
                  className="rm-num"
                  id="rm-target"
                  type="number"
                  min={1}
                  max={100}
                  value={targetText}
                  aria-invalid={targetBad}
                  onChange={(e) => setTargetText(e.target.value)}
                />
                {letters.map((b) => {
                  const off = now !== null && b.min <= now;
                  return (
                    <button
                      key={b.letter}
                      type="button"
                      className={`lt${target === b.min ? ' on' : ''}`}
                      disabled={off}
                      title={off ? `${idim} is already at ${now}` : `Stop once ${idim} reaches ${b.min}`}
                      onClick={() => setTargetText(String(b.min))}
                    >
                      {b.letter}
                      <i> {b.min}</i>
                    </button>
                  );
                })}
                {targetBad && now !== null && <span className="xs rm-bad">above {now} and at most 100</span>}
              </Field>
              <Field label="Rounds">
                <div className="rm-step" role="group" aria-label="Fix rounds">
                  <button type="button" aria-label="One round fewer" disabled={rounds <= 1} onClick={() => setRounds(rounds - 1)}>
                    −
                  </button>
                  <b>{rounds}</b>
                  <button type="button" aria-label="One round more" disabled={rounds >= MAX_ROUNDS} onClick={() => setRounds(rounds + 1)}>
                    +
                  </button>
                </div>
                <span className="xs muted">1 fixes once · {MAX_ROUNDS} at most</span>
              </Field>
              <Field label="Run on">
                {surfaceControl}
                <span className="xs muted">a loop is headless: one session per round</span>
              </Field>
              {modelControl('for every round’s session')}
              <Field label="Each round" tight>
                <span className="rm-rule">audit deep</span>
                <span className="rm-rule">fix Minor + Important</span>
                <span className="rm-rule">2 PRs, merged when green</span>
                <span className="rm-rule">stops on a Critical</span>
              </Field>
            </div>
          </>
        )}

        {error && (
          <div className="rm-note r" role="alert">
            <span>{error}</span>
          </div>
        )}

        <div className="rm-foot">
          {!noPick && (
            <button ref={cmdRef} type="button" className="rm-cmd" title={copyFailed ? COPY_FAILED : 'Copy the command, to type it yourself'} onClick={copy}>
              <CopyIcon />
              {command}
            </button>
          )}
          <span className="rv-sp" />
          <button type="button" className="rm-btn" disabled={busy} onClick={dismiss}>
            Cancel
          </button>
          <button type="button" className="rm-btn p" disabled={blocked} title={severalNote ?? undefined} onClick={run}>
            <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M5.5 3.8v8.4L12 8z" />
            </svg>
            {!isMeasure ? 'Start loop' : desk ? 'Open in Desktop' : 'Run audit'}
          </button>
        </div>
      </div>
    </div>
  );
}
