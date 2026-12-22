# fixture-tools

Recorded tool output and fake executables for the `deadCode` and docs-pass census tests. No test runs a real knip or jscpd.

- `fake-tool.mjs` — stand-in for both tools, reached through a symlink named `knip` or `jscpd` (`fakeBin` in `../helpers.mjs`); driven by
  `FAKE_KNIP_*` / `FAKE_JSCPD_*` env vars (see its header).
- `fake-git.mjs` — stand-in for git in the docs-pass budget tests, reached through a symlink named `git` (`fakeGitPathEnv` in `../helpers.mjs`):
  logs and delays `git log -1` calls (`FAKE_GIT_LOG`, `FAKE_GIT_SLEEP_MS`), then runs the real git (`FAKE_GIT_REAL`).
- `knip-sample.json` — knip 5.88.1, `knip --reporter json --no-progress --no-exit-code`, run 2026-11-27 in a synthetic repo outside any git
  checkout: `package.json` (main `src/index.ts`, dependency `left-pad`, devDependency `is-odd`, not installed), `src/index.ts` importing `./used.ts`
  and `lodash`, `src/used.ts` exporting `used`, `unusedFn` and type `UnusedT`, `src/orphan.ts` exporting one constant. Unedited.
- `knip-fixture.json` — same command and version, run in a copy of `../fixture` outside the repo. Unedited.
- `jscpd-sample.json` — jscpd 4.3.0, `jscpd . --reporters json --silent --format javascript,jsx,typescript,tsx --max-lines 100000 --max-size 1mb`, run
  2026-11-27 in a synthetic repo outside any git checkout: `src/a.ts`, `src/b.ts`, `src/c.ts` each holding the same 22-line function body (renamed per
  file), `src/d.ts` and `src/e.ts` sharing a different 42-line block. Edited after recording, keeping every shape jscpd wrote: each `fragment` set to `""`;
  `lines` 42 → 30 (`src/d.ts`↔`src/e.ts`) and 22 → 12 on the other two; the third duplicate's `firstFile.name` `src/a.ts` → `./src/a.ts` (exercises
  the leading-`./` strip); `statistics.total.percentage` 55.33 → 12.345 (exercises rounding). `start`/`end` left as recorded.
- `knip-types-off.json` — knip 5.88.1, same command, run 2026-11-27 in a copy of the `knip-sample.json` repo with `knip.json` =
  `{"rules":{"types":"off"}}`: every issue row lacks the `types` key (knip omits disabled categories). Unedited.

`fake-pnpm.mjs` stands in for pnpm in `dependencies.test.mjs`, named by `AUDIT_PNPM_BIN`. It takes its behaviour per command and per attempt from the JSON in
`FAKE_PNPM` and records every start and end in `FAKE_PNPM_RECORD`.
