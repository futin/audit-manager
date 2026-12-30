/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';

import { FindingModal } from '../../client/src/components/FindingModal';
import { FindingRow } from '../../client/src/components/FindingRow';
import type { Row } from '../../client/src/lib/findings';
import type { Finding } from '../../shared/types';
import { baseRun } from '../fixtures';

afterEach(cleanup);

const TODAY = '2026-11-30';
const found = (suffix: string): Finding => {
  const f = baseRun().findings.find((x) => x.id.endsWith(suffix));
  if (!f) throw new Error(`no fixture finding ${suffix}`);
  return f;
};
const rowOf = (f: Finding): Row => ({ kind: 'finding', finding: f });
const upheld = () => found('f791402-1');
const refuted = () => found('f791402-4');
const minor = () => found('f791402-2');

const row = (r: Row) => render(<FindingRow row={r} today={TODAY} onOpen={() => {}} />).container.querySelector('button') as HTMLButtonElement;

describe('FindingRow', () => {
  it('shows an upheld finding: claim, location, dimension, status, verdict, first seen', () => {
    const f = upheld();
    const b = row(rowOf(f));
    expect(b).toHaveAttribute('title', 'Open the finding');
    expect(b.textContent).toContain(f.claim);
    for (const t of ['Important', 'server/lib/management.ts:1099', 'fe-be', 'new', '✓ upheld', 'first seen 29 Nov', '›']) expect(b.textContent).toContain(t);
  });

  it('omits "first seen" without a firstSeen', () => {
    const f = { ...upheld(), firstSeen: undefined };
    expect(row(rowOf(f)).textContent).not.toContain('first seen');
  });

  it('chips a refuted finding and an unverified Minor', () => {
    expect(row(rowOf(refuted())).textContent).toContain('✕ refuted');
    cleanup();
    expect(row(rowOf(minor())).textContent).toContain('not verified');
  });

  it.each([
    ['re-checked by its auditor', 'new'],
    ['skeptic UPHELD. Fixed in a1b2c3d.', 'resolved']
  ] as const)('draws no verdict chip for %s (%s)', (verification, status) => {
    const b = row(rowOf({ ...upheld(), verification, status }));
    expect(b.textContent).not.toMatch(/upheld|refuted|not verified|census/);
  });

  it('falls back to the id without a claim', () => {
    const f = { ...upheld(), claim: undefined };
    expect(row(rowOf(f)).textContent).toContain(f.id);
  });

  it('draws an unparsed line with its tag', () => {
    const b = row({ kind: 'unparsed', text: 'bugs | server/lib/usage.ts | no line number' });
    expect(within(b).getByText('unparsed')).toBeInTheDocument();
    expect(b.textContent).toContain('bugs | server/lib/usage.ts | no line number');
  });

  it('tags a census coverage row (a tests-sync: key) as coverage, and no other finding', () => {
    expect(within(row(rowOf({ ...minor(), key: 'tests-sync:server/lib/usage.ts' }))).getByText('coverage', { selector: '.tag' })).toBeInTheDocument();
    cleanup();
    expect(within(row(rowOf({ ...minor(), key: 'docs-sync:README.md' }))).queryByText('coverage')).toBeNull();
    cleanup();
    expect(within(row(rowOf(minor()))).queryByText('coverage')).toBeNull();
  });

  it('calls onOpen on click and renders the lead slot', () => {
    const onOpen = jest.fn();
    render(<FindingRow row={rowOf(upheld())} today={TODAY} lead={<span>AGE</span>} onOpen={onOpen} />);
    fireEvent.click(screen.getByRole('button'));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(screen.getByText('AGE')).toBeInTheDocument();
  });
});

const threeRows = (): Row[] => [rowOf(upheld()), rowOf(minor()), rowOf(refuted())];
const modal = (over: Partial<Parameters<typeof FindingModal>[0]> = {}) => {
  const props = { rows: threeRows(), index: 0, today: TODAY, onIndex: jest.fn(), onClose: jest.fn(), ...over };
  render(<FindingModal {...props} />);
  return { ...props, dialog: screen.getByRole('dialog') };
};
const tile = (label: string) => screen.getByText(label, { selector: 'span' }).parentElement as HTMLElement;
const block = (title: string) => screen.getByRole('heading', { name: title }).parentElement as HTMLElement;

describe('FindingModal frame', () => {
  it('is a modal dialog labelled by the claim, "1 of 3", focus inside, prev disabled', () => {
    const { dialog } = modal();
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleName(upheld().claim as string);
    expect(screen.getByText('of 3', { exact: false }).textContent).toBe('1 of 3');
    expect(screen.getByRole('button', { name: 'Previous finding' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next finding' })).toBeEnabled();
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('tags a coverage row in the head, and nothing else', () => {
    const { dialog } = modal({ rows: [rowOf({ ...minor(), key: 'tests-sync:server/lib/usage.ts' }), rowOf(upheld())] });
    expect(within(dialog).getByText('coverage', { selector: '.tag' })).toBeInTheDocument();
    cleanup();
    expect(within(modal().dialog).queryByText('coverage')).toBeNull();
  });

  it('steps with the arrow keys and the buttons, and stops at the ends', () => {
    const a = modal();
    fireEvent.keyDown(a.dialog, { key: 'ArrowRight' });
    expect(a.onIndex).toHaveBeenCalledWith(1);
    fireEvent.keyDown(a.dialog, { key: 'ArrowLeft' });
    expect(a.onIndex).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Next finding' }));
    expect(a.onIndex).toHaveBeenCalledTimes(2);
    cleanup();
    const b = modal({ index: 2 });
    fireEvent.keyDown(b.dialog, { key: 'ArrowRight' });
    expect(b.onIndex).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Next finding' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Previous finding' }));
    expect(b.onIndex).toHaveBeenCalledTimes(1);
    expect(b.onIndex).toHaveBeenCalledWith(1);
  });

  it('keeps focus in the dialog when Next turns disabled at the last item', () => {
    function Walk() {
      const [i, setI] = useState(1);
      return <FindingModal rows={threeRows()} index={i} today={TODAY} onIndex={setI} onClose={onClose} />;
    }
    const onClose = jest.fn();
    render(<Walk />);
    const next = screen.getByRole('button', { name: 'Next finding' });
    next.focus();
    fireEvent.click(next);
    expect(next).toBeDisabled();
    const dialog = screen.getByRole('dialog');
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(next);
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores arrows typed in an input or textarea', () => {
    const a = modal();
    const input = document.createElement('input');
    a.dialog.appendChild(input);
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    const area = document.createElement('textarea');
    a.dialog.appendChild(area);
    fireEvent.keyDown(area, { key: 'ArrowRight' });
    expect(a.onIndex).not.toHaveBeenCalled();
  });

  it('closes on Escape, the scrim and the close button, but not on a click inside the panel', () => {
    const a = modal();
    fireEvent.click(a.dialog);
    expect(a.onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(a.dialog, { key: 'Escape' });
    expect(a.onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(a.dialog.parentElement as HTMLElement);
    expect(a.onClose).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(a.onClose).toHaveBeenCalledTimes(3);
  });

  it('wraps Tab from the last control to the first and Shift+Tab from the first to the last', () => {
    render(<FindingModal rows={threeRows()} index={1} today={TODAY} onIndex={() => {}} onClose={() => {}} />);
    const prev = screen.getByRole('button', { name: 'Previous finding' });
    const close = screen.getByRole('button', { name: 'Close' });
    const buttons = within(screen.getByRole('dialog')).getAllByRole('button');
    const end = buttons[buttons.length - 1] as HTMLElement;
    end.focus();
    expect(fireEvent.keyDown(end, { key: 'Tab' })).toBe(false);
    expect(prev.closest('.fm')?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(buttons[0]);
    expect(fireEvent.keyDown(buttons[0] as Element, { key: 'Tab', shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(end);
    expect(close).toBeInTheDocument();
  });

  it('lets Tab move on between controls inside the panel', () => {
    render(<FindingModal rows={threeRows()} index={1} today={TODAY} onIndex={() => {}} onClose={() => {}} />);
    const prev = screen.getByRole('button', { name: 'Previous finding' });
    prev.focus();
    expect(fireEvent.keyDown(prev, { key: 'Tab' })).toBe(true);
  });

  it('still closes on Escape and steps on arrows after a Tab cycle, and when focus is outside the panel', () => {
    const onClose = jest.fn();
    const onIndex = jest.fn();
    render(<FindingModal rows={threeRows()} index={1} today={TODAY} onIndex={onIndex} onClose={onClose} />);
    const buttons = within(screen.getByRole('dialog')).getAllByRole('button');
    const end = buttons[buttons.length - 1] as HTMLElement;
    end.focus();
    fireEvent.keyDown(end, { key: 'Tab' });
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    fireEvent.keyDown(outside, { key: 'ArrowRight' });
    expect(onIndex).toHaveBeenCalledWith(2);
    fireEvent.keyDown(outside, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(outside, { key: 'Tab' });
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
    outside.remove();
  });

  it('returns focus to the button that had it before it opened', () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>opener</button>
          {open && <FindingModal rows={threeRows()} index={0} today={TODAY} onIndex={() => {}} onClose={() => setOpen(false)} />}
        </>
      );
    }
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'opener' });
    opener.focus();
    fireEvent.click(opener);
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
  });
});

describe('FindingModal body', () => {
  it('draws tiles, blocks, cited files and the footer id for an upheld finding', () => {
    const f = { ...upheld(), verification: '  skeptic UPHELD. The claim holds up in the code.  ', fix: 'Scrub the script path too.', cited: [{ path: 'server/lib/management.ts', v: 'abc1234def' }] };
    modal({ rows: [rowOf(f)] });
    expect(within(tile('severity')).getByText('Important')).toBeInTheDocument();
    expect(within(tile('skeptic verdict')).getByText('Upheld')).toBeInTheDocument();
    expect(within(tile('first seen')).getByText('29 Nov')).toBeInTheDocument();
    expect(within(tile('in this run')).getByText('new')).toBeInTheDocument();
    expect(block('Evidence')).toHaveTextContent('readHooksConfig scrubs');
    expect(block('Failure scenario')).toHaveClass('warn');
    expect(block('Verification')).toHaveClass('ok');
    expect(block('Verification').querySelector('p')?.textContent).toBe('skeptic UPHELD. The claim holds up in the code.');
    expect(block('Fix')).toHaveTextContent('Scrub the script path too.');
    expect(block('Cited files')).toHaveTextContent('server/lib/management.ts @ abc1234');
    expect(screen.getByText(f.id)).toBeInTheDocument();
    expect(screen.getByText('new in this run')).toBeInTheDocument();
  });

  it('has no Fix heading without a fix, and shows – for a missing first seen', () => {
    modal({ rows: [rowOf({ ...upheld(), firstSeen: undefined })] });
    expect(screen.queryByRole('heading', { name: 'Fix' })).toBeNull();
    expect(within(tile('first seen')).getByText('–')).toBeInTheDocument();
  });

  it('words an unverified Minor neutrally', () => {
    modal({ rows: [rowOf(minor())] });
    const v = block('Verification');
    expect(v).toHaveTextContent('Not verified — skeptics check Critical and Important findings only.');
    expect(v).not.toHaveClass('ok');
    expect(v).not.toHaveClass('no');
    expect(within(tile('skeptic verdict')).getByText('Not verified')).toBeInTheDocument();
  });

  it('tones a refuted finding red', () => {
    modal({ rows: [rowOf(refuted())] });
    expect(block('Verification')).toHaveClass('no');
    expect(within(tile('skeptic verdict')).getByText('Refuted')).toBeInTheDocument();
  });

  it('draws the plain form for an unparsed line', () => {
    modal({ rows: [{ kind: 'unparsed', text: 'bugs | server/lib/usage.ts | no line number' }] });
    const d = screen.getByRole('dialog');
    expect(within(d).getByText('unparsed')).toBeInTheDocument();
    expect(d).toHaveAccessibleName('bugs | server/lib/usage.ts | no line number');
    expect(within(d).getByText('An auditor line the skill could not read as a finding.')).toBeInTheDocument();
    expect(screen.queryByText('severity')).toBeNull();
    expect(screen.queryByRole('heading')).toBeNull();
    expect(screen.getByText('of 1', { exact: false }).textContent).toBe('1 of 1');
  });
});

describe('a finding standing for many files, and origins', () => {
  const stamp = (cited: number, standsFor?: number): Finding => ({
    ...minor(),
    key: 'tests-stamp',
    file: '.tests-sync/plan.json',
    line: 1,
    ...(standsFor === undefined ? {} : { standsFor }),
    cited: Array.from({ length: cited }, (_, i) => ({ path: `src/f${i + 1}.ts` }))
  });
  const chips = (dialog: HTMLElement) => dialog.querySelectorAll('.fm-cited .loc').length;

  it('tags the row and the dialog with the file count', () => {
    expect(within(row(rowOf(stamp(3, 212)))).getByText('212 files', { selector: '.tag' })).toBeInTheDocument();
    cleanup();
    expect(within(row(rowOf(stamp(1, 1)))).getByText('1 file', { selector: '.tag' })).toBeInTheDocument();
    cleanup();
    expect(within(modal({ rows: [rowOf(stamp(3, 212))] }).dialog).getByText('212 files', { selector: '.tag' })).toBeInTheDocument();
  });

  it('lists 20 cited files, then how many more', () => {
    const { dialog } = modal({ rows: [rowOf(stamp(212, 212))] });
    expect(chips(dialog)).toBe(20);
    expect(within(dialog).getByText('and 192 more')).toBeInTheDocument();
  });

  it('adds no such line at exactly 20', () => {
    const { dialog } = modal({ rows: [rowOf(stamp(20, 20))] });
    expect(chips(dialog)).toBe(20);
    expect(within(dialog).queryByText(/more$/)).toBeNull();
  });

  it('lists every cited file of a finding without standsFor', () => {
    const { dialog } = modal({ rows: [rowOf(stamp(25))] });
    expect(chips(dialog)).toBe(25);
    expect(within(dialog).queryByText(/more$/)).toBeNull();
  });

  it('names the origin in the head and keeps the tile at new', () => {
    const { dialog } = modal({ rows: [rowOf({ ...minor(), status: 'new', origin: 'introduced' })] });
    expect(within(dialog).getByText('new in this run · introduced since the last audit', { selector: '.tag' })).toBeInTheDocument();
    expect(tile('in this run').querySelector('b')?.textContent).toBe('new');
  });
});
