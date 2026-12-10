/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { DisplaySettingsProvider, useDisplaySettings } from '../../client/src/hooks/useDisplaySettings';
import { DEFAULT_DISPLAY, STORAGE_KEY } from '../../client/src/lib/displaySettings';

const wrapper = ({ children }: { children: ReactNode }) => <DisplaySettingsProvider>{children}</DisplaySettingsProvider>;

afterEach(() => {
  cleanup();
  localStorage.clear();
  const root = document.documentElement;
  delete root.dataset.theme;
  delete root.dataset.density;
  delete root.dataset.width;
  root.style.removeProperty('--font-scale');
});

describe('useDisplaySettings', () => {
  it('outside a provider reads the defaults, and its update does nothing', () => {
    const { result } = renderHook(() => useDisplaySettings());
    expect(result.current.display).toEqual(DEFAULT_DISPLAY);
    expect(() => result.current.update({ theme: 'amber' })).not.toThrow();
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('starts from what is stored and writes the four values onto <html>', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ theme: 'graphite', density: 'compact', fontScale: 110, contentWidth: 'full' }));
    renderHook(() => useDisplaySettings(), { wrapper });
    const root = document.documentElement;
    expect(root.dataset.theme).toBe('graphite');
    expect(root.dataset.density).toBe('compact');
    expect(root.dataset.width).toBe('full');
    expect(root.style.getPropertyValue('--font-scale')).toBe('1.1');
  });

  it('update merges the patch, clamps it, saves it and re-applies it to <html>', () => {
    const { result } = renderHook(() => useDisplaySettings(), { wrapper });
    act(() => result.current.update({ theme: 'amber', fontScale: 120 }));
    expect(result.current.display).toEqual({ ...DEFAULT_DISPLAY, theme: 'amber', fontScale: 120 });
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual({ ...DEFAULT_DISPLAY, theme: 'amber', fontScale: 120 });
    expect(document.documentElement.dataset.theme).toBe('amber');
    expect(document.documentElement.style.getPropertyValue('--font-scale')).toBe('1.2');
    // A value outside the stops falls back to that field's default and leaves the others alone.
    act(() => result.current.update({ fontScale: 95 }));
    expect(result.current.display).toEqual({ ...DEFAULT_DISPLAY, theme: 'amber', fontScale: 100 });
  });

  it('children of the provider share one state', () => {
    let seen: ReturnType<typeof useDisplaySettings> | null = null;
    const Probe = () => {
      seen = useDisplaySettings();
      return null;
    };
    render(<Probe />, { wrapper });
    act(() => seen!.update({ density: 'compact' }));
    expect(seen!.display.density).toBe('compact');
  });
});
