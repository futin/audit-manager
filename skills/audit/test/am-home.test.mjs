// am-home.mjs: the one rule for where audit-manager keeps its files, and a caller that once had its own copy.
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { amHome } from "../am-home.mjs";
import { coverageDir } from "../evidence-package.mjs";
import { withEnv } from "./helpers.mjs";

const DEFAULT = path.join(os.homedir(), ".audit-manager");

test("amHome: AM_HOME when it is set, ~/.audit-manager when it is unset or empty", () => {
  assert.equal(amHome({}), DEFAULT);
  assert.equal(amHome({ AM_HOME: "" }), DEFAULT);
  assert.equal(amHome({ AM_HOME: "/x" }), "/x");
});

test("coverageDir: an empty home is no home, so the folder is absolute under the default one, whatever AM_HOME is", () => {
  for (const [value, home] of [["", DEFAULT], [undefined, DEFAULT], ["/y", "/y"]]) {
    withEnv({ AM_HOME: value }, () => {
      assert.equal(coverageDir(""), path.join(home, "coverage"));
      assert.equal(coverageDir(undefined), path.join(home, "coverage"));
      assert.equal(coverageDir("/x"), path.join("/x", "coverage"));
    });
  }
});
