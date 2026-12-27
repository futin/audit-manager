/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CodeText } from '../../client/src/components/CodeText';
import { copyText } from '../../client/src/components/copy';
import { GradeChip } from '../../client/src/components/GradeChip';
import { Ledger } from '../../client/src/components/Ledger';
import { LocationChip } from '../../client/src/components/LocationChip';
import { ScoreBar } from '../../client/src/components/ScoreBar';
import { Segmented } from '../../client/src/components/Segmented';
import { SeverityChip, SeverityCounts } from '../../client/src/components/Severity';
import { StatTile } from '../../client/src/components/StatTile';
import { Tag } from '../../client/src/components/Tag';
import { Tip } from '../../client/src/components/Tip';
import { gradeClass } from '../../client/src/lib/grades';

afterEach(() => {
  cleanup();
  // copyText's targets are appended by hand, outside render's container.
  document.body.replaceChildren();
  window.getSelection()?.removeAllRanges();
  Object.assign(navigator, { clipboard: undefined });
});

/** A label span's tile: the element the label sits in. */
const tileOf = (label: string) => screen.getByText(label, { selector: 'span' }).parentElement as HTMLElement;

describe('Tip', () => {
  it('links a span trigger to its tooltip and makes it focusable', () => {
    render(
      <Tip text="Hello">
        <span>trigger</span>
      </Tip>
    );
    const tip = screen.getByRole('tooltip');
    expect(tip).toHaveTextContent('Hello');
    expect(tip.id).not.toBe('');
    const trigger = screen.getByText('trigger');
    expect(trigger).toHaveAttribute('aria-describedby', tip.id);
    expect(trigger).toHaveAttribute('tabindex', '0');
    expect(trigger).toHaveAccessibleDescription('Hello');
  });

  it('adds no tabIndex to a button trigger', () => {
    render(
      <Tip text="Hello">
        <button type="button">go</button>
      </Tip>
    );
    const button = screen.getByRole('button', { name: 'go' });
    expect(button).toHaveAttribute('aria-describedby', screen.getByRole('tooltip').id);
    expect(button).not.toHaveAttribute('tabindex');
  });

  describe('float', () => {
    /** Stubs an element's box: jsdom lays nothing out. */
    const box = (el: Element, x: number, y: number, w: number, h: number) =>
      jest.spyOn(el, 'getBoundingClientRect').mockReturnValue({ x, y, left: x, top: y, width: w, height: h, right: x + w, bottom: y + h, toJSON: () => ({}) });
    const setup = () => {
      render(
        <Tip text="Hello" float>
          <span>trigger</span>
        </Tip>
      );
      return { tip: screen.getByText('trigger').parentElement as HTMLElement, bubble: screen.getByRole('tooltip') };
    };
    beforeEach(() => {
      Object.assign(window, { innerWidth: 600, innerHeight: 900 });
    });

    it('on hover fixes the bubble where the stylesheet put it, so a scroller cannot clip it', () => {
      const { tip, bubble } = setup();
      expect(tip).toHaveClass('tip', 'float');
      box(tip, 100, 200, 10, 10);
      box(bubble, 100, 216, 200, 40);
      fireEvent.mouseEnter(tip);
      expect(bubble.style.position).toBe('fixed');
      expect([bubble.style.left, bubble.style.top]).toEqual(['100px', '216px']);
    });

    it('keeps the bubble inside the viewport on both sides', () => {
      const { tip, bubble } = setup();
      box(tip, 560, 200, 10, 10);
      box(bubble, 560, 216, 200, 40);
      fireEvent.mouseEnter(tip);
      expect(bubble.style.left).toBe('392px');
      box(bubble, -50, 216, 200, 40);
      fireEvent.mouseEnter(tip);
      expect(bubble.style.left).toBe('8px');
    });

    it('clamps to the layout viewport, which a phone’s innerWidth outgrows while the unmoved bubble overflows the page', () => {
      Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: 375 });
      Object.assign(window, { innerWidth: 391 });
      const { tip, bubble } = setup();
      box(tip, 121, 200, 98, 10);
      box(bubble, 121, 216, 270, 80);
      fireEvent.mouseEnter(tip);
      delete (document.documentElement as { clientWidth?: number }).clientWidth;
      expect(bubble.style.left).toBe('97px');
    });

    it('opens above the trigger when there is no room below, and places itself on keyboard focus too', () => {
      const { tip, bubble } = setup();
      box(tip, 100, 860, 10, 10);
      box(bubble, 100, 876, 200, 40);
      fireEvent.focus(screen.getByText('trigger'));
      expect(bubble.style.top).toBe('814px');
    });

    it('divides its place by the board’s text-size zoom, which scales a fixed box’s offsets but not the rects', () => {
      const { tip, bubble } = setup();
      Object.defineProperty(bubble, 'currentCSSZoom', { value: 1.25 });
      box(tip, 100, 184, 10, 10);
      box(bubble, 100, 200, 200, 40);
      fireEvent.mouseEnter(tip);
      expect([bubble.style.left, bubble.style.top]).toEqual(['80px', '160px']);
    });

    it.each([
      ['hovered', 'left', fireEvent.mouseEnter, fireEvent.mouseLeave],
      ['focused', 'blurred', fireEvent.focus, fireEvent.blur]
    ])('follows a scroll while its trigger is %s and stops once it is %s', (_, __, reach, leave) => {
      const { tip, bubble } = setup();
      const trigger = screen.getByText('trigger');
      box(tip, 100, 200, 10, 10);
      box(bubble, 100, 216, 200, 40);
      reach(trigger);
      box(bubble, 100, 150, 200, 40);
      fireEvent.scroll(window);
      expect(bubble.style.top).toBe('150px');
      leave(trigger);
      const measured = box(bubble, 100, 90, 200, 40);
      measured.mockClear();
      fireEvent.scroll(window);
      expect(measured).not.toHaveBeenCalled();
      expect(bubble.style.top).toBe('150px');
    });

    it('places a bubble whose text arrives while its trigger already has the focus, and again when the text goes and comes back', () => {
      const tile = (text?: string) => (
        <Tip text={text} float>
          <a href="#reads">reads</a>
        </Tip>
      );
      const { rerender } = render(tile());
      screen.getByRole('link').focus();
      rerender(tile('Hello'));
      expect(screen.getByRole('tooltip').style.position).toBe('fixed');
      rerender(tile());
      rerender(tile('Hello again'));
      const bubble = screen.getByRole('tooltip');
      expect(bubble.style.position).toBe('fixed');
      box(bubble, 100, 216, 200, 40);
      fireEvent.scroll(window);
      expect(bubble.style.left).toBe('100px');
    });

    it('leaves a bubble whose text arrives alone until its trigger is reached', () => {
      const { rerender } = render(<Tip float><a href="#reads">reads</a></Tip>);
      rerender(<Tip text="Hello" float><a href="#reads">reads</a></Tip>);
      expect(screen.getByRole('tooltip').getAttribute('style')).toBeNull();
    });

    it('a plain Tip leaves the bubble to the stylesheet', () => {
      render(
        <Tip text="Hello">
          <span>trigger</span>
        </Tip>
      );
      fireEvent.mouseEnter(screen.getByText('trigger').parentElement as HTMLElement);
      expect(screen.getByRole('tooltip').getAttribute('style')).toBeNull();
    });
  });
});

describe('StatTile', () => {
  it('draws the value over the label', () => {
    render(<StatTile value="66.7K" label="source LOC" />);
    expect(screen.getByText('66.7K')).toBeInTheDocument();
    expect(screen.getByText('source LOC')).toBeInTheDocument();
  });

  it('with href ends the label in › and makes the whole tile a link', () => {
    render(<StatTile value="78" label="state after run" href="#/x" />);
    const link = screen.getByRole('link');
    expect(link).toHaveAttribute('href', '#/x');
    expect(tileOf('state after run ›')).toBe(link);
  });

  it('with tip dotted-underlines the label and puts the tooltip text in the DOM', () => {
    render(<StatTile value="66.7K" label="source LOC" tip="66,683 lines of source" />);
    expect(screen.getByText('source LOC')).toHaveClass('dotted');
    expect(screen.getByRole('tooltip')).toHaveTextContent('66,683 lines of source');
  });

  it('with title carries the native title and no tooltip', () => {
    render(<StatTile value="34" suffix="of 212" label="files changed" title="t" />);
    expect(tileOf('files changed')).toHaveAttribute('title', 't');
    expect(tileOf('files changed')).toHaveTextContent('34 of 212');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('warn adds the warn class', () => {
    render(<StatTile value="21 days" label="since measured" warn />);
    expect(tileOf('since measured')).toHaveClass('warn');
  });
});

describe('GradeChip', () => {
  it('draws the letter in its grade class', () => {
    render(<GradeChip grade="B" />);
    expect(screen.getByText('B')).toHaveClass(gradeClass('B'));
  });

  it('draws the empty chip for no grade', () => {
    render(<GradeChip grade={null} />);
    expect(screen.getByText('–')).toHaveClass('gN');
  });

  it('kept adds the outlined class, big the big size', () => {
    render(
      <>
        <GradeChip grade="C" kept />
        <GradeChip grade="A" size="big" />
      </>
    );
    expect(screen.getByText('C')).toHaveClass('kept');
    expect(screen.getByText('A')).toHaveClass('big');
  });
});

describe('ScoreBar', () => {
  const fill = (container: HTMLElement) => container.querySelector('i') as HTMLElement;

  it.each([
    [140, '100%'],
    [-5, '0%'],
    [62, '62%']
  ])('clamps score %d to width %s', (score, width) => {
    const { container } = render(<ScoreBar score={score} grade="B" />);
    expect(fill(container).style.width).toBe(width);
  });

  it('is an image named by its label', () => {
    render(<ScoreBar score={62} grade="C" label="score 62" />);
    expect(screen.getByRole('img', { name: 'score 62' })).toBeInTheDocument();
  });

  it.each([
    ['A', 'bG'],
    ['B', 'bG'],
    ['C', 'bC'],
    ['D', 'bD'],
    ['E', 'bE'],
    ['F', 'bF'],
    [null, 'bN']
  ])('fills grade %s in %s', (grade, cls) => {
    const { container } = render(<ScoreBar score={62} grade={grade} />);
    expect(fill(container).className).toBe(cls);
  });

  it('the ledger variant fills in ink', () => {
    const { container } = render(<ScoreBar score={40} variant="ledger" />);
    expect(fill(container)).toHaveClass('bL');
  });
});

describe('Severity', () => {
  it('SeverityCounts draws three titled chips, the zero one outlined', () => {
    render(<SeverityCounts counts={{ C: 0, I: 2, M: 5 }} />);
    const c = screen.getByText('0 C');
    expect(c).toHaveClass('z');
    expect(c).toHaveAttribute('title', 'Critical');
    expect(screen.getByText('2 I')).toHaveAttribute('title', 'Important');
    expect(screen.getByText('2 I')).not.toHaveClass('z');
    expect(screen.getByText('5 M')).toHaveAttribute('title', 'Minor');
  });

  it('SeverityChip is red for Critical, amber for Important, neither for Minor', () => {
    render(
      <>
        <SeverityChip severity="Critical" />
        <SeverityChip severity="Important" />
        <SeverityChip severity="Minor" />
      </>
    );
    expect(screen.getByText('Critical')).toHaveClass('r');
    expect(screen.getByText('Important')).toHaveClass('a');
    expect(screen.getByText('Minor')).not.toHaveClass('r');
    expect(screen.getByText('Minor')).not.toHaveClass('a');
  });
});

describe('copyText', () => {
  const target = () => {
    const el = document.createElement('span');
    el.textContent = 'server/api.ts:1983';
    document.body.append(el);
    return el;
  };

  it('resolves true when the clipboard takes the text', async () => {
    const writeText = jest.fn(() => Promise.resolve());
    Object.assign(navigator, { clipboard: { writeText } });
    await expect(copyText('abc', target())).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('abc');
  });

  it('selects the target and resolves false with no clipboard', async () => {
    Object.assign(navigator, { clipboard: undefined });
    await expect(copyText('abc', target())).resolves.toBe(false);
    expect(window.getSelection()?.toString()).toBe('server/api.ts:1983');
  });

  it('selects the target and resolves false when the write is rejected', async () => {
    Object.assign(navigator, { clipboard: { writeText: jest.fn(() => Promise.reject(new Error('denied'))) } });
    await expect(copyText('abc', target())).resolves.toBe(false);
    expect(window.getSelection()?.toString()).toBe('server/api.ts:1983');
  });
});

describe('LocationChip', () => {
  it('reads file:line, or the file alone', () => {
    render(
      <>
        <LocationChip file="server/api.ts" line={1983} />
        <LocationChip file="client/x.ts" />
      </>
    );
    expect(screen.getByText('server/api.ts:1983')).toBeInTheDocument();
    expect(screen.getByText('client/x.ts')).toBeInTheDocument();
  });

  it('carries the whole path in its title, for a chip the row ellipsizes', () => {
    render(<LocationChip file="server/api.ts" line={1983} version="abcdef1234" />);
    const path = screen.getByText('server/api.ts:1983');
    expect(path).toHaveClass('loc-p');
    expect(path.closest('.loc')).toHaveAttribute('title', 'server/api.ts:1983 @ abcdef1');
  });

  it('adds the version, first 7', () => {
    const { container } = render(<LocationChip file="server/api.ts" version="abcdef1234" />);
    expect(container).toHaveTextContent(/^server\/api\.ts @ abcdef1$/);
  });

  it('copies the path it shows', async () => {
    const writeText = jest.fn(() => Promise.resolve());
    Object.assign(navigator, { clipboard: { writeText } });
    render(<LocationChip file="server/api.ts" line={1983} version="abcdef1234" copy />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy the path' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('server/api.ts:1983'));
  });

  it('with no clipboard selects the path and says so on the button', async () => {
    Object.assign(navigator, { clipboard: undefined });
    render(<LocationChip file="server/api.ts" line={1983} copy />);
    const button = screen.getByRole('button', { name: 'Copy the path' });
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute('title', 'Copy failed: the path is selected, press Ctrl+C'));
    expect(window.getSelection()?.toString()).toBe('server/api.ts:1983');
  });
});

describe('Tag', () => {
  it('draws a neutral tag, and an ink one', () => {
    render(
      <>
        <Tag>docs</Tag>
        <Tag tone="ink">audit</Tag>
      </>
    );
    expect(screen.getByText('docs')).toHaveClass('tag');
    expect(screen.getByText('audit')).toHaveClass('tag', 'k');
  });
});

describe('CodeText', () => {
  it('renders backtick spans as code chips and **bold** as strong', () => {
    const { container } = render(<CodeText text="a `x.ts` and **b**" />);
    const codes = container.querySelectorAll('code');
    expect(codes).toHaveLength(1);
    expect(codes[0]).toHaveTextContent('x.ts');
    expect(codes[0]).toHaveClass('k');
    const strongs = container.querySelectorAll('strong');
    expect(strongs).toHaveLength(1);
    expect(strongs[0]).toHaveTextContent('b');
  });

  it('renders markup as text', () => {
    const { container } = render(<CodeText text="<img src=x>" />);
    expect(container.querySelector('img')).toBeNull();
    expect(container).toHaveTextContent('<img src=x>');
  });
});

describe('Ledger', () => {
  it('cell: read of in-scope files, the share and a bar', () => {
    const { container } = render(<Ledger firmPct={80} share={0.4} read={120} inScope={300} />);
    expect(container).toHaveTextContent('120 of 300 files');
    expect(screen.getByText('40%')).toBeInTheDocument();
    expect((container.querySelector('i') as HTMLElement).style.width).toBe('40%');
  });

  it('cell with a null share reads "no coverage ledger"', () => {
    render(<Ledger firmPct={80} share={null} read={0} inScope={300} />);
    expect(screen.getByText('no coverage ledger')).toBeInTheDocument();
  });
});

describe('Segmented', () => {
  const items = [
    { key: 'a', label: 'All', count: 9 },
    { key: 'b', label: 'Open', count: 4 },
    { key: 'c', label: 'Closed' }
  ] as const;

  it('presses the current item, calls onChange on a click and shows counts', () => {
    const onChange = jest.fn();
    render(<Segmented label="Status" items={[...items]} value="b" onChange={onChange} />);
    const group = screen.getByRole('group', { name: 'Status' });
    expect(group).toBeInTheDocument();
    const [a, b, c] = screen.getAllByRole('button');
    expect(b).toHaveAttribute('aria-pressed', 'true');
    expect(a).toHaveAttribute('aria-pressed', 'false');
    expect(c).toHaveAttribute('aria-pressed', 'false');
    expect(a.querySelector('.n')).toHaveTextContent('9');
    expect(c.querySelector('.n')).toBeNull();
    fireEvent.click(c);
    expect(onChange).toHaveBeenCalledWith('c');
  });
});
