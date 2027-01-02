# audit-manager

- `skills/audit/`, `skills/docs-sync/`, `skills/tests-sync/`, `skills/fe-arch/`, `skills/improve/` and `skills/recurring/` scripts are zero-dependency
  Node ESM (built-ins only), and so is anything any of them runs. App dependencies (server, client, shared, bin) live in the root `package.json`;
  nothing under `skills/` may import them.
- Tests: `pnpm test` runs both suites — `node --test` over `skills/audit/test/*.test.mjs` (fixture repos built in tmpdirs via
  `skills/audit/test/helpers.mjs`), `skills/docs-sync/tools/*.test.mjs`, `skills/tests-sync/test/*.test.mjs`, `skills/fe-arch/test/*.test.mjs`,
  `skills/improve/test/*.test.mjs` and `skills/recurring/test/*.test.mjs`, and
  Jest for `server/`, `client/` and `bin/`.
- Every CLI (skill and `bin/`) guards its main with `isMain(import.meta.url)` from `skills/audit/cli.mjs`, which resolves `process.argv[1]` through
  `fs.realpathSync`: the skill is reached through a symlink. CLIs that take flags, in `bin/` too, parse them with that file's strict `parseCli`, except
  `register.mjs` and `import-legacy.mjs`, which keep `node:util` `parseArgs` (they reject positionals; import-legacy prints the parse error), and
  `skills/docs-sync/tools/provenance.mjs`, the exception to both halves: it keeps its own entry guard (which compares real paths, as `isMain` does)
  and its own hand-rolled flag parsing.
- Authored prose (comments, docs) wraps at 160 columns; commit bodies at 72.
- `skills/audit/references/dimensions.md` is the auditors' contract — change it only with a spec.
- Docs: `README.md` (what it is, install, run); `docs/workflows/ci.md` (CI, releases); the cross-process formats
  `docs/subsystems/{run,improve,coverage}-json.md`; mocks in `docs/design/mockups/`. Everything else is read from the code.
  Kept in sync by `/docs-sync` against `docs/.docs-sync.yml`.
- Folders: `server/` Nest API, `client/` React/Vite board, `shared/` types + theme, `agents/` plugin agents (`auditor.md`), `bin/` CLIs (`plugin-sync.js`,
  `tailnet.js`, `ci-scope.js`; ESM via `bin/package.json`), `test/` Jest suites for all of them.
- Ports: web 5179, API 4323 (both fixed inside the stack; host side moves with `AM_WEB_PORT` / `AM_API_PORT`, bound to `127.0.0.1`).
- Database: one PostgreSQL (the `db` service), one schema per subsystem (`evidence`, `board`), each versioned with forward-only migrations through
  `server/src/db/`. The server is its only client and nothing under `skills/` opens it; deep runs stage packages under `AM_HOME/coverage/pending/`. Server
  tests use PGlite; `test/coverage-ingest-smoke.mjs` is the by-hand Docker check.
- The board never writes into an audited repo: it reads the registry (`~/.audit-manager`, `AM_HOME`) and each repo's `audits/` folder, looks whether the git
  root has `.tests-sync/plan.json` and `docs/.docs-sync.yml` (`shared/plans.ts`), reads a covered file from git at the audited commit, and
  compose mounts the projects tree read-only.
- CI and releases are release-kit callers (`.github/workflows/`, `docs/workflows/ci.md`): PR titles are Conventional Commits, and `feat`/`fix`/`perf`
  PRs need a `## What's new` section. release-kit's `main-pr-only` ruleset makes `main` PR-only and requires the three `ci / …` checks
  (`docs/workflows/ci.md` §Enforced); `tests-sync / check` is not required, so read it before merging.
- **CI is the full-suite gate — never re-run the whole `pnpm test` locally just before a push.** Push and let CI run it; locally run only the suites the
  change (or a merge of `main`) touched. A docs-, audits- or skills-only PR gets a scoped run picked by `bin/ci-scope.js`; every code PR, every skills PR
  that changes a script the app uses, directly or through imports, and every push to `main` still runs everything (`docs/workflows/ci.md` §Scoped checks).
- Build every PR body from `.github/pull_request_template.md` and keep its `## What's new` and `## Verification` sections: `gh pr create --body`
  never loads the template, and `ci / pr-title` fails a `feat`/`fix`/`perf` PR whose `## What's new` is missing or empty.
- `tests-sync / check` runs in measure mode: it runs the plan's suites on the PR (none when the PR touches no plan source, test, config file or the
  plan), so no PR re-stamps `.tests-sync/snapshot.json` (refresh it with
  `/tests-sync` when wanted; a conflict on it is resolved by re-stamping, never by hand). The plan's `skill` and `app` suites mirror `package.json`
  `test:skill` / `test:app` — change them together. Details: `docs/workflows/ci.md`.

<!-- docs-sync:
  sources:
    - package.json
    - skills/audit/cli.mjs
    - bin/package.json
    - docker-compose.yml
    - .github/
  kind: index
  verified: 117a3ee60fa68d65bc2a86bdd4c73a088e4b945f
-->
