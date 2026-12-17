#!/usr/bin/env node
/**
 * The CLIs' registry lock wait under `env`: `AM_REGISTRY_LOCK_WAIT_MS` when it is a whole number of milliseconds (a test hook, so a held-lock case does
 * not wait 12 s), else `CLI_LOCK_WAIT_MS`.
 * @param {Record<string, string | undefined>} env
 * @returns {number}
 */
export function cliLockWait(env: Record<string, string | undefined>): number;
/**
 * `<AM_HOME or ~/.audit-manager>/registry.json`.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function registryFile(env?: Record<string, string | undefined>): string;
/**
 * The registry at `file`, `{ registry }`, or `{ unreadable: <cause> }`. A missing file is an empty registry.
 * @param {string} file
 * @returns {{ registry: Registry } | { unreadable: string }}
 */
export function readRegistry(file: string): {
    registry: Registry;
} | {
    unreadable: string;
};
/**
 * Display name: the folder's basename, with the scope appended for a scoped entry (the root is `path` minus its trailing `/<scope>`).
 * @param {string} p
 * @param {string} scope
 * @returns {string}
 */
export function entryName(p: string, scope: string): string;
/**
 * A new registry with `path` registered or refreshed; later duplicates of the same path are dropped.
 * @param {Registry} registry
 * @param {{ path: string, scope: string }} entry
 * @param {Date} now
 * @returns {Registry}
 */
export function upsertEntry(registry: Registry, { path: p, scope }: {
    path: string;
    scope: string;
}, now: Date): Registry;
/**
 * A new registry without any entry for `path`, and whether one was dropped.
 * @param {Registry} registry
 * @param {string} p
 * @returns {{ registry: Registry, removed: boolean }}
 */
export function removeEntry(registry: Registry, p: string): {
    registry: Registry;
    removed: boolean;
};
/**
 * Atomic write: temp file in the same directory, then rename. Throws on failure.
 * @param {string} file
 * @param {Registry} registry
 * @returns {void}
 */
export function saveRegistry(file: string, registry: Registry): void;
/**
 * Reads the registry at `file`, calls `change` on it and saves what it returns, all under `<file>.lock` (`file-lock.mjs`), so register.mjs, import-legacy
 * and the board (separate processes) never interleave a read-modify-write and lose each other's entry. `change` returning null writes nothing. Answers
 * `{ registry, changed }` (the registry now on disk), `{ unreadable }`, or `{ locked: true }` when another writer held the lock for `waitMs` (2 s); a
 * failed save throws. Waits synchronously, for the CLIs; the board uses `updateRegistryAsync`.
 * @param {string} file
 * @param {(registry: Registry) => Registry | null} change
 * @param {{ waitMs?: number, mkdir?: boolean }} [opts]
 * @returns {RegistryUpdate}
 */
export function updateRegistry(file: string, change: (registry: Registry) => Registry | null, { waitMs, mkdir }?: {
    waitMs?: number;
    mkdir?: boolean;
}): RegistryUpdate;
/**
 * `updateRegistry` waiting on a timer, so the board's event loop keeps serving while another process holds the lock.
 * @param {string} file
 * @param {(registry: Registry) => Registry | null} change
 * @param {{ waitMs?: number, mkdir?: boolean }} [opts]
 * @returns {Promise<RegistryUpdate>}
 */
export function updateRegistryAsync(file: string, change: (registry: Registry) => Registry | null, { waitMs, mkdir }?: {
    waitMs?: number;
    mkdir?: boolean;
}): Promise<RegistryUpdate>;
/**
 * Runs the CLI. Always returns 0; every problem is a stderr warning.
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 */
export function main(argv: string[], env?: Record<string, string | undefined>): number;
/** @typedef {{ path: string, scope: string, name: string, registeredAt: string, updatedAt: string }} Entry */
/** @typedef {{ schema: number, repos: Entry[] }} Registry */
export const SCHEMA: 1;
/** The CLIs' wait for the registry lock: past its stale limit (10 s), so a lock left by a crashed writer is reclaimed instead of losing the entry. */
export const CLI_LOCK_WAIT_MS: 12000;
export type RegistryUpdate = {
    registry: Registry;
    changed: boolean;
} | {
    unreadable: string;
} | {
    locked: true;
};
export type Entry = {
    path: string;
    scope: string;
    name: string;
    registeredAt: string;
    updatedAt: string;
};
export type Registry = {
    schema: number;
    repos: Entry[];
};
