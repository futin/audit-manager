import { homedir } from 'node:os';
import { join } from 'node:path';

/** `AM_HOME` or `~/.audit-manager`. Read per call, never cached: the e2e suites point it at a fresh folder per test. */
export function amHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.AM_HOME || join(homedir(), '.audit-manager');
}

/** `AM_PROJECTS_ROOT` or `~/Documents/custom-projects`: the folder the board reads registered repos from, read-only. */
export function projectsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.AM_PROJECTS_ROOT || join(homedir(), 'Documents', 'custom-projects');
}
