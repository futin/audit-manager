// loop.json: the improve driver's live state under $AM_HOME/improve/<loopId>/. The contract is docs/subsystems/improve-json.md.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeAtomic } from "../audit/atomic-write.mjs";
import { BEAT_WINDOW } from "../audit/launch-record.mjs";
import { readProcess, sameProcess } from "../audit/process-identity.mjs";
import { registryFile } from "../audit/register.mjs";
import { DEFAULT_READ_PCT } from "./read-share.mjs";

export const SCHEMA = 1;
const STATUSES = ["round", "merging", "measuring", "done"];
const KINDS = ["improve", "measure"];
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The audit-manager home, resolved exactly as the registry's directory is (`AM_HOME`, else `~/.audit-manager`). */
export const amHome = (env = process.env) => path.dirname(registryFile(env));

/** A loop's state directory. */
export const loopDir = (home, loopId) => path.join(home, "improve", loopId);

/**
 * `<YYYYMMDDTHHMMSS>-<dim>-<7-char commit>`, the time in UTC; `n` of 2 or more appends `-<n>`, the id `start` takes when another clone already holds the
 * plain one in that second.
 */
export function newLoopId(date, dim, sha, n = 1) {
  const stamp = date.toISOString().slice(0, 19).replace(/[-:]/g, "");
  return `${stamp}-${dim}-${String(sha).slice(0, 7)}${n >= 2 ? `-${n}` : ""}`;
}

/** The loop's firm read threshold: the recorded `target.readPct`, or the default for a loop an older driver wrote. */
export const readPctOf = (loop) => loop?.target?.readPct ?? DEFAULT_READ_PCT;

/** Problems with a loop.json, as sentences; empty when it is valid. */
export function validateLoop(loop) {
  if (!isObject(loop)) return ["loop.json is not an object"];
  const errors = [];
  if (loop.schema !== SCHEMA) errors.push(`schema must be ${SCHEMA}, got ${loop.schema}`);
  if (typeof loop.loopId !== "string" || loop.loopId === "") errors.push("loopId is missing");
  if (loop.kind !== undefined && !KINDS.includes(loop.kind)) errors.push(`kind must be one of ${KINDS.join(", ")}`);
  if (loop.kind === "measure") {
    // A Measure loop measures a set of dimensions and has no target: `dims` takes the place of `dimension` and `target`.
    if (!Array.isArray(loop.dims) || loop.dims.length === 0 || !loop.dims.every((d) => typeof d === "string" && d !== "")) errors.push("dims must be a non-empty array of dimension names");
  } else {
    if (typeof loop.dimension !== "string" || loop.dimension === "") errors.push("dimension is missing");
    const score = loop.target?.score;
    if (!Number.isInteger(score) || score < 1 || score > 100) errors.push("target.score must be an integer from 1 to 100");
    const readPct = loop.target?.readPct;
    if (readPct !== undefined && (!Number.isInteger(readPct) || readPct < 1 || readPct > 100)) errors.push("target.readPct must be an integer from 1 to 100");
  }
  if (!STATUSES.includes(loop.status)) errors.push(`status must be one of ${STATUSES.join(", ")}`);
  if (!Array.isArray(loop.rounds)) errors.push("rounds must be an array");
  // Optional, absent from files an older driver wrote: the driver's start time and start id, the heartbeat, the stop command, the session the driver is waiting
  // on and its process group.
  if (loop.pidStart !== undefined && typeof loop.pidStart !== "string") errors.push("pidStart must be a string");
  if (loop.pidStartId !== undefined && typeof loop.pidStartId !== "string") errors.push("pidStartId must be a string");
  if (loop.beat !== undefined && typeof loop.beat !== "string") errors.push("beat must be an ISO time string");
  if (loop.stopCommand !== undefined && typeof loop.stopCommand !== "string") errors.push("stopCommand must be a string");
  if (loop.step?.session !== undefined && typeof loop.step.session !== "string") errors.push("step.session must be a string");
  // Above 1: a signal to group 1 would be `kill(-1)`, every process there is.
  const sessionPid = loop.step?.sessionPid;
  if (sessionPid !== undefined && (!Number.isInteger(sessionPid) || sessionPid <= 1)) errors.push("step.sessionPid must be an integer above 1");
  if (loop.step?.auditSession !== undefined && typeof loop.step.auditSession !== "string") errors.push("step.auditSession must be a string");
  return errors;
}

/**
 * Deletes an ending loop's step, keeping the PRs it had recorded as `lastStep` (with its repair PR's, when it had one): they are in no `rounds` entry until
 * they land, and the board links them. For readers only: a resume and the driver never read it. Every writer that ends a loop goes through here, once
 * `loop.reason` is set: a step that ended while opening a PR (`opening`) may have left one on GitHub whose number nobody saved, so the reason gets its branch.
 * Only the ending step is looked at. An earlier round's repair PR is in no `rounds` entry and is not mentioned here either: that round ended, so it had merged.
 */
export function closeStep(loop) {
  const { prs, repair } = loop.step ?? {};
  const opening = repair?.opening ?? loop.step?.opening;
  if (opening) loop.reason += `; a PR from branch ${opening} may have been opened without its number being saved: look for it on GitHub`;
  if (prs?.audit || prs?.fix) {
    loop.lastStep = { prs: { audit: prs.audit ?? null, fix: prs.fix ?? null }, ...(repair ? { repair: { prs: repair.prs } } : {}) };
  }
  delete loop.step;
}

/** Writes `<dir>/loop.json` whole or not at all. */
export function writeLoop(dir, loop) {
  writeAtomic(path.join(dir, "loop.json"), `${JSON.stringify(loop, null, 2)}\n`);
}

/**
 * Creates `<dir>/loop.json` only when none is there: the temp file is hard-linked to `loop.json`, which fails with EEXIST instead of replacing a loop another
 * `start` or `measure` already made, then removed. `{ created: true }`, or `{ created: false }` when a loop.json already existed (left untouched); other errors throw.
 */
export function createLoop(dir, loop) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "loop.json");
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(loop, null, 2)}\n`);
    fs.linkSync(tmp, file);
    return { created: true };
  } catch (e) {
    if (e?.code === "EEXIST") return { created: false };
    throw e;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** The loop in `dir`: `{ loop }`, or `{ error }` (one line) when it is missing, unparseable, of another schema or invalid. Never throws. */
export function readLoop(dir) {
  const file = path.join(dir, "loop.json");
  let loop;
  try {
    loop = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return { error: `${file}: ${String(e.message).split("\n")[0]}` };
  }
  const errors = validateLoop(loop);
  return errors.length ? { error: `${file}: ${errors[0]}` } : { loop };
}

/**
 * Makes `pid` the loop's driver, with the start time `ps` gives it as `pidStart` and, where the system has one, its `startId` as `pidStartId`. A dead driver's
 * values never stay beside a new pid: when `ps` cannot say, both fields go and isRunning falls back to the beat.
 */
export function setDriver(loop, pid, readProc = readProcess) {
  loop.pid = pid;
  delete loop.pidStart;
  delete loop.pidStartId;
  try {
    const proc = readProc(pid);
    if (proc?.lstart) loop.pidStart = proc.lstart;
    if (proc?.startId) loop.pidStartId = proc.startId;
  } catch {
    /* ps failed */
  }
  return loop;
}

/**
 * Running: no `outcome` and the recorded pid is alive and still the driver. A pid the OS will not let us signal (EPERM) still exists. The OS reuses pids, so a
 * live one counts only when it is the recorded process: `pidStartId` decides, which a clock step does not move, and an older file with `pidStart` alone goes by
 * that date, else by its last beat (sameProcess). When `ps` fails, the signal decides. A loop.json without `pidStart` needs a beat (else a `startedAt`) within
 * BEAT_WINDOW instead, past which the board calls the loop lost.
 */
export function isRunning(loop, { kill = process.kill, readProc = readProcess, now = Date.now } = {}) {
  if (loop.outcome || !Number.isInteger(loop.pid)) return false;
  try {
    kill(loop.pid, 0);
  } catch (e) {
    if (e?.code !== "EPERM") return false;
  }
  if (loop.pidStart === undefined) return now() - Date.parse(loop.beat ?? loop.startedAt) <= BEAT_WINDOW;
  try {
    return sameProcess({ lstart: loop.pidStart, startId: loop.pidStartId }, readProc(loop.pid), loop.beat ?? loop.startedAt);
  } catch {
    return true;
  }
}

/** Loops of `repo` (and `dim` when given) under `<home>/improve/*`, newest `startedAt` first; unreadable entries are skipped. */
export function findLoops(home, repo, dim) {
  const root = path.join(home, "improve");
  let names;
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const dir = path.join(root, name);
    const read = readLoop(dir);
    if (read.error || read.loop.repo !== repo || (dim !== undefined && read.loop.dimension !== dim)) continue;
    out.push({ dir, loop: read.loop });
  }
  return out.sort((a, b) => String(b.loop.startedAt).localeCompare(String(a.loop.startedAt)));
}
