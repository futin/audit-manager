# fixture-tools

Recorded tool output and a fake executable for the `deadCode` census tests. No test runs a real knip or jscpd.

- `fake-tool.mjs` — stand-in for both tools, reached through a symlink named `knip` or `jscpd` (`fakeBin` in `../helpers.mjs`); driven by
  `FAKE_KNIP_*` / `FAKE_JSCPD_*` env vars (see its header).
- `knip-sample.json` — knip 5.88.1, `knip --reporter json --no-progress --no-exit-code`, run 2026-11-27 in a synthetic repo outside any git
  checkout: `package.json` (main `src/index.ts`, dependency `left-pad`, devDependency `is-odd`, not installed), `src/index.ts` importing `./used.ts`
  and `lodash`, `src/used.ts` exporting `used`, `unusedFn` and type `UnusedT`, `src/orphan.ts` exporting one constant. Unedited.
- `knip-fixture.json` — same command and version, run in a copy of `../fixture` outside the repo. Unedited.
