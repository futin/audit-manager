/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DisplaySettingsProvider } from '../../client/src/hooks/useDisplaySettings';
import { useBoardSettings } from '../../client/src/hooks/useBoardSettings';
import { SETTINGS_SOURCE_HEADER } from '../../shared/settings';
import { STORAGE_KEY } from '../../client/src/lib/displaySettings';
import { SettingsView } from '../../client/src/views/Settings/SettingsView';
import { BANDS } from '../bands';
import type { BoardSettings, FolderState, Meta, RegistryView } from '../../shared/types';

const NOT_CONFIGURED = "Settings can't be saved: no database is configured (AM_PG_URL is unset).";
const UNAVAILABLE = "Settings can't be saved: the database is unavailable. Try again shortly.";
const UNSUPPORTED = "Settings can't be saved: the database schema is not one this board supports.";
const NOTICE = 'Showing defaults — settings have not loaded from the database.';

const meta: Meta = { projectsRoot: '~/Documents/custom-projects', registryCount: 2, dimensions: [], scriptDimensions: ['dependencies'], bands: BANDS };
const entry = (id: string, name: string, scope: string, folder: FolderState = { state: 'found' }) => ({
  id, name, scope, path: `/p/${name}`, registeredAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-02T00:00:00Z', folder
});

const headers = (source: string | null) => ({ get: (name: string) => (name === SETTINGS_SOURCE_HEADER ? source : 'application/json') });
/** `source` is the settings source header, which only a successful `/api/settings` reply carries. */
const json = (body: unknown, status = 200, source: string | null = null) =>
  Promise.resolve({ ok: status < 400, status, headers: headers(source), json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });
const noContent = () => Promise.resolve({ ok: true, status: 204, headers: { get: () => null }, json: () => Promise.reject(new Error('empty')), text: () => Promise.resolve('') });

type Over = { settings?: BoardSettings; source?: string | null; settingsGet?: () => Promise<unknown>; registry?: RegistryView; registryGet?: () => Promise<unknown>; put?: () => Promise<unknown>; del?: () => Promise<unknown> };
/** A PUT is stored and answered merged, as the server does, unless `put` answers it. */
function mockApi(over: Over = {}) {
  let settings = over.settings ?? { staleDays: 14, firmReadPct: 80, overviewSort: 'worst', trendsRange: 'last5' };
  const registry = over.registry ?? { readable: true, entries: [entry('a1', 'ixray', ''), entry('b2', 'brick', 'apps/web')] };
  const fetchMock = jest.fn((url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET';
    if (url === '/api/settings' && method === 'GET') return over.settingsGet ? over.settingsGet() : json(settings, 200, over.source === undefined ? 'database' : over.source);
    if (url === '/api/settings' && method === 'PUT') {
      if (over.put) return over.put();
      settings = { ...settings, ...JSON.parse(init!.body!) };
      return json(settings, 200, 'database');
    }
    if (url === '/api/registry') return over.registryGet ? over.registryGet() : json(registry);
    if (url.startsWith('/api/registry/') && method === 'DELETE') return over.del ? over.del() : noContent();
    return json({ message: 'nope' }, 404);
  });
  (global as unknown as { fetch: unknown }).fetch = fetchMock;
  return fetchMock;
}

function Harness({ onChanged }: { onChanged: () => void }) {
  const board = useBoardSettings();
  useEffect(() => {
    void board.load();
  }, [board.load]);
  return (
    <DisplaySettingsProvider>
      <SettingsView board={board} meta={meta} onRegistryChanged={onChanged} />
    </DisplaySettingsProvider>
  );
}
const renderSettings = (onChanged: () => void = jest.fn()) => render(<Harness onChanged={onChanged} />);
/** The labels of the options a segmented control shows as selected. */
const pressedIn = (name: string) =>
  within(screen.getByRole('group', { name })).getAllByRole('button').filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.textContent);
const calls = (fetchMock: jest.Mock, method: string) => fetchMock.mock.calls.filter(([, init]) => (init?.method ?? 'GET') === method);

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
});

describe('Settings › Display', () => {
  it('applies a theme at once and keeps it in localStorage', async () => {
    mockApi();
    renderSettings();
    fireEvent.click(await screen.findByRole('button', { name: 'Graphite' }));
    expect(document.documentElement.dataset.theme).toBe('graphite');
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}').theme).toBe('graphite');
    expect(screen.getByRole('button', { name: 'Graphite' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('offers density, text size and content width, each showing the option in use as selected', async () => {
    mockApi();
    renderSettings();
    const compact = await screen.findByRole('button', { name: 'Compact' });
    const selected = () => ['Density', 'Text size', 'Content width'].map(pressedIn);
    expect(selected()).toEqual([['Comfortable'], ['100%'], ['Fixed']]);
    fireEvent.click(compact);
    fireEvent.click(screen.getByRole('button', { name: '110%' }));
    fireEvent.click(screen.getByRole('button', { name: 'Full' }));
    expect(selected()).toEqual([['Compact'], ['110%'], ['Full']]);
    const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}');
    expect(saved).toMatchObject({ density: 'compact', fontScale: 110, contentWidth: 'full' });
    expect(['90%', '100%', '110%', '120%'].every((n) => screen.getByRole('button', { name: n }))).toBe(true);
  });
});

describe('Settings › Board', () => {
  it('lists the stale options, defaults to 14 days and PUTs the one changed field', async () => {
    const fetchMock = mockApi();
    renderSettings();
    const select = await screen.findByRole('combobox', { name: 'Stale after' });
    await waitFor(() => expect(select).toHaveValue('14'));
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['7 days', '14 days', '30 days', '60 days']);
    fireEvent.change(select, { target: { value: '30' } });
    await waitFor(() => expect(calls(fetchMock, 'PUT')).toHaveLength(1));
    expect(calls(fetchMock, 'PUT')[0][0]).toBe('/api/settings');
    expect(calls(fetchMock, 'PUT')[0][1].body).toBe('{"staleDays":30}');
  });

  it('lists the firm-score options, defaults to 80% read and PUTs only the changed field', async () => {
    const fetchMock = mockApi();
    renderSettings();
    const select = await screen.findByRole('combobox', { name: 'Score is firm at' });
    await waitFor(() => expect(select).toHaveValue('80'));
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['60% read', '70% read', '80% read', '90% read', '100% read']);
    fireEvent.change(select, { target: { value: '70' } });
    await waitFor(() => expect(calls(fetchMock, 'PUT')).toHaveLength(1));
    expect(calls(fetchMock, 'PUT')[0][1].body).toBe('{"firmReadPct":70}');
  });

  it('explains the provisional score, keeping the provisional pill', async () => {
    mockApi();
    renderSettings();
    await screen.findByRole('combobox', { name: 'Score is firm at' });
    const hint = screen.getByText(
      (_, el) => el?.classList.contains('xs') === true && el.textContent === 'a dimension with fewer files read shows its score provisional, and an Improve loop cannot end reached'
    );
    expect(within(hint).getByText('provisional')).toHaveClass('pill', 'a');
  });

  it('says the stale tag is per dimension, keeping the stale pill', async () => {
    mockApi();
    renderSettings();
    await screen.findByRole('combobox', { name: 'Stale after' });
    const hint = screen.getByText((_, el) => el?.classList.contains('xs') === true && el.textContent === 'a dimension measured longer ago gets the stale tag');
    expect(within(hint).getByText('stale')).toHaveClass('pill', 'a');
    expect(screen.queryByText(/older latest run/)).not.toBeInTheDocument();
  });

  it('sends overview sort and trends range as single-field patches, and shows the saved option as selected', async () => {
    const fetchMock = mockApi();
    renderSettings();
    const sorts = within(await screen.findByRole('group', { name: 'Overview sort' })).getAllByRole('button');
    expect(sorts.map((b) => b.textContent)).toEqual(['Worst first', 'Newest measurement', 'Name']);
    expect(pressedIn('Overview sort')).toEqual(['Worst first']);
    fireEvent.click(screen.getByRole('button', { name: 'Name' }));
    await waitFor(() => expect(calls(fetchMock, 'PUT')).toHaveLength(1));
    expect(calls(fetchMock, 'PUT')[0][1].body).toBe('{"overviewSort":"name"}');
    await waitFor(() => expect(pressedIn('Overview sort')).toEqual(['Name']));
    const range = screen.getByRole('combobox', { name: 'Trends range' });
    expect(within(range).getAllByRole('option').map((o) => o.textContent)).toEqual(['Last 5 runs', 'Last 10 runs', 'Last 30 days', 'All runs']);
    expect(range).toHaveValue('last5');
    fireEvent.change(range, { target: { value: 'all' } });
    await waitFor(() => expect(calls(fetchMock, 'PUT')).toHaveLength(2));
    expect(calls(fetchMock, 'PUT')[1][1].body).toBe('{"trendsRange":"all"}');
    await waitFor(() => expect(range).toHaveValue('all'));
    expect(pressedIn('Overview sort')).toEqual(['Name']);
  });

  it.each([
    ['not-configured', NOT_CONFIGURED],
    ['unavailable', UNAVAILABLE],
    ['unsupported-schema', UNSUPPORTED]
  ])('returns the select to the saved value and shows the API message on a 503 %s', async (code, message) => {
    mockApi({ settings: { staleDays: 30, firmReadPct: 80, overviewSort: 'worst', trendsRange: 'last5' }, put: () => json({ message, code }, 503) });
    renderSettings();
    const select = await screen.findByRole('combobox', { name: 'Stale after' });
    await waitFor(() => expect(select).toHaveValue('30'));
    fireEvent.change(select, { target: { value: '60' } });
    const pane = screen.getByRole('region', { name: 'Board' });
    expect(await within(pane).findByRole('alert')).toHaveTextContent(message);
    expect(within(pane).getByRole('alert')).toHaveClass('st-error');
    expect(screen.getByRole('combobox', { name: 'Stale after' })).toHaveValue('30');
  });

  it('sends a second change only after the first PUT answers, so the select ends on the last pick', async () => {
    let release: (v: unknown) => void = () => undefined;
    const held = new Promise((r) => (release = r));
    const answers = [() => held.then(() => json({ staleDays: 30, firmReadPct: 80, overviewSort: 'worst', trendsRange: 'last5' })), () => json({ staleDays: 60, firmReadPct: 80, overviewSort: 'worst', trendsRange: 'last5' })];
    const fetchMock = mockApi({ put: () => answers.shift()!() });
    renderSettings();
    const select = await screen.findByRole('combobox', { name: 'Stale after' });
    await waitFor(() => expect(select).toHaveValue('14'));
    fireEvent.change(select, { target: { value: '30' } });
    await waitFor(() => expect(calls(fetchMock, 'PUT')).toHaveLength(1));
    fireEvent.change(select, { target: { value: '60' } });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(calls(fetchMock, 'PUT')).toHaveLength(1);
    await act(async () => {
      release(undefined);
    });
    await waitFor(() => expect(calls(fetchMock, 'PUT')).toHaveLength(2));
    expect(calls(fetchMock, 'PUT').map(([, init]) => init.body)).toEqual(['{"staleDays":30}', '{"staleDays":60}']);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Stale after' })).toHaveValue('60'));
  });

  it('still sends the next change after a failed save, and its success clears the message', async () => {
    let release: (v: unknown) => void = () => undefined;
    const held = new Promise((r) => (release = r));
    const answers = [() => held.then(() => json({ message: UNAVAILABLE, code: 'unavailable' }, 503)), () => json({ staleDays: 60, firmReadPct: 80, overviewSort: 'worst', trendsRange: 'last5' })];
    const fetchMock = mockApi({ put: () => answers.shift()!() });
    renderSettings();
    const select = await screen.findByRole('combobox', { name: 'Stale after' });
    await waitFor(() => expect(select).toHaveValue('14'));
    fireEvent.change(select, { target: { value: '30' } });
    await waitFor(() => expect(calls(fetchMock, 'PUT')).toHaveLength(1));
    fireEvent.change(select, { target: { value: '60' } });
    await act(async () => {
      release(undefined);
    });
    await waitFor(() => expect(calls(fetchMock, 'PUT')).toHaveLength(2));
    expect(calls(fetchMock, 'PUT')[1][1].body).toBe('{"staleDays":60}');
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Stale after' })).toHaveValue('60'));
    expect(screen.queryByText(UNAVAILABLE)).not.toBeInTheDocument();
  });

  it('shows the projects folder as read-only text, not an input', async () => {
    mockApi();
    renderSettings();
    expect(await screen.findByText('~/Documents/custom-projects')).toBeInTheDocument();
    expect(screen.getByText(/mounted read-only · change in/)).toHaveTextContent('mounted read-only · change in .env, then restart');
    expect(screen.queryByDisplayValue('~/Documents/custom-projects')).toBeNull();
  });
});

describe('Settings › where the board settings come from', () => {
  const board = () => screen.getByRole('region', { name: 'Board' });
  const loaded = async () => expect(await screen.findByRole('combobox', { name: 'Stale after' })).toHaveValue('14');
  const changeStale = () => fireEvent.change(screen.getByRole('combobox', { name: 'Stale after' }), { target: { value: '30' } });

  it('labels the Board pane database, and names settings.json nowhere', async () => {
    mockApi();
    const { container } = renderSettings();
    await loaded();
    expect(within(board()).getByText('database')).toHaveClass('xs', 'muted', 'mono');
    expect(container).not.toHaveTextContent('settings.json');
  });

  it('says where each group saves, the repos path in mono', async () => {
    mockApi();
    renderSettings();
    await loaded();
    const subtitle = screen.getByText(/^Display saves in this browser/);
    expect(subtitle.textContent).toBe('Display saves in this browser · Board saves in the database · repos save in ~/.audit-manager/ · nothing is written into a repo');
    expect(within(subtitle).getByText('~/.audit-manager/')).toHaveClass('mono');
  });

  it('says it is showing defaults, in a muted status line that ends the pane', async () => {
    mockApi({ source: 'defaults' });
    renderSettings();
    await loaded();
    const notice = within(board()).getByRole('status');
    expect(notice.textContent).toBe(NOTICE);
    expect(notice).toHaveClass('xs', 'muted');
    expect(board().lastElementChild).toBe(notice);
  });

  it('keeps the notice directly above the error line after a failed save', async () => {
    mockApi({ source: 'defaults', put: () => json({ message: UNAVAILABLE, code: 'unavailable' }, 503) });
    renderSettings();
    await loaded();
    changeStale();
    const error = await within(board()).findByRole('alert');
    expect(error.previousElementSibling).toBe(within(board()).getByRole('status'));
    expect(board().lastElementChild).toBe(error);
  });

  it('drops the notice after a successful save', async () => {
    mockApi({ source: 'defaults' });
    renderSettings();
    await loaded();
    expect(within(board()).getByRole('status')).toBeInTheDocument();
    changeStale();
    await waitFor(() => expect(within(board()).queryByRole('status')).not.toBeInTheDocument());
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it.each([null, 'postgres'])('reads a settings reply whose source header is %p as stored settings', async (source) => {
    mockApi({ source });
    renderSettings();
    await loaded();
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('shows no notice for stored settings', async () => {
    mockApi({ source: 'database' });
    renderSettings();
    await loaded();
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('shows no notice while the settings are still loading', async () => {
    mockApi({ settingsGet: () => new Promise(() => undefined) });
    renderSettings();
    expect(await within(board()).findByText('Loading…')).toBeInTheDocument();
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });
});

describe('Settings › Registered repos', () => {
  it('asks inline first, Cancel sends nothing, confirm DELETEs and tells the app', async () => {
    const fetchMock = mockApi();
    const onChanged = jest.fn();
    renderSettings(onChanged);
    const row = (await screen.findByText('ixray')).closest('tr') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: 'Remove' }));
    expect(within(row).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    fireEvent.click(within(row).getByRole('button', { name: 'Cancel' }));
    expect(within(row).queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(calls(fetchMock, 'DELETE')).toHaveLength(0);

    fireEvent.click(within(row).getByRole('button', { name: 'Remove' }));
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: 'Remove' }));
    });
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(calls(fetchMock, 'DELETE')).toHaveLength(1);
    expect(calls(fetchMock, 'DELETE')[0][0]).toBe('/api/registry/a1');
    expect(fetchMock.mock.calls.filter(([u]) => u === '/api/registry').length).toBeGreaterThanOrEqual(2);
  });

  it('shows a failed DELETE message on that row and keeps the repo', async () => {
    mockApi({ del: () => json({ message: 'Could not save registry.json — EACCES' }, 500) });
    const onChanged = jest.fn();
    renderSettings(onChanged);
    const row = (await screen.findByText('ixray')).closest('tr') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: 'Remove' }));
    fireEvent.click(within(row).getByRole('button', { name: 'Remove' }));
    expect(await within(row).findByText('Could not save registry.json — EACCES')).toBeInTheDocument();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("marks a missing folder and shows an entry's name as the registry gives it", async () => {
    mockApi({ registry: { readable: true, entries: [entry('a1', 'ixray', '', { state: 'not-found' }), entry('b2', 'brick › apps/web', 'apps/web')] } });
    renderSettings();
    expect(await screen.findByText('brick › apps/web')).toBeInTheDocument();
    const row = screen.getByText('ixray').closest('tr') as HTMLElement;
    expect(within(row).getByText('folder not found')).toBeInTheDocument();
    expect(within(screen.getByText('brick › apps/web').closest('tr') as HTMLElement).queryByText('folder not found')).toBeNull();
  });

  it('says a folder that is there and could not be read is not readable, with the cause, and never that it was not found', async () => {
    const cause = 'could not read the folder — EACCES';
    mockApi({ registry: { readable: true, entries: [entry('a1', 'ixray', '', { state: 'unreadable', cause }), entry('b2', 'brick', 'apps/web')] } });
    renderSettings();
    const pill = await screen.findByText('folder not readable');
    expect(pill.closest('tr')).toHaveTextContent('ixray');
    expect(pill).toHaveClass('pill', 'a');
    expect(pill).toHaveAttribute('title', cause);
    expect(screen.queryByText('folder not found')).toBeNull();
  });

  it('disables Remove when the registry is unreadable', async () => {
    mockApi({ registry: { readable: false, cause: 'Unexpected token', entries: [entry('a1', 'ixray', '')] } });
    renderSettings();
    const row = (await screen.findByText('ixray')).closest('tr') as HTMLElement;
    expect(within(row).getByRole('button', { name: 'Remove' })).toBeDisabled();
  });

  it('shows the load error when the registry read answers a JSON 500', async () => {
    mockApi({ registryGet: () => json({ message: 'Registry exploded.' }, 500) });
    renderSettings();
    const pane = screen.getByRole('region', { name: 'Registered repos' });
    expect(await within(pane).findByRole('alert')).toHaveTextContent('Registry exploded.');
    expect(within(pane).queryByText('ixray')).not.toBeInTheDocument();
  });

  const repos = () => within(screen.getByRole('region', { name: 'Registered repos' }));
  /** Clicks Remove, then the confirming Remove, on the row of `name`. */
  async function removeRepo(name: string) {
    const row = (await screen.findByText(name)).closest('tr') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: 'Remove' }));
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: 'Remove' }));
    });
  }
  const BOTH: RegistryView = { readable: true, entries: [entry('a1', 'ixray', ''), entry('b2', 'brick', 'apps/web')] };
  /** One registry answer per read, the last one repeated. */
  function answering(...answers: (() => Promise<unknown>)[]) {
    let n = 0;
    return () => answers[Math.min(n++, answers.length - 1)]();
  }
  const unreachable = () => Promise.reject(new TypeError('Failed to fetch'));

  it('a failed first read shows Retry in place of the table, and Retry draws the table', async () => {
    mockApi({ registryGet: answering(unreachable, () => json(BOTH)) });
    renderSettings();
    expect(await repos().findByRole('alert')).toHaveTextContent('The board API is not reachable.');
    expect(repos().queryByRole('table')).not.toBeInTheDocument();
    fireEvent.click(repos().getByRole('button', { name: 'Retry' }));
    expect(await repos().findByText('ixray')).toBeInTheDocument();
    expect(repos().queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a failed first read is asked again when the tab becomes visible', async () => {
    mockApi({ registryGet: answering(unreachable, () => json(BOTH)) });
    renderSettings();
    await repos().findByRole('alert');
    fireEvent(document, new Event('visibilitychange'));
    expect(await repos().findByText('ixray')).toBeInTheDocument();
  });

  const ONE: RegistryView = { readable: true, entries: [entry('a1', 'ixray', '')] };

  it('lists a repo registered meanwhile when the tab comes back', async () => {
    mockApi({ registryGet: answering(() => json(ONE), () => json(BOTH)) });
    renderSettings();
    await repos().findByText('ixray');
    expect(repos().queryByText('brick')).not.toBeInTheDocument();
    fireEvent(document, new Event('visibilitychange'));
    expect(await repos().findByText('brick')).toBeInTheDocument();
  });

  it('coming back leaves a Remove that waits for its confirmation', async () => {
    const fetchMock = mockApi({ registryGet: answering(() => json(ONE), () => json(BOTH)) });
    renderSettings();
    const row = (await repos().findByText('ixray')).closest('tr') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: 'Remove' }));
    fireEvent(document, new Event('visibilitychange'));
    await repos().findByText('brick');
    const same = repos().getByText('ixray').closest('tr') as HTMLElement;
    expect(within(same).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(calls(fetchMock, 'DELETE')).toHaveLength(0);
  });

  it('a Remove whose re-read fails takes that row away, leaves the others and shows no message', async () => {
    const onChanged = jest.fn();
    const fetchMock = mockApi({ registryGet: answering(() => json(BOTH), unreachable) });
    renderSettings(onChanged);
    await removeRepo('ixray');
    await waitFor(() => expect(repos().queryByText('ixray')).not.toBeInTheDocument());
    expect(fetchMock.mock.calls.filter(([u]) => u === '/api/registry')).toHaveLength(2);
    expect(repos().getByText('brick')).toBeInTheDocument();
    expect(repos().queryByRole('alert')).not.toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('a removed repo is listed again once a later answer holds it', async () => {
    mockApi({ registryGet: answering(() => json(BOTH), unreachable, () => json({ ...BOTH, entries: [...BOTH.entries] })) });
    renderSettings();
    await removeRepo('ixray');
    await waitFor(() => expect(repos().queryByText('ixray')).not.toBeInTheDocument());
    fireEvent(document, new Event('visibilitychange'));
    expect(await repos().findByText('ixray')).toBeInTheDocument();
  });

  it('two removals in a row whose re-reads fail take both rows away', async () => {
    mockApi({ registryGet: answering(() => json(BOTH), unreachable) });
    renderSettings();
    await removeRepo('ixray');
    await removeRepo('brick');
    await waitFor(() => expect(repos().queryByText('brick')).not.toBeInTheDocument());
    expect(repos().queryByText('ixray')).not.toBeInTheDocument();
  });
});
