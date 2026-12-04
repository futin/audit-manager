// Machine codes on the API's error bodies (`{ message, code }`): the client branches on the code, never on the message text the user reads.

export const ERROR_CODES = {
  noSuchRepo: 'no-such-repo',
  noSuchRun: 'no-such-run',
  reportMissing: 'report-missing',
  // 409s of the launch route (docs/superpowers/specs/2026-12-04-board-run-design.md §5).
  runLive: 'run-live',
  agentsDown: 'agents-down',
  desktopUnavailable: 'desktop-unavailable',
  projectUnknown: 'project-unknown',
  permissionCeiling: 'permission-ceiling'
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
