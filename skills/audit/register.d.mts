#!/usr/bin/env node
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
 * Runs the CLI. Always returns 0; every problem is a stderr warning.
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 */
export function main(argv: string[], env?: Record<string, string | undefined>): number;
/** @typedef {{ path: string, scope: string, name: string, registeredAt: string, updatedAt: string }} Entry */
/** @typedef {{ schema: number, repos: Entry[] }} Registry */
export const SCHEMA: 1;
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
