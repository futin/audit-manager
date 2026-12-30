import { ERROR_CODES } from '../../shared/errors';
import { cannotStartText, composeCommand, EFFORTS, launchClaim, launchContext, MODELS, validateLaunchBody } from '../../shared/launch';
import type { LaunchBody } from '../../shared/types';

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// The skill's own parser is plain ESM: loaded through the server's import-esm.cjs bridge, the one real `import()` Jest has.
type Parse = (tokens: string[]) => { error?: string };
let parseRequest: Parse;
beforeAll(async () => {
  const importEsm = require(join(__dirname, '..', '..', 'server', 'src', 'skill', 'import-esm.cjs')) as (url: string) => Promise<{ parseRequest: Parse }>;
  ({ parseRequest } = await importEsm(pathToFileURL(join(__dirname, '..', '..', 'skills', 'improve', 'request.mjs')).href));
});

const DIMS = ['architecture', 'tests', 'docs', 'security'];
const ctx = {
  dimensions: DIMS,
  applicable: ['architecture', 'tests', 'docs'],
  scores: { architecture: 100, tests: 60, docs: null, security: 50 } as Record<string, number | null>
};
const measure = (o: Record<string, unknown> = {}) => ({ kind: 'measure', surface: 'dashboard', dims: null, depth: 'quick', serial: false, full: false, ...o });
const improve = (o: Record<string, unknown> = {}) => ({ kind: 'improve', surface: 'dashboard', dim: 'tests', target: 90, rounds: 3, ...o });

describe('error codes', () => {
  it('carries the launch refusals', () => {
    expect(ERROR_CODES).toMatchObject({
      runLive: 'run-live',
      agentsDown: 'agents-down',
      desktopUnavailable: 'desktop-unavailable',
      projectUnknown: 'project-unknown',
      permissionCeiling: 'permission-ceiling'
    });
  });
});

describe('launchContext', () => {
  it('a measured cell gives its score, a not-applicable one leaves applicable, a missing one stays applicable with a null score, and a score on a cell not measured is ignored', () => {
    const cells = { tests: { status: 'measured', score: 72 }, db: { status: 'not-applicable', reason: 'no database' }, docs: null, bugs: { status: 'failed', score: 40 } };
    expect(launchContext(['tests', 'db', 'docs', 'bugs'], cells)).toEqual({
      dimensions: ['tests', 'db', 'docs', 'bugs'],
      applicable: ['tests', 'docs', 'bugs'],
      scores: { tests: 72, db: null, docs: null, bugs: null }
    });
  });
});

describe('launchClaim', () => {
  it.each<[string, LaunchBody, string[] | null]>([
    ['an Improve claims its one dimension', improve() as LaunchBody, ['tests']],
    ['a Measure claims the dimensions it names', measure({ dims: ['tests', 'docs'] }) as LaunchBody, ['tests', 'docs']],
    ['a whole-repo Measure names none', measure() as LaunchBody, null]
  ])('%s', (_n, body, want) => {
    expect(launchClaim(body)).toEqual(want);
  });
});

describe('composeCommand', () => {
  it.each<[string, LaunchBody, string | undefined, string]>([
    ['deep serial with dims', measure({ depth: 'deep', serial: true, dims: ['tests', 'docs'] }) as LaunchBody, 'L1', '/improve measure deep serial tests,docs --launch L1'],
    ['no id is the chip', measure({ depth: 'deep', serial: true, dims: ['tests', 'docs'] }) as LaunchBody, undefined, '/improve measure deep serial tests,docs'],
    ['quick all', measure() as LaunchBody, 'L1', '/improve measure --launch L1'],
    ['deep full', measure({ depth: 'deep', full: true }) as LaunchBody, undefined, '/improve measure deep full'],
    ['improve', improve() as LaunchBody, 'L1', '/improve tests to 90 max 3 read 70 --launch L1'],
    ['improve chip', improve() as LaunchBody, undefined, '/improve tests to 90 max 3 read 70']
  ])('%s', (_n, body, id, want) => {
    expect(composeCommand(body, 70, id)).toBe(want);
  });

  it('an Improve of architecture to 90 in 3 rounds carries read 70, and the launch id after it', () => {
    const body = improve({ dim: 'architecture' }) as LaunchBody;
    expect(composeCommand(body, 70)).toBe('/improve architecture to 90 max 3 read 70');
    expect(composeCommand(body, 70, 'L1')).toBe('/improve architecture to 90 max 3 read 70 --launch L1');
  });

  it('a Measure never carries read', () => {
    expect(composeCommand(measure({ depth: 'deep', dims: ['tests'] }) as LaunchBody, 70)).toBe('/improve measure deep tests');
    expect(composeCommand(measure() as LaunchBody, 70, 'L1')).toBe('/improve measure --launch L1');
  });
});

describe('validateLaunchBody', () => {
  it.each<[string, unknown]>([
    ['dimension --x', measure({ dims: ['--x'] })],
    ['model "; rm"', measure({ model: '; rm' })],
    ['rounds 6', improve({ rounds: 6 })],
    ['rounds 0', improve({ rounds: 0 })],
    ['target 101', improve({ target: 101 })],
    ['full with quick', measure({ full: true })],
    ['improve on desktop', improve({ surface: 'desktop' })],
    ['model on desktop', measure({ surface: 'desktop', model: 'opus' })],
    ['effort on desktop', measure({ surface: 'desktop', effort: 'low' })],
    ['effort turbo', measure({ effort: 'turbo' })],
    ['surface cloud', measure({ surface: 'cloud' })],
    ['kind fix', { ...measure(), kind: 'fix' }],
    ['depth medium', measure({ depth: 'medium' })],
    ['serial yes', measure({ serial: 'yes' })],
    ['improve unscored', improve({ dim: 'docs' })],
    ['improve not-applicable', improve({ dim: 'security' })],
    ['measure not-applicable', measure({ dims: ['security'] })],
    ['empty dims', measure({ dims: [] })],
    ['unknown dim', improve({ dim: 'nope' })],
    ['not an object', 'x']
  ])('rejects %s', (_n, body) => {
    expect(validateLaunchBody(body, ctx)).toEqual({ error: expect.any(String) });
  });

  // Each case asserts the exact message of one rule, so deleting that rule (or letting a later one catch the input) fails it: target 100 passes the bound and
  // the score check, so only the already-at-100 rule rejects it; target 0 is caught by the lower bound, which runs before `target <= score`.
  it.each<[string, Record<string, unknown>, string]>([
    ['improve on a 100 (target 100 would otherwise pass the bound)', improve({ dim: 'architecture', target: 100 }), 'architecture is already at 100'],
    ['target 0 fails the lower bound, not the score check', improve({ target: 0 }), 'target must be a whole number 1–100'],
    ['target at the score', improve({ target: 60 }), 'target must be above the current score 60'],
    ['target below the score', improve({ target: 50 }), 'target must be above the current score 60'],
    ['a fractional target', improve({ target: 90.5 }), 'target must be a whole number 1–100'],
    ['a numeric-string target', improve({ target: '90' }), 'target must be a whole number 1–100'],
    ['fractional rounds', improve({ rounds: 2.5 }), 'rounds must be a whole number 1–5'],
    ['numeric-string rounds', improve({ rounds: '3' }), 'rounds must be a whole number 1–5']
  ])('rejects %s with the exact message', (_n, body, error) => {
    expect(validateLaunchBody(body, ctx)).toEqual({ error });
  });

  // The same for the remaining rules, which the loose table above would let a neighbouring rule absorb: with the dim-name rule gone the applicable rule
  // still rejects `nope`, with the object guard gone the kind rule still rejects 'x', and so on.
  it.each<[string, unknown, string]>([
    ['not an object', 'x', 'the launch body must be an object'],
    ['an array body', [], 'the launch body must be an object'],
    ['kind fix', { ...measure(), kind: 'fix' }, 'kind must be measure or improve'],
    ['surface cloud', measure({ surface: 'cloud' }), 'surface must be dashboard or desktop'],
    ['model on desktop', measure({ surface: 'desktop', model: 'opus' }), 'the desktop app uses its own model and effort'],
    ['unknown dim', improve({ dim: 'nope' }), 'dim must be one dimension name'],
    ['non-boolean full', measure({ depth: 'deep', full: 'yes' }), 'full must be true or false'],
    ['non-boolean serial', measure({ serial: 'yes' }), 'serial must be true or false'],
    ['depth medium', measure({ depth: 'medium' }), 'depth must be quick or deep'],
    ['full with quick', measure({ full: true }), 'full needs deep'],
    ['empty dims', measure({ dims: [] }), 'dims must be null (every dimension) or a non-empty list'],
    ['unknown measure dim', measure({ dims: ['nope'] }), 'dims must be dimension names']
  ])('rejects %s with the exact message', (_n, body, error) => {
    expect(validateLaunchBody(body, ctx)).toEqual({ error });
  });

  const valid: [string, Record<string, unknown>][] = [
    ['measure all', measure()],
    ['measure deep full serial dims', measure({ depth: 'deep', full: true, serial: true, dims: ['tests', 'docs'], model: 'fable', effort: 'xhigh' })],
    ['measure on desktop', measure({ surface: 'desktop' })],
    ['improve', improve()],
    ['improve with model', improve({ model: 'opus', effort: 'max', target: 100, rounds: 5 })]
  ];
  it.each(valid)('accepts %s and its command parses as the skill grammar', (_n, body) => {
    const res = validateLaunchBody(body, ctx);
    expect(res).toEqual({ ok: body });
    const cmd = composeCommand((res as { ok: LaunchBody }).ok, 80, 'L1');
    expect(cmd).toMatch(/^\/improve (measure( deep)?( serial)?( full)?( [a-z-]+(,[a-z-]+)*)?|[a-z-]+ to \d+ max [1-5] read \d+) --launch L1$/);
    const parsed = parseRequest(cmd.replace(/ --launch L1$/, '').split(' ').slice(1));
    expect(parsed.error).toBeUndefined();
  });

  it('accepts an Improve of one round, the lower bound', () => {
    expect(validateLaunchBody(improve({ rounds: 1 }), ctx)).toEqual({ ok: improve({ rounds: 1 }) });
  });

  it('collapses a dimension named twice in a Measure to one', () => {
    expect(validateLaunchBody(measure({ dims: ['tests', 'tests'] }), ctx)).toEqual({ ok: measure({ dims: ['tests'] }) });
    expect(validateLaunchBody(measure({ dims: ['docs', 'tests', 'docs'] }), ctx)).toEqual({ ok: measure({ dims: ['docs', 'tests'] }) });
  });

  it('drops unknown fields', () => {
    expect(validateLaunchBody(measure({ evil: 1 }), ctx)).toEqual({ ok: measure() });
  });

  it.each([
    [{ reachable: true, spawnAvailable: true }, null],
    [{ reachable: false, spawnAvailable: true }, null],
    [
      { reachable: true, spawnAvailable: false },
      'The dashboard on this machine answered, but it cannot start sessions, so nothing can be started from here. Copy the command and type it instead.'
    ],
    [{ reachable: false, spawnAvailable: false }, 'The dashboard on this machine did not answer, so nothing can be started from here. Copy the command and type it instead.']
  ])('cannotStartText(%j)', (health, text) => {
    expect(cannotStartText(health)).toBe(text);
  });

  it('lists the dashboard vocabulary', () => {
    expect([...MODELS]).toEqual(['opus', 'sonnet', 'haiku', 'fable']);
    expect([...EFFORTS]).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });
});
