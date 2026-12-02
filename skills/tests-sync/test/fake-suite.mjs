// Test-only stand-in for a coverage suite: `fake-suite.mjs <lcov-src> <dest> [exitCode]` copies <lcov-src> to <dest> and exits with exitCode (default 0).
// `-` as <lcov-src> writes nothing; `empty` writes an empty file. Zero dependencies.
import fs from "node:fs";

const [src, dest, code = "0"] = process.argv.slice(2);
if (src === "empty") fs.writeFileSync(dest, "");
else if (src !== "-") fs.copyFileSync(src, dest);
process.exit(Number(code));
