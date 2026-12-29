// Machine codes on the API's error bodies (`{ message, code }`): the client branches on the code, never on the message text the user reads.

export const ERROR_CODES = {
  noSuchRepo: 'no-such-repo',
  registryUnreadable: 'registry-unreadable',
  noSuchRun: 'no-such-run',
  recordsUnreadable: 'records-unreadable',
  reportMissing: 'report-missing',
  reportUnreadable: 'report-unreadable',
  // 409s of the launch route.
  runLive: 'run-live',
  agentsDown: 'agents-down',
  desktopUnavailable: 'desktop-unavailable',
  projectUnknown: 'project-unknown',
  permissionCeiling: 'permission-ceiling',
  // The routes that need the database.
  dbNotConfigured: 'not-configured',
  dbUnavailable: 'unavailable',
  dbUnsupportedSchema: 'unsupported-schema',
  dbBusy: 'busy',
  // The coverage routes.
  rangeTooLarge: 'range-too-large',
  noSuchFile: 'no-such-file',
  badFilter: 'invalid-filter'
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
