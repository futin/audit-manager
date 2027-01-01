/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SideRail } from '../../client/src/components/SideRail';
import { BANDS } from '../bands';
import type { Meta, RowSummary } from '../../shared/types';

const meta: Meta = { projectsRoot: '/p', registryCount: 1, dimensions: ['architecture'], scriptDimensions: ['dependencies'], bands: BANDS };
const alpha: RowSummary = {
  id: 'a', name: 'alpha', path: '/p/alpha', scope: '', state: 'ok', latest: { runId: 'r1', open: { C: 1, I: 0, M: 0 } },
  repoState: null, runCount: 1, mdOnly: 0, unreadable: []
};

/** jsdom has no `matchMedia`, so every other suite reads the desktop rail; this one answers it, and asks only about the phone query. */
function setWidth(phone: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    value: (query: string) => ({ matches: phone && query === '(max-width: 700px)', addEventListener: jest.fn(), removeEventListener: jest.fn() }),
    configurable: true,
    writable: true
  });
}

function scrollPageTo(y: number) {
  act(() => {
    Object.defineProperty(window, 'scrollY', { value: y, configurable: true, writable: true });
    window.dispatchEvent(new Event('scroll'));
  });
}

const onOpen = jest.fn();
const draw = () => render(<SideRail rows={[alpha]} meta={meta} route={{ view: 'overview' }} releases={{ label: 'v0.2.0', dot: false, onOpen }} />);
const menu = () => screen.getByRole('button', { name: 'Menu' });
const nav = () => screen.getByRole('navigation', { name: 'Main' });

beforeEach(() => {
  onOpen.mockClear();
  setWidth(true);
  Object.defineProperty(window, 'scrollY', { value: 0, configurable: true, writable: true });
});
afterEach(() => {
  cleanup();
  delete (window as unknown as { matchMedia?: unknown }).matchMedia;
});

describe('the rail on a phone', () => {
  it('starts as a bar: the brand and a closed Menu button, no links and no footer', () => {
    draw();
    expect(screen.getByText('audit manager')).toBeInTheDocument();
    expect(menu()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    expect(screen.queryByText('registry · 1 repos')).not.toBeInTheDocument();
  });

  it('Menu opens every link and the footer, and a second press closes them', () => {
    draw();
    fireEvent.click(menu());
    expect(menu()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByRole('link').map((a) => a.textContent)).toEqual([expect.stringContaining('Overview'), expect.stringContaining('alpha'), expect.stringContaining('Settings')]);
    expect(screen.getByText('registry · 1 repos')).toBeInTheDocument();
    fireEvent.click(menu());
    expect(menu()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryAllByRole('link')).toHaveLength(0);
  });

  it.each([/Overview/, /alpha/, /Settings/])('choosing %s closes the menu', (name) => {
    draw();
    fireEvent.click(menu());
    fireEvent.click(screen.getByRole('link', { name }));
    expect(menu()).toHaveAttribute('aria-expanded', 'false');
  });

  it('the version chip opens the drawer and closes the menu behind it', () => {
    draw();
    fireEvent.click(menu());
    fireEvent.click(screen.getByRole('button', { name: /v0\.2\.0/ }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(menu()).toHaveAttribute('aria-expanded', 'false');
  });

  it('the bar hides on a downward scroll and returns on an upward one, ignoring moves of 4 px or less', () => {
    draw();
    scrollPageTo(4);
    expect(nav()).not.toHaveAttribute('data-hidden');
    scrollPageTo(100);
    expect(nav()).toHaveAttribute('data-hidden', 'true');
    scrollPageTo(96);
    expect(nav()).toHaveAttribute('data-hidden', 'true');
    scrollPageTo(50);
    expect(nav()).not.toHaveAttribute('data-hidden');
  });

  it('an open menu keeps the bar in place while the page scrolls', () => {
    draw();
    fireEvent.click(menu());
    scrollPageTo(300);
    expect(nav()).not.toHaveAttribute('data-hidden');
  });
});

it('the desktop rail has no Menu button, shows its links at once and never hides', () => {
  setWidth(false);
  draw();
  expect(screen.queryByRole('button', { name: 'Menu' })).not.toBeInTheDocument();
  expect(screen.getAllByRole('link')).toHaveLength(3);
  scrollPageTo(300);
  expect(nav()).not.toHaveAttribute('data-hidden');
});

// jsdom evaluates no media query and performs no layout, so what the phone bar needs from the stylesheet is read from its text.
it('the stylesheet keeps the phone rail sticky, under the dialogs (z-index 20), and slides it away when hidden', () => {
  const css = readFileSync(join(__dirname, '../../client/src/styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const phone = css.slice(css.indexOf('@media (max-width: 700px)'), css.indexOf('@media (min-width: 701px)'));
  expect(phone).toMatch(/\.rail \{[^}]*position: sticky; top: 0; z-index: 10;/);
  expect(phone).toMatch(/\.rail\[data-hidden="true"\] \{ transform: translateY\(-100%\)/);
});
