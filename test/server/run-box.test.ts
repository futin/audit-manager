import { toBox, type LaunchRec, type LoopRec } from '../../shared/run-box';

const URL = 'http://localhost:4173';
const T0 = '2026-12-04T09:00:00.000Z';
const launch = (extra: Partial<LaunchRec> = {}): LaunchRec => ({ launchId: 'L1', kind: 'measure', surface: 'dashboard', status: 'started', depth: 'quick', startedAt: T0, updatedAt: T0, dims: ['tests'], ...extra });
const loop = (extra: Partial<LoopRec> = {}): LoopRec => ({ loopId: 'P1', kind: 'improve', dimension: 'tests', maxRounds: 5, rounds: [], startedAt: T0, ...extra });
const live = { state: 'live' as const, noWord: false };
const box = (l: LaunchRec, p: LoopRec | null, liveness: Parameters<typeof toBox>[0]['liveness'] = live, summary?: number) => toBox({ launch: l, loop: p, liveness, agentsPublicUrl: URL, summary });
const labels = (b: ReturnType<typeof box>) => b.steps?.map((s) => s.label);
const pr = (n: number, extra: object = {}) => ({ number: n, url: `https://gh/pull/${n}`, ...extra });

describe('toBox: the §6 table', () => {
  it('starting on the dashboard, and waiting on the desktop', () => {
    const b = box(launch({ status: 'starting' }), null);
    expect(b).toMatchObject({ state: 'starting', head: 'Starting…', steps: null, session: null, dismissable: false, elapsedFrom: T0 });
    const d = box(launch({ status: 'starting', surface: 'desktop', sessionId: 'S9' }), null);
    expect(d).toMatchObject({ state: 'waiting', head: 'Waiting for you in the app', dismissable: true });
    expect(d.session).toMatchObject({ surface: 'desktop', url: 'claude://resume?session=S9' });
  });

  it('a record still starting whose loop exists draws the loop, not "Starting…" or "Waiting"', () => {
    const b = box(launch({ kind: 'improve', status: 'starting' }), loop({ step: { round: 1, at: 'session' } }));
    expect(b).toMatchObject({ state: 'improving', head: 'Improving · 1 of 5' });
    const d = box(launch({ kind: 'improve', status: 'starting', surface: 'desktop' }), loop({ step: { round: 1, at: 'session' } }));
    expect(d.state).toBe('improving');
  });

  it('a live Measure walks audit > PR > merge', () => {
    const a = box(launch({ sessionId: 'S1' }), null);
    expect(a).toMatchObject({ state: 'auditing', head: 'Auditing · quick', stepAt: 'audit', dismissable: false });
    expect(labels(a)).toEqual(['audit', 'PR', 'merge']);
    expect(a.session).toMatchObject({ id: 'S1', url: `${URL}/?session=S1` });
    const p = box(launch(), loop({ kind: 'measure', dims: ['tests'], step: { at: 'pr-audit', prs: { audit: pr(5) } } }));
    expect(p.stepAt).toBe('PR');
    expect(p.steps).toEqual([{ label: 'audit', at: false, done: true }, { label: 'PR', at: true, done: false }, { label: 'merge', at: false, done: false }]);
    expect(p.prs).toEqual([pr(5)]);
    expect(box(launch(), loop({ kind: 'measure', step: { at: 'pr-audit', merging: true } })).stepAt).toBe('merge');
    expect(box(launch({ depth: 'deep' }), null).head).toBe('Auditing · deep');
  });

  it('Improve round 2 of 5 maps step.at, with the CI-fix hover', () => {
    const rounds = [{ n: 1, score: 84 }];
    const at = (a: string) => box(launch({ kind: 'improve' }), loop({ rounds, step: { round: 2, at: a } }));
    const s = at('session');
    expect(s).toMatchObject({ state: 'improving', head: 'Improving · 2 of 5', stepAt: 'audit + fix', trail: [84, null] });
    expect(labels(s)).toEqual(['audit + fix', 'audits PR', 'fix PR']);
    expect(at('pr-audit').stepAt).toBe('audits PR');
    expect(at('pr-fix').stepAt).toBe('fix PR');
    const ci = at('ci-fix');
    expect(ci).toMatchObject({ stepAt: 'fix PR', stepTip: 'fixing a red check' });
    expect(at('pr-fix').stepTip).toBeNull();
    expect(at('resolve')).toMatchObject({ stepAt: 'fix PR', stepTip: 'resolving a merge conflict' });
  });

  it('a live Improve box shows one PR: the fix PR when the round has both, else the audits PR', () => {
    const at = (prs: object) => box(launch({ kind: 'improve' }), loop({ step: { round: 1, at: 'pr-fix', prs } })).prs;
    expect(at({ audit: pr(5), fix: pr(6) })).toEqual([pr(6)]);
    expect(at({ audit: pr(5) })).toEqual([pr(5)]);
  });

  it('the loop hover carries the stop command, and the round session beats the launch one', () => {
    const b = box(launch({ kind: 'improve', sessionId: 'S0' }), loop({ stopCommand: 'node loop.mjs abandon --loop /x', step: { round: 1, at: 'session', session: 'S2' } }));
    expect(b.session).toMatchObject({ id: 'S2', hover: 'To stop it, run: node loop.mjs abandon --loop /x', stopCommand: 'node loop.mjs abandon --loop /x' });
  });

  it('the final audit', () => {
    const b = box(launch({ kind: 'improve' }), loop({ rounds: [{ n: 1, score: 90 }], step: { final: true, at: 'pr-audit', round: 2 } }));
    expect(b).toMatchObject({ head: 'Improving · final audit', stepAt: 'audits PR', trail: [90] });
    expect(labels(b)).toEqual(['audit', 'audits PR']);
  });

  it('summary boxes', () => {
    const whole = box(launch({ dims: null, depth: 'deep' }), null, live, 8);
    expect(whole).toMatchObject({ head: 'Auditing the whole repo · deep', sub: '8 dimensions · one PR' });
    expect(labels(whole)).toEqual(['audit', 'PR', 'merge']);
    expect(box(launch({ dims: ['a', 'b', 'c'] }), null, live, 3)).toMatchObject({ head: 'Auditing 3 dimensions · quick', sub: '3 dimensions · one PR' });
  });

  it('ended Measure', () => {
    const merged = box(launch(), loop({ kind: 'measure', outcome: 'merged', endedAt: '2026-12-04T09:10:00.000Z', rounds: [{ n: 1, prs: { audit: pr(7, { pulled: true }) } }] }), { state: 'ended' });
    expect(merged).toMatchObject({ state: 'measured', head: 'Measured', tone: 'green', reason: null, prs: [pr(7)], dismissable: true, elapsedTo: '2026-12-04T09:10:00.000Z', steps: null });
    const unpulled = box(launch(), loop({ kind: 'measure', outcome: 'merged', rounds: [{ n: 1, prs: { audit: pr(7, { pulled: false }) } }] }), { state: 'ended' });
    expect(unpulled.reason).toBe('merged · pull to see it');
    const opened = box(launch(), loop({ kind: 'measure', outcome: 'opened', reason: 'auto-merge is off' }), { state: 'ended' });
    expect(opened).toMatchObject({ state: 'opened', head: 'PR open · merge it', tone: 'amber', reason: 'auto-merge is off' });
  });

  it('ended Improve', () => {
    const rounds = [{ n: 1, score: 80, prs: { audit: pr(1), fix: pr(2) } }, { n: 2, score: 71, prs: { audit: pr(3), fix: null } }];
    const end = (outcome: string, extra: Partial<LoopRec> = {}) => box(launch({ kind: 'improve' }), loop({ outcome, rounds, ...extra }), { state: 'ended' });
    expect(end('reached', { rounds: [{ n: 1, score: 92, prs: { audit: pr(1), fix: pr(2) } }] })).toMatchObject({ head: 'Reached 92', tone: 'green', prs: [pr(1), pr(2)], trail: [92] });
    expect(end('provisional', { rounds: [{ n: 1, score: 94, prs: { audit: pr(1), fix: pr(2) } }] })).toMatchObject({ state: 'provisional', head: 'Reached 94 · provisional', tone: 'amber', prs: [pr(1), pr(2)] });
    expect(end('stopped')).toMatchObject({ head: 'Stopped', tone: 'grey', trail: [80, 71], prs: [pr(1), pr(2), pr(3)] });
    expect(end('needs-human', { reason: 'a Critical' })).toMatchObject({ head: 'Needs you', tone: 'amber', reason: 'a Critical' });
    expect(end('budget').head).toBe('Stopped at 71 · budget');
    expect(end('stalled').head).toBe('Stopped at 71 · stalled');
    expect(end('failed', { reason: 'checks failed' })).toMatchObject({ state: 'failed', head: 'Failed', tone: 'red', reason: 'checks failed' });
  });

  it('an ended Improve with no scored round draws the score-less heads', () => {
    const end = (outcome: string) => box(launch({ kind: 'improve' }), loop({ outcome, rounds: [{ n: 1 }] }), { state: 'ended' });
    expect(end('reached').head).toBe('Reached');
    expect(end('provisional')).toMatchObject({ state: 'provisional', head: 'Reached · provisional' });
    expect(end('budget').head).toBe('Stopped · budget');
    expect(end('stalled').head).toBe('Stopped · stalled');
  });

  it('a live Improve with no round cap draws "Improving · N" without "of"', () => {
    const b = box(launch({ kind: 'improve', rounds: undefined }), loop({ maxRounds: undefined, step: { round: 2, at: 'session' } }));
    expect(b.head).toBe('Improving · 2');
  });

  it('an ended run with no outcome draws Stopped; an outcome the table does not know draws Failed', () => {
    expect(box(launch({ kind: 'improve' }), loop(), { state: 'ended' })).toMatchObject({ state: 'stopped', head: 'Stopped', tone: 'grey', dismissable: true });
    const odd = box(launch({ kind: 'improve' }), loop({ outcome: 'exploded', reason: 'who knows' }), { state: 'ended' });
    expect(odd).toMatchObject({ state: 'failed', head: 'Failed', tone: 'red', reason: 'who knows', dismissable: true });
  });

  it('an ended or a lost loop offers no stop hover: there is nothing left to stop', () => {
    const stopCommand = 'node loop.mjs abandon --loop /x';
    const step = { round: 1, at: 'session', session: 'S2' };
    const ended = box(launch({ kind: 'improve' }), loop({ stopCommand, step, outcome: 'stopped' }), { state: 'ended' });
    expect(ended.session).toMatchObject({ id: 'S2', stopCommand, hover: null });
    const lost = box(launch({ kind: 'improve' }), loop({ stopCommand, step }), { state: 'lost', quietMin: 9 });
    expect(lost.state).toBe('lost');
    expect(lost.session).toMatchObject({ id: 'S2', stopCommand, hover: null });
  });

  it('failed, lost and refused', () => {
    expect(box(launch({ status: 'refused', reason: 'unfinished loop x' }), null, { state: 'ended' })).toMatchObject({ state: 'refused', head: 'Refused', reason: 'unfinished loop x', tone: 'red' });
    expect(box(launch({ status: 'failed', reason: 'the dashboard answered 500' }), null, { state: 'ended' })).toMatchObject({ state: 'failed', head: 'Failed', reason: 'the dashboard answered 500' });
    const lost = box(launch({ sessionId: 'S1' }), loop(), { state: 'lost', quietMin: 7 });
    expect(lost).toMatchObject({ state: 'lost', head: 'Lost', reason: 'no word from the run for 7 min', steps: null, dismissable: true });
    expect(lost.session?.id).toBe('S1');
  });

  describe('the PRs of a loop that ended or was lost', () => {
    const r1 = { n: 1, score: 70, prs: { audit: pr(10), fix: pr(11) } };
    const failed = { outcome: 'failed', reason: 'x' };
    const measure = { kind: 'measure', dimension: undefined, dims: ['tests'] };
    const ended = { state: 'ended' as const };
    const lost = { state: 'lost' as const, quietMin: 7 };
    it.each<[string, LoopRec | null, Parameters<typeof toBox>[0]['liveness'], number[]]>([
      ['failed Measure, lastStep audit 5', loop({ ...measure, ...failed, lastStep: { prs: { audit: pr(5), fix: null } } }), ended, [5]],
      ['failed Improve, a round and lastStep', loop({ ...failed, rounds: [r1], lastStep: { prs: { audit: pr(12), fix: pr(13) } } }), ended, [10, 11, 12, 13]],
      ['lastStep repeats the last round', loop({ ...failed, rounds: [r1], lastStep: { prs: { audit: pr(10), fix: pr(11) } } }), ended, [10, 11]],
      ['lastStep with an open repair PR', loop({ ...failed, lastStep: { prs: { audit: pr(10), fix: pr(12) }, repair: { prs: { audit: pr(11), fix: null } } } }), ended, [10, 11, 12]],
      ['lastStep with a merged repair PR', loop({ ...failed, lastStep: { prs: { audit: pr(10), fix: pr(12) }, repair: { prs: { audit: pr(11, { pulled: true }) } } } }), ended, [10, 12]],
      ['a merged repair PR whose pull failed', loop({ ...failed, lastStep: { prs: { audit: pr(10), fix: pr(12) }, repair: { prs: { audit: pr(11, { pulled: false }) } } } }), ended, [10, 12]],
      ['lost Improve, a round and its step', loop({ rounds: [r1], step: { round: 2, at: 'pr-audit', prs: { audit: pr(12) } } }), lost, [10, 11, 12]],
      ['lost Measure, its step', loop({ ...measure, step: { round: 1, at: 'pr-audit', prs: { audit: pr(5) } } }), lost, [5]],
      ['lost, no loop', null, lost, []],
      ['failed before lastStep existed', loop(failed), ended, []]
    ])('%s', (_name, l, liveness, numbers) => {
      const b = box(launch({ kind: l?.kind ?? 'improve' }), l, liveness);
      expect(b.state).toBe(liveness.state === 'lost' ? 'lost' : 'failed');
      expect(b.prs).toEqual(numbers.map((n) => pr(n)));
    });

    it('a PR number only the reason names (a file ended before lastStep existed): the reason is shown, no PR is linked', () => {
      const reason = 'measure pr-audit (PR #41): check red on the audits PR (ci); its files are never edited, so nothing to fix; PR left open';
      expect(box(launch(), loop({ ...measure, ...failed, reason }), ended)).toMatchObject({ state: 'failed', reason, prs: [] });
    });
  });

  it('a typed audit trace', () => {
    const t = launch({ kind: 'audit', origin: 'typed', tier: 'deep', sessionId: 'S4', dims: undefined });
    expect(box(t, null)).toMatchObject({ head: 'Auditing · deep', sub: 'typed in a terminal', steps: null });
    expect(box({ ...t, outcome: 'done' }, null, { state: 'ended' })).toMatchObject({ state: 'audited', head: 'Audited', reason: 'new record on the checkout, not committed' });
    expect(box({ ...t, outcome: 'failed', reason: 'boom' }, null, { state: 'ended' })).toMatchObject({ head: 'Failed', reason: 'boom' });
  });

  it('a typed Measure draws as a Measure, not as a typed audit', () => {
    const b = box(launch({ origin: 'typed', kind: 'measure', depth: 'quick' }), null);
    expect(b).toMatchObject({ head: 'Auditing · quick', sub: null, stepAt: 'audit' });
    expect(labels(b)).toEqual(['audit', 'PR', 'merge']);
    expect(box(launch({ origin: 'typed', kind: 'measure' }), loop({ kind: 'measure', step: { at: 'pr-audit' } })).stepAt).toBe('PR');
  });

  it('no word from an audit keeps it live but dismissable', () => {
    const b = box(launch({ phase: 'audit' }), null, { state: 'live', noWord: true, quietMin: 6 });
    expect(b).toMatchObject({ state: 'auditing', reason: 'no word from the run for 6 min', dismissable: true });
    expect(box(launch({ phase: 'audit' }), null, { state: 'live', noWord: false }).dismissable).toBe(false);
  });

  it('Session target: the loop owns it once it exists, the launch session only before', () => {
    const rounds = [{ n: 1, score: 80, session: 'R1' }, { n: 2, score: 85, session: 'R2' }];
    const ended = box(launch({ kind: 'improve', sessionId: 'S0' }), loop({ outcome: 'budget', rounds }), { state: 'ended' });
    expect(ended.session?.id).toBe('R2');
    const between = box(launch({ kind: 'improve', sessionId: 'S0' }), loop({ rounds, step: { round: 3, at: 'session' } }));
    expect(between.session?.id).toBe('R2');
    expect(box(launch({ kind: 'improve', sessionId: 'S0' }), loop({ rounds, step: { round: 3, at: 'session', session: 'R3' } })).session?.id).toBe('R3');
    expect(box(launch({ sessionId: 'S0' }), null).session?.id).toBe('S0');
    expect(box(launch({ kind: 'improve', sessionId: 'S0' }), loop({ step: { round: 1, at: 'session' } })).session?.id).toBe('S0');
  });

  it('Session target on the desktop: always the launch session, whatever sessions its loop names', () => {
    const p = loop({ rounds: [{ n: 1, score: 80, session: 'R1' }], step: { round: 2, at: 'session', session: 'R2' } });
    const desktop = launch({ kind: 'improve', surface: 'desktop', sessionId: 'S0' });
    expect(box(desktop, p).session).toMatchObject({ surface: 'desktop', id: 'S0', url: 'claude://resume?session=S0' });
    // The app holds no session under a loop's id, so without its own the box links none.
    expect(box({ ...desktop, sessionId: undefined }, p).session).toBeNull();
  });
});
