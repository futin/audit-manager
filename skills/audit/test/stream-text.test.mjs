// `text += chunk` turns each Buffer into text on its own, so a multi-byte character whose bytes arrive in two chunks becomes U+FFFD (#379). Every listener on
// a stream's data sets an encoding on that stream, or is listed here because it reads bytes. This fails on one that does neither, naming the file and the line.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const ROOTS = ["skills", "server", "client", "shared", "bin", "test"];
const LISTENER = /([\w$.]+?)(\s*\.setEncoding\([^()]*\))?\s*\.on\(\s*["'`]data["'`]/g;

/** Listeners that keep Buffers: per file, the code and why. */
const BYTES = {
  "test/coverage-benchmark.mjs": { code: "(c) => chunks.push(c))", why: "joins the Buffers before anything is decoded" },
  "test/pg-stub.ts": { code: "(data) =>", why: "a binary protocol" },
};

/**
 * `<line>: <code>` of every data listener in `text` whose stream has no encoding set before it. Two streams of one file can have the same name, so an encoding
 * counts for one listener only: it has to stand after the previous listener of that name.
 */
function undecoded(text) {
  const after = new Map();
  return [...text.matchAll(LISTENER)]
    .filter(({ 1: stream, 2: chained, index }) => {
      const since = text.slice(after.get(stream) ?? 0, index);
      after.set(stream, index + 1);
      return !chained && !since.includes(`${stream}.setEncoding(`);
    })
    .map((m) => `${text.slice(0, m.index).split("\n").length}: ${text.slice(m.index).split("\n")[0].trim()}`);
}

const files = ROOTS.flatMap((root) => fs.readdirSync(path.join(REPO, root), { recursive: true }).map((f) => `${root}/${f.split(path.sep).join("/")}`))
  .filter((f) => /\.(?:mjs|cjs|js|ts|tsx)$/.test(f) && !f.split("/").includes("node_modules"));

// The event's name is interpolated, so the scan of this file does not see these listeners.
test("undecoded: a listener without an encoding is reported with its line; one chained to setEncoding, or whose stream has one set before it, is not", () => {
  const data = '"data"';
  assert.deepEqual(undecoded(`\nchild.stdout.on(${data}, f);`), [`2: child.stdout.on(${data}, f);`]);
  const other = `a.stdout.setEncoding("utf8");\na.stderr.on(${data}, f);`;
  assert.deepEqual(undecoded(other), [`2: a.stderr.on(${data}, f);`], "the other stream's encoding does not count");
  assert.deepEqual(undecoded(`child.stdout.setEncoding("utf8").on(${data}, f);`), []);
  assert.deepEqual(undecoded(`s.setEncoding("utf8");\ns.on(${data}, f);`), []);
  assert.deepEqual(undecoded(`s.setEncoding("utf8").on(${data}, f);\ns.on(${data}, g);`), [`2: s.on(${data}, g);`], "a second stream of the same name");
});

test("every listener on a stream's data sets an encoding or reads bytes", () => {
  for (const f of ["skills/improve/process.mjs", "test/server/agents-stub.ts"]) {
    assert.match(fs.readFileSync(path.join(REPO, f), "utf8"), new RegExp(LISTENER), `${f} no longer listens: the scan would pass by looking at nothing`);
  }
  const found = files.flatMap((f) => undecoded(fs.readFileSync(path.join(REPO, f), "utf8")).map((hit) => ({ f, hit })));
  const excused = ({ f, hit }) => f in BYTES && hit.includes(BYTES[f].code);
  for (const f of Object.keys(BYTES)) assert.ok(found.some((x) => x.f === f && excused(x)), `${f} no longer needs its exception`);
  assert.deepEqual(found.filter((x) => !excused(x)).map(({ f, hit }) => `${f}:${hit}`), [], 'call setEncoding("utf8") on the stream before it is listened to');
});
