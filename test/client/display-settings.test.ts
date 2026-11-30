/** @jest-environment jsdom */
import { DEFAULT_DISPLAY, STORAGE_KEY, THEMES, clampDisplay, loadDisplay, saveDisplay } from '../../client/src/lib/displaySettings';

describe('display settings', () => {
  afterEach(() => jest.restoreAllMocks());

  it('has the five themes in order', () => {
    expect(THEMES.map((t) => t.id)).toEqual(['daylight', 'midnight', 'graphite', 'amber', 'nightshift']);
  });

  it('clamps unknown values per field to the default', () => {
    expect(clampDisplay({ theme: 'bogus', density: 'compact', fontScale: 95 })).toEqual({
      theme: 'daylight',
      density: 'compact',
      fontScale: 100,
      contentWidth: 'fixed'
    });
    expect(clampDisplay(null)).toEqual(DEFAULT_DISPLAY);
    expect(clampDisplay({ fontScale: 120, contentWidth: 'full', theme: 'amber' })).toMatchObject({ fontScale: 120, contentWidth: 'full', theme: 'amber' });
  });

  it('uses the audit-manager key and round-trips', () => {
    expect(STORAGE_KEY).toBe('audit-manager.settings');
    saveDisplay({ ...DEFAULT_DISPLAY, theme: 'graphite' });
    expect(loadDisplay().theme).toBe('graphite');
    localStorage.clear();
  });

  it('returns the defaults from a throwing localStorage, and save does not throw', () => {
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(loadDisplay()).toEqual(DEFAULT_DISPLAY);
    expect(() => saveDisplay(DEFAULT_DISPLAY)).not.toThrow();
  });
});
