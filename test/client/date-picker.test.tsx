/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { DatePicker, type DatePickerProps, formatRange, monthGrid, rangeLength, shiftDay, shiftMonth } from '../../client/src/components/DatePicker';

const presets = [
  { id: 'last5', label: 'Last 5 runs', hint: '5' },
  { id: 'all', label: 'All runs' }
];

function setup(over: Partial<DatePickerProps> = {}) {
  const onChange = jest.fn();
  const props = { mode: 'single', value: '2026-11-29', onChange, presets, label: 'Pick', today: '2026-11-30', ...over } as DatePickerProps;
  render(<DatePicker {...props} />);
  const chip = screen.getByRole('button', { name: /^Pick/ });
  const open = () => fireEvent.click(chip);
  return { onChange, chip, open };
}

/** The in-month cell for a November 2026 day, found by its full-date label. */
const nov = (d: number) => screen.getByRole('button', { name: new RegExp(`\\b${d} November 2026$`) });
const focus = (el: HTMLElement) => act(() => el.focus());
const popover = () => screen.queryByRole('dialog');

afterEach(() => cleanup());

describe('DatePicker', () => {
  it("opens on the value's month with Monday first", () => {
    const { open } = setup({ value: '2026-10-14' });
    expect(popover()).not.toBeInTheDocument();
    open();
    expect(screen.getByRole('heading', { name: 'October 2026' })).toBeInTheDocument();
    expect(screen.getAllByRole('columnheader')[0]).toHaveTextContent('Mo');
  });

  it('leaves the days of the neighbouring months blank', () => {
    const { open } = setup({ value: '2026-11-14' });
    open();
    // November 2026 starts on a Sunday and ends on a Monday: 30 buttons, and the other 12 of the 42 cells are empty.
    expect(document.querySelectorAll('button[data-day]')).toHaveLength(30);
    expect(document.querySelectorAll('.dp-d.blank')).toHaveLength(12);
    expect(screen.queryByRole('button', { name: /October 2026$/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /December 2026$/ })).toBeNull();
  });

  it('opens a range on the month of from, and a null value on the month of today', () => {
    const a = setup({ mode: 'range', value: { from: '2026-09-02', to: '2026-11-02' } });
    a.open();
    expect(screen.getByRole('heading', { name: 'September 2026' })).toBeInTheDocument();
    cleanup();
    const b = setup({ value: null });
    b.open();
    expect(screen.getByRole('heading', { name: 'November 2026' })).toBeInTheDocument();
  });

  it('single picks on click', () => {
    const { open, onChange } = setup();
    open();
    fireEvent.click(nov(27));
    expect(onChange).toHaveBeenCalledWith({ kind: 'day', day: '2026-11-27' });
    expect(popover()).not.toBeInTheDocument();
  });

  it('disabled days are not pickable by click or keyboard', () => {
    const { open, onChange } = setup({ selectableDays: new Set(['2026-11-27', '2026-11-29']) });
    open();
    expect(nov(28)).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(nov(28));
    expect(onChange).not.toHaveBeenCalled();
    focus(nov(27));
    fireEvent.keyDown(nov(27), { key: 'ArrowRight' });
    expect(nov(28)).toHaveFocus();
    fireEvent.keyDown(nov(28), { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(nov(28), { key: 'ArrowRight' });
    expect(nov(29)).toHaveFocus();
    fireEvent.keyDown(nov(29), { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith({ kind: 'day', day: '2026-11-29' });
  });

  it('arrows move a day and a week', () => {
    const { open } = setup();
    open();
    focus(nov(10));
    fireEvent.keyDown(nov(10), { key: 'ArrowDown' });
    expect(nov(17)).toHaveFocus();
    fireEvent.keyDown(nov(17), { key: 'ArrowUp' });
    expect(nov(10)).toHaveFocus();
    fireEvent.keyDown(nov(10), { key: 'ArrowLeft' });
    expect(nov(9)).toHaveFocus();
  });

  it('PageDown moves a month', () => {
    const { open } = setup();
    open();
    focus(nov(30));
    fireEvent.keyDown(nov(30), { key: 'PageDown' });
    expect(screen.getByRole('heading', { name: 'December 2026' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /30 December 2026$/ })).toHaveFocus();
    fireEvent.keyDown(document.activeElement as Element, { key: 'PageUp' });
    fireEvent.keyDown(document.activeElement as Element, { key: 'PageUp' });
    expect(screen.getByRole('heading', { name: 'October 2026' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /30 October 2026$/ })).toHaveFocus();
  });

  it.each(['single', 'range'] as const)('preset applies at once in %s mode', (mode) => {
    const { open, onChange } = setup({ mode, value: mode === 'range' ? { from: '2026-11-12', to: '2026-11-29' } : '2026-11-29', activePresetId: 'all' });
    open();
    expect(screen.getByRole('button', { name: /All runs/ })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: /Last 5 runs/ }));
    expect(onChange).toHaveBeenCalledWith({ kind: 'preset', id: 'last5' });
    expect(popover()).not.toBeInTheDocument();
  });

  const rangeSetup = () => setup({ mode: 'range', value: { from: '2026-11-01', to: '2026-11-02' }, selectableDays: new Set(['2026-11-20']) });
  const apply = () => screen.getByRole('button', { name: 'Apply' });

  it('range endpoints may be any day', () => {
    const { open, onChange } = rangeSetup();
    open();
    fireEvent.click(nov(12));
    fireEvent.click(nov(29));
    expect(screen.getByText('12 Nov – 29 Nov · 18 days')).toBeInTheDocument();
    expect(apply()).toBeEnabled();
    fireEvent.click(apply());
    expect(onChange).toHaveBeenCalledWith({ kind: 'range', from: '2026-11-12', to: '2026-11-29' });
    expect(popover()).not.toBeInTheDocument();
  });

  it('an earlier second click swaps the endpoints', () => {
    const { open, onChange } = rangeSetup();
    open();
    fireEvent.click(nov(29));
    fireEvent.click(nov(12));
    fireEvent.click(apply());
    expect(onChange).toHaveBeenCalledWith({ kind: 'range', from: '2026-11-12', to: '2026-11-29' });
  });

  it('Apply is disabled on a range with no selectable day', () => {
    const { open } = rangeSetup();
    open();
    fireEvent.click(nov(21));
    expect(apply()).toBeDisabled();
    fireEvent.click(nov(25));
    expect(screen.getByText('21 Nov – 25 Nov · 5 days')).toBeInTheDocument();
    expect(apply()).toBeDisabled();
  });

  it('range needs Apply', () => {
    const { open, onChange } = rangeSetup();
    open();
    fireEvent.click(nov(12));
    fireEvent.click(nov(29));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('Esc discards and focus returns to the chip', () => {
    const { open, onChange, chip } = rangeSetup();
    open();
    fireEvent.click(nov(12));
    fireEvent.keyDown(within(screen.getByRole('dialog')).getByRole('grid'), { key: 'Escape' });
    expect(onChange).not.toHaveBeenCalled();
    expect(popover()).not.toBeInTheDocument();
    expect(chip).toHaveFocus();
    open();
    expect(screen.getByText('1 Nov – 2 Nov · 2 days')).toBeInTheDocument();
    expect(nov(12)).not.toHaveAttribute('aria-pressed', 'true');
  });

  it('Cancel discards', () => {
    const { open, onChange, chip } = rangeSetup();
    open();
    fireEvent.click(nov(12));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onChange).not.toHaveBeenCalled();
    expect(popover()).not.toBeInTheDocument();
    expect(chip).toHaveFocus();
    open();
    expect(screen.getByText('1 Nov – 2 Nov · 2 days')).toBeInTheDocument();
  });

  it('a mousedown outside the chip and popover discards, like Cancel', () => {
    const { open, onChange } = rangeSetup();
    open();
    fireEvent.click(nov(12));
    // A mousedown inside the popover keeps it open with the draft in place.
    fireEvent.mouseDown(screen.getByRole('dialog'));
    expect(popover()).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(onChange).not.toHaveBeenCalled();
    expect(popover()).not.toBeInTheDocument();
    open();
    expect(screen.getByText('1 Nov – 2 Nov · 2 days')).toBeInTheDocument();
    expect(nov(12)).not.toHaveAttribute('aria-pressed', 'true');
  });

  it('days outside min and max are disabled', () => {
    const { open, onChange } = setup({ min: '2026-11-10', max: '2026-11-20' });
    open();
    fireEvent.click(nov(9));
    fireEvent.click(nov(21));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(nov(10));
    expect(onChange).toHaveBeenCalledWith({ kind: 'day', day: '2026-11-10' });
  });

  // TrendsView passes max={today}, so an inclusive max is what keeps today pickable.
  it('the max day itself is pickable', () => {
    const { open, onChange } = setup({ min: '2026-11-10', max: '2026-11-20' });
    open();
    fireEvent.click(nov(20));
    expect(onChange).toHaveBeenCalledWith({ kind: 'day', day: '2026-11-20' });
  });

  it('today is marked', () => {
    const { open } = setup();
    open();
    expect(nov(30)).toHaveAttribute('aria-current', 'date');
    expect(nov(29)).not.toHaveAttribute('aria-current');
  });

  it('month buttons navigate', () => {
    const { open } = setup();
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Next month' }));
    expect(screen.getByRole('heading', { name: 'December 2026' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Previous month' }));
    fireEvent.click(screen.getByRole('button', { name: 'Previous month' }));
    expect(screen.getByRole('heading', { name: 'October 2026' })).toBeInTheDocument();
  });
});

describe('Apply on a range from the address', () => {
  const RUN_DAY = new Set(['2026-11-20']);
  const apply = () => screen.getByRole('button', { name: 'Apply' });
  /** Opens the picker on `value` and returns the ms the click took: Jest cannot interrupt a synchronous loop, so a slow open has to fail on its own number. */
  const openOn = (from: string, to: string, over: Partial<DatePickerProps> = {}) => {
    const { open } = setup({ mode: 'range', value: { from, to }, max: '2026-11-30', ...over });
    const t0 = performance.now();
    open();
    return performance.now() - t0;
  };

  it('a far-future range opens at once, with Apply disabled', () => {
    const ms = openOn('2027-01-01', '9999-12-31', { selectableDays: RUN_DAY });
    expect(screen.getByRole('heading', { name: 'January 2027' })).toBeInTheDocument();
    expect(apply()).toBeDisabled();
    expect(ms).toBeLessThan(1000);
  });

  it('a far-past range without a selectable day opens at once, with Apply disabled', () => {
    const ms = openOn('0100-01-01', '2026-11-19', { selectableDays: RUN_DAY });
    expect(apply()).toBeDisabled();
    expect(ms).toBeLessThan(1000);
  });

  it('a far-past range that reaches a selectable day can be applied', () => {
    openOn('0100-01-01', '2026-11-20', { selectableDays: RUN_DAY });
    expect(apply()).toBeEnabled();
  });

  it.each([
    ['first', '2026-11-20', '2026-11-25'],
    ['last', '2026-11-15', '2026-11-20']
  ])("a selectable day that is the range's %s day counts", (_end, from, to) => {
    openOn(from, to, { selectableDays: RUN_DAY });
    expect(apply()).toBeEnabled();
  });

  it('a selectable day past max does not count', () => {
    openOn('2026-11-01', '2026-12-31', { selectableDays: new Set(['2026-12-05']) });
    expect(apply()).toBeDisabled();
  });

  it('without a set, a range past max cannot be applied', () => {
    const ms = openOn('2027-01-01', '9999-12-31');
    expect(apply()).toBeDisabled();
    expect(ms).toBeLessThan(1000);
  });

  it('without a set, a range before min cannot be applied', () => {
    openOn('2026-10-01', '2026-10-31', { min: '2026-11-01' });
    expect(apply()).toBeDisabled();
  });

  it('without a set, a range across max can be applied', () => {
    openOn('2026-11-01', '9999-12-31');
    expect(apply()).toBeEnabled();
  });
});

describe('popover placement', () => {
  // jsdom has no layout: the popover's unshifted rect (hanging from the chip's right edge) is mocked; the viewport is jsdom's 1024 px.
  const rect = (x: number, w: number) => ({ x, y: 0, left: x, top: 0, width: w, height: w ? 300 : 0, right: x + w, bottom: w ? 300 : 0, toJSON: () => ({}) });
  const placed = (x: number, w: number) => {
    jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return (this.classList.contains('dp-pop') ? rect(x, w) : rect(0, 0)) as DOMRect;
    });
    const { open } = setup();
    open();
    return (popover() as HTMLElement).style.right;
  };
  afterEach(() => jest.restoreAllMocks());

  it('moves a popover past the left edge back to 12 px from it', () => {
    expect(placed(-194, 560)).toBe('-206px');
  });

  it('moves a popover past the right edge back to 12 px from it', () => {
    expect(placed(900, 520)).toBe('408px');
  });

  it('leaves a popover inside the viewport, or one not laid out, where the stylesheet put it', () => {
    expect(placed(300, 520)).toBe('');
    cleanup();
    expect(placed(-194, 0)).toBe('');
  });

  it('divides the shift by the board’s text-size zoom, which scales the offset but not the rects', () => {
    Object.defineProperty(HTMLElement.prototype, 'currentCSSZoom', { configurable: true, value: 1.25 });
    try {
      expect(placed(-188, 560)).toBe('-160px');
    } finally {
      delete (HTMLElement.prototype as { currentCSSZoom?: number }).currentCSSZoom;
    }
  });

  it('places an open popover again when the window is resized, and stops once it is closed', () => {
    expect(placed(300, 520)).toBe('');
    const pop = popover() as HTMLElement;
    const measured = jest.spyOn(pop, 'getBoundingClientRect').mockReturnValue(rect(-194, 560) as DOMRect);
    fireEvent(window, new Event('resize'));
    expect(pop.style.right).toBe('-206px');
    fireEvent.keyDown(pop, { key: 'Escape' });
    expect(popover()).not.toBeInTheDocument();
    measured.mockClear();
    fireEvent(window, new Event('resize'));
    expect(measured).not.toHaveBeenCalled();
  });
});

describe('marks and day items', () => {
  const dots = (d: number) => nov(d).querySelectorAll('.dp-dot').length;
  const rows = (cur: string) => ['k1', 'k2', 'k3'].map((key) => ({ key, cells: <span>{`run ${key}`}</span>, current: key === cur }));
  const dayItems: DatePickerProps['dayItems'] = (day) => (day === '2026-11-29' ? { heading: 'Runs on 29 Nov · 3 runs', rows: rows('k2') } : null);

  it('draws one dot per item, three at most', () => {
    const { open } = setup({ marks: (d) => ({ '2026-11-13': 1, '2026-11-14': 3, '2026-11-15': 5 })[d] ?? 0 });
    open();
    expect(dots(12)).toBe(0);
    expect(dots(13)).toBe(1);
    expect(dots(14)).toBe(3);
    expect(dots(15)).toBe(3);
  });

  it('range mode draws the dots too and still emits a range', () => {
    const { open, onChange } = setup({ mode: 'range', value: null, marks: (d) => (d === '2026-11-12' ? 2 : 0) });
    open();
    expect(dots(12)).toBe(2);
    fireEvent.click(nov(10));
    fireEvent.click(nov(12));
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(onChange).toHaveBeenCalledWith({ kind: 'range', from: '2026-11-10', to: '2026-11-12' });
  });

  it('a day without a list picks on click and closes', () => {
    const { open, onChange } = setup({ dayItems });
    open();
    fireEvent.click(nov(27));
    expect(onChange).toHaveBeenCalledWith({ kind: 'day', day: '2026-11-27' });
    expect(popover()).not.toBeInTheDocument();
  });

  it('a day with several items lists them and waits for a pick', () => {
    const { open, onChange } = setup({ dayItems, value: '2026-11-27' });
    open();
    expect(screen.queryByText('Runs on 29 Nov · 3 runs')).toBeNull();
    fireEvent.click(nov(29));
    expect(screen.getByText('Runs on 29 Nov · 3 runs')).toBeInTheDocument();
    const list = within(document.querySelector('.dp-list') as HTMLElement);
    expect(list.getAllByRole('button')).toHaveLength(3);
    expect(list.getByRole('button', { name: /run k2/ })).toHaveAttribute('aria-current', 'true');
    expect(list.getByRole('button', { name: /run k1/ })).not.toHaveAttribute('aria-current');
    expect(list.getByRole('button', { name: /run k2/ })).toHaveFocus();
    expect(popover()).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(list.getByRole('button', { name: /run k3/ }));
    expect(onChange).toHaveBeenCalledWith({ kind: 'item', key: 'k3' });
    expect(popover()).not.toBeInTheDocument();
  });

  it('Escape and an outside mousedown close the open list without a change', () => {
    const { open, onChange, chip } = setup({ dayItems });
    open();
    expect(screen.getByText('Runs on 29 Nov · 3 runs')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('button', { name: /run k2/ }), { key: 'Escape' });
    expect(popover()).not.toBeInTheDocument();
    expect(chip).toHaveFocus();
    open();
    fireEvent.mouseDown(document.body);
    expect(popover()).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('Enter on a several-item day opens the list', () => {
    const { open, onChange } = setup({ dayItems, value: '2026-11-27' });
    open();
    focus(nov(29));
    fireEvent.keyDown(nov(29), { key: 'Enter' });
    expect(screen.getByText('Runs on 29 Nov · 3 runs')).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("outlines the value's day", () => {
    const { open } = setup({ dayItems });
    open();
    expect(nov(29).closest('.dp-d')).toHaveClass('cur');
    expect(nov(27).closest('.dp-d')).not.toHaveClass('cur');
  });

  it("opens with the value's day listed when it has several items, and not otherwise", () => {
    const a = setup({ dayItems });
    a.open();
    expect(screen.getByText('Runs on 29 Nov · 3 runs')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /run k2/ })).toHaveAttribute('aria-current', 'true');
    cleanup();
    const b = setup({ dayItems, value: '2026-11-27' });
    b.open();
    expect(document.querySelector('.dp-list')).toBeNull();
  });

  it('the footer note defaults to "Picks on click" and takes a note', () => {
    const a = setup();
    a.open();
    expect(screen.getByText('Picks on click')).toBeInTheDocument();
    cleanup();
    const b = setup({ note: 'x' });
    b.open();
    expect(screen.getByText('x')).toBeInTheDocument();
    expect(screen.queryByText('Picks on click')).toBeNull();
  });
});

describe('calendar helpers', () => {
  it('monthGrid is 6 Monday-first rows including outside days', () => {
    const g = monthGrid(2026, 11);
    expect(g).toHaveLength(6);
    expect(g.every((r) => r.length === 7)).toBe(true);
    expect(g[0][0]).toBe('2026-10-26');
    expect(g[0][6]).toBe('2026-11-01');
    expect(g[5][6]).toBe('2026-12-06');
  });
  it('shiftDay crosses month and DST boundaries by calendar day', () => {
    expect(shiftDay('2026-10-24', 2)).toBe('2026-10-26');
    expect(shiftDay('2026-03-28', 2)).toBe('2026-03-30');
    expect(shiftDay('2026-01-01', -1)).toBe('2025-12-31');
  });
  it('shiftMonth clamps the day', () => {
    expect(shiftMonth('2026-01-31', 1)).toBe('2026-02-28');
    expect(shiftMonth('2024-01-31', 1)).toBe('2024-02-29');
    expect(shiftMonth('2026-01-15', -2)).toBe('2025-11-15');
  });
  it('rangeLength is inclusive', () => {
    expect(rangeLength('2026-11-12', '2026-11-29')).toBe(18);
    expect(rangeLength('2026-03-28', '2026-03-30')).toBe(3);
    expect(rangeLength('2026-11-05', '2026-11-05')).toBe(1);
  });
  it('formatRange', () => {
    expect(formatRange('2026-11-12', '2026-11-29')).toBe('12 Nov – 29 Nov · 18 days');
    expect(formatRange('2026-11-05', '2026-11-05')).toBe('5 Nov – 5 Nov · 1 day');
  });
});
