// shell-quote.mjs: a word a real shell reads back as it went in, whatever is in it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { shellQuote, shellWord } from "../shell-quote.mjs";

const WORDS = {
  "the empty string": "",
  "a plain path": "plain/path-1.mjs",
  "a space": "a b",
  "a single quote": "it's",
  "a command substitution": "$(touch x)",
  "a backtick pair": "`touch x`",
  "a double quote": '"',
  "a backslash": "\\",
  "a history expansion": "!!",
  "a glob": "*",
  "a newline inside": "a\nb",
  "a leading tilde": "~/x",
};

for (const [name, quote] of Object.entries({ shellQuote, shellWord })) {
  for (const [what, word] of Object.entries(WORDS)) {
    test(`${name}: sh reads ${what} back unchanged`, () => {
      const r = spawnSync("sh", ["-c", `printf %s ${quote(word)}`], { encoding: "utf8" });
      assert.deepEqual([r.status, r.stdout, r.stderr], [0, word, ""]);
    });
  }
}

test("shellWord leaves a word of plain characters as it is and quotes the empty one; shellQuote quotes both", () => {
  assert.equal(shellWord("plain/path-1.mjs"), "plain/path-1.mjs");
  assert.equal(shellWord(""), "''");
  assert.equal(shellQuote("plain/path-1.mjs"), "'plain/path-1.mjs'");
  assert.equal(shellQuote(""), "''");
});
