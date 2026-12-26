import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { cachedRead } from "../read-cache.mjs";

const AT = new Date("2026-12-04T11:00:00Z");

/** A file holding `body`, and `ask()`: one cached read of it, counting in `reads` how often the file itself was read. */
function setup(body, read) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "read-cache-")), "a.json");
  fs.writeFileSync(file, body);
  fs.utimesSync(file, AT, AT);
  const map = new Map();
  const t = { file, map, reads: 0 };
  const plain = (f) => {
    const text = fs.readFileSync(f, "utf8");
    try {
      return { value: JSON.parse(text) };
    } catch {
      return { cause: "invalid JSON" };
    }
  };
  t.ask = () =>
    cachedRead(map, file, fs.statSync(file), (f) => {
      t.reads++;
      return (read ?? plain)(f, t.reads, plain);
    });
  return t;
}

const CASES = [
  {
    name: "an unchanged file is read once, and the same object comes back",
    body: '{"v":1}',
    run: (t) => {
      const first = t.ask();
      assert.deepEqual(first, { value: { v: 1 } });
      assert.equal(t.ask(), first);
      assert.equal(t.reads, 1);
    },
  },
  {
    name: "a failed read is not kept",
    body: '{"v":1}',
    read: (f, n, plain) => (n === 1 ? { cause: "EMFILE", transient: true } : plain(f)),
    run: (t) => {
      assert.deepEqual(t.ask(), { cause: "EMFILE", transient: true });
      assert.equal(t.map.size, 0);
      assert.deepEqual(t.ask(), { value: { v: 1 } });
      assert.equal(t.map.size, 1);
    },
  },
  {
    name: "invalid content is kept",
    body: "{",
    run: (t) => {
      assert.deepEqual(t.ask(), { cause: "invalid JSON" });
      assert.deepEqual(t.ask(), { cause: "invalid JSON" });
      assert.equal(t.reads, 1);
    },
  },
  {
    name: "a file replaced at the same size and mtime is read again",
    body: '{"v":1}',
    run: (t) => {
      t.ask();
      const before = fs.statSync(t.file);
      fs.writeFileSync(`${t.file}.tmp`, '{"v":2}');
      fs.utimesSync(`${t.file}.tmp`, AT, AT);
      fs.renameSync(`${t.file}.tmp`, t.file);
      const after = fs.statSync(t.file);
      assert.deepEqual([after.size, after.mtimeMs], [before.size, before.mtimeMs]);
      assert.deepEqual(t.ask(), { value: { v: 2 } });
      assert.equal(t.map.size, 1);
    },
  },
  {
    // The first answer is kept on purpose (not marked transient), so only the file's changed ctime can bring the second read.
    name: "a file whose permissions were fixed is read again",
    body: '{"v":1}',
    read: (f, n, plain) => (n === 1 ? { cause: "blocked" } : plain(f)),
    run: (t) => {
      fs.chmodSync(t.file, 0o000);
      assert.deepEqual(t.ask(), { cause: "blocked" });
      const { ctimeMs } = fs.statSync(t.file);
      // ctime moves in clock ticks: wait for one, so the change shows.
      while (Date.now() <= ctimeMs + 20);
      fs.chmodSync(t.file, 0o644);
      assert.deepEqual(t.ask(), { value: { v: 1 } });
    },
  },
];

for (const { name, body, read, run } of CASES) test(name, () => run(setup(body, read)));

// ---- one copy of the rule ----

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const HOME = "skills/audit/read-cache.mjs";

/** The source files under `skills/`, `server/src` and `bin`, tests excluded, as paths from the repo root with forward slashes. */
const sources = ["skills", "server/src", "bin"].flatMap((dir) =>
  fs
    .readdirSync(path.join(ROOT, dir), { recursive: true })
    .map((name) => `${dir}/${name.split(path.sep).join("/")}`)
    .filter((file) => /\.(mjs|cjs|js|ts)$/.test(file) && !/\/test\/|\/node_modules\/|\.test\.|\.d\.m?ts$/.test(file)),
);

const comparesIdentity = (text) => /\bmtimeMs\b/.test(text) && /\bctimeMs\b/.test(text);

test("only read-cache.mjs tells a file's versions apart by mtimeMs and ctimeMs: a second stat-keyed cache would miss the never-keep-a-failed-read rule", () => {
  assert.ok(sources.length > 50);
  for (const file of [HOME, "server/src/records/reader.ts", "bin/ci-scope.js"]) assert.ok(sources.includes(file), `${file} is scanned`);
  assert.deepEqual(sources.filter((file) => comparesIdentity(fs.readFileSync(path.join(ROOT, file), "utf8"))), [HOME]);
});
