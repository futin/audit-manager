// Machine codes on the API's 404 bodies (`{ message, code }`): the client branches on the code, never on the message text the user reads.

export const ERROR_CODES = { noSuchRepo: 'no-such-repo', noSuchRun: 'no-such-run', reportMissing: 'report-missing' } as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
