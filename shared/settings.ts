// Board settings values and defaults, shared by the server (validation) and the client (controls, fallbacks): no Node imports.

/** The allowed values of each board setting, in the order the controls list them. `BoardSettings` (`shared/types.ts`) is derived from these lists. */
export const BOARD_SETTING_VALUES = {
  staleDays: [7, 14, 30, 60],
  firmReadPct: [60, 70, 80, 90, 100],
  overviewSort: ['worst', 'newest', 'name'],
  trendsRange: ['last5', 'last10', 'last30d', 'all']
} as const;

/** What a field reads as when nothing valid is stored for it, and every field before the settings have loaded. */
export const DEFAULT_BOARD_SETTINGS = { staleDays: 14, firmReadPct: 80, overviewSort: 'worst', trendsRange: 'last5' } as const satisfies {
  [K in keyof typeof BOARD_SETTING_VALUES]: (typeof BOARD_SETTING_VALUES)[K][number];
};

/** The response header of `/api/settings` saying whether the body is the stored settings or the defaults. */
export const SETTINGS_SOURCE_HEADER = 'X-Settings-Source';
export type SettingsSource = 'database' | 'defaults';
