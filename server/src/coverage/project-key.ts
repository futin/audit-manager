import { createHash } from 'node:crypto';

/** skills/audit/evidence-package.mjs `projectKey`, which the server does not load: the tests seed through it. */
export const projectKeyOf = (repo: string, scope: string) => createHash('sha256').update(JSON.stringify([repo, scope])).digest('hex');
