// loop.mjs edges the driver tests leave open: how a failed spawn reads, and sessionEnd on malformed or partial stream lines.
import { test } from "node:test";
import assert from "node:assert/strict";
import { killSessions, makeAsyncRunner, makeRunner, sessionEnd } from "../loop.mjs";

const resultLine = (o = {}) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", ...o });

test("makeRunner: a binary that does not exist is status 1 with the spawn error as stderr", () => {
  const r = makeRunner(5_000)("/no/such/binary", []);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /ENOENT/);
});

test("makeAsyncRunner: a binary that does not exist is status 1 with the spawn error as stderr", async () => {
  const r = await makeAsyncRunner(5_000)("/no/such/binary", []);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ENOENT/);
});

test("makeAsyncRunner: a spawn that throws at once (a NUL byte in the command) is status 1 with the reason, not a rejection", async () => {
  const r = await makeAsyncRunner(5_000)("bad\0cmd", []);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /null bytes|must be a string without null/i);
});

test("killSessions stops a running call's process group: the call resolves failed well before its own timeout", async () => {
  const run = makeAsyncRunner(60_000, { graceMs: 100 });
  const pending = run(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
  await new Promise((r) => setTimeout(r, 300));
  const started = Date.now();
  killSessions({ graceMs: 100 });
  const r = await pending;
  assert.notEqual(r.status, 0);
  assert.ok(Date.now() - started < 10_000, "the call was killed, not left to time out");
});

test("sessionEnd: a marked line that is not JSON is skipped and the valid result after it is used", () => {
  const text = `{"type":"result" broken\n${resultLine({ result: "later" })}\n`;
  assert.equal(sessionEnd(text)?.text, "later");
});

for (const [name, fields, expected] of [
  ["an integer status is kept", { api_error_status: 429 }, 429],
  ["a string status is not an integer: null", { api_error_status: "429" }, null],
  ["a fractional status is not an integer: null", { api_error_status: 429.5 }, null],
]) {
  test(`sessionEnd: ${name}`, () => {
    assert.equal(sessionEnd(resultLine(fields)).apiErrorStatus, expected);
  });
}

test("sessionEnd: a non-string result is an empty text and a non-string api_error is null", () => {
  assert.deepEqual(sessionEnd(resultLine({ result: 5, api_error: 7 })), {
    isError: false, apiError: null, apiErrorStatus: null, text: "", resetsAt: null, limitType: null,
  });
});
