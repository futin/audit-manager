# /audit Skill Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the `/audit` skill: deterministic repo census + per-dimension auditor fan-out + verified, severity-ranked report file.

**Architecture:** Zero-dep `census.mjs` gathers repo facts as one JSON object; SKILL.md instructs the session to recon from that JSON, fan out one read-only subagent per applicable dimension, skeptic-verify Critical/Important findings, and write `audits/YYYY-MM-DD-audit.md` plus a terse chat verdict.

**Tech Stack:** Node built-ins only (`node:fs`, `node:path`, `node:child_process`, `node:test`, `node:assert`). ESM `.mjs`. Markdown skill files.

**Spec:** [DESIGN.md](DESIGN.md) — read it first; this plan argues from it.

## Global Constraints

- Zero runtime dependencies. Node built-ins only. ESM (`.mjs`).
- All files live under `~/.claude/skills/audit/`. Nothing outside it.
- census.mjs is fail-open: a section that throws becomes `errors.<section> = "<msg>"`; the rest still print. Exit non-zero ONLY when the repo path does not exist.
- Content scans skip files > 1 MB (still counted in `inventory.fileCount`, tallied in `inventory.skippedForSize`).
- Walk skip list: `.git`, `node_modules`, `dist`, `build`, `vendor`, `coverage`, `.next`, `.venv`, `target`, lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `Cargo.lock`, `poetry.lock`), binary extensions (images, fonts, archives, media, `.pdf`, `.wasm`, `.map`).
- File source: `git ls-files -z` when the path is a git work tree; recursive fs walk (dotfiles included, skip list applied) otherwise.
- **Plans-specify-behaviour rule is in force:** this plan gives signatures, schemas, and exact expected values. Write the code yourself; if a specified value looks wrong, stop and say so instead of transcribing.
- Tests: `node --test test/census.test.mjs` from `~/.claude/skills/audit/`. Test helpers copy `test/fixture/` into a fresh `fs.mkdtempSync(path.join(os.tmpdir(), "audit-"))` dir per test — never run census against the fixture in place, never write inside the skills repo (ad-hoc writes from tests must land in the tmpdir).
- Commits: in the `~/.claude/skills` git repo, Conventional Commits, one per task.

## census.mjs output schema (contract for every task)

Historical: this is the schema the first build targeted. The census has grown since (`db.dataFiles`, `deadCode`, `loc`, `scope`); the current output
contract is the census table in `skills/audit/SKILL.md` §1.

```
{
  repo: "/abs/path", generatedAt: "<ISO>", git: boolean,
  inventory: { fileCount, locByLang: {"<ext>": lines}, biggestFiles: [{path, loc}] /*≤20, desc by loc*/, skippedForSize },
  boundary:  { feDirs: [], beDirs: [], sharedTypeFiles: [], crossImports: [{from, to}] /*≤50*/, crossImportCount },
  db:        { deps: [], schemaPaths: [], sqlFiles: [], queryHits: [{path, count}] },
  tests:     { testFileCount, sourceFileCount, runners: [], testDirs: [], zeroTestDirs: [] },
  docs:      { docs: [{path, links, deadLinks: [], staleAgainst: []}] },
  security:  { envFiles: [], lockfile: boolean, manifestAgeDays: number|null,
               grepHits: {"eval(": [{path,count}], "child_process": [], "exec(": [],
                          "dangerouslySetInnerHTML": [], "pickle.loads": [], "yaml.load(": []} },
  meta:      { churnTop: [{path, commits}] /*≤20*/, entryPoints: [], priorAudits: [],
               workspaces: {type: null|"pnpm"|"lerna"|"cargo"|"go", packages: []} },
  errors:    { "<section>": "<message>" }   // present only when a section threw
}
```

All paths in the JSON are repo-relative POSIX. CLI: `node census.mjs [repoPath]` (default `.`).

---

### Task 1: Fixture, walker, inventory section, CLI contract

**Files:**
- Create: `test/fixture/` (exact contents below)
- Create: `census.mjs` (main + walker + `inventory` + fail-open harness)
- Create: `test/census.test.mjs` (helper + Task-1 cases)

**Interfaces:**
- Consumes: nothing.
- Produces: `runCensus(repoPath) -> census object` (exported for tests) and the CLI wrapper; test helper `makeTmpRepo({git = false, mutate} = {}) -> {dir}` which copies the fixture into a tmpdir, applies `mutate(dir)` if given, and `git init && git add -A && git commit` (with `-c user.name=t -c user.email=t@t`) when `git: true`. Section functions each run inside a try/catch that records `errors.<name>` on throw.

**Fixture contents (12 files — create verbatim, keep each ≤ 15 lines):**

| Path | Must contain |
|---|---|
| `package.json` | `{"name":"fixture","private":true}` |
| `pnpm-workspace.yaml` | `packages:` list with `client`, `server` |
| `client/package.json` | dependency `react` |
| `client/src/App.tsx` | an import of `../../shared/types` and one `dangerouslySetInnerHTML` usage |
| `server/package.json` | dependency `pg`, `"main": "index.ts"` |
| `server/index.ts` | an import of `../shared/types.js`, one backtick string containing `SELECT id FROM users`, one `eval(` call |
| `server/index.test.ts` | one trivial `node:test` test |
| `server/db/schema.sql` | one `CREATE TABLE users` statement |
| `shared/types.ts` | one exported interface |
| `README.md` | two relative links: `[types](shared/types.ts)` and `[gone](docs/missing.md)` |
| `.env` | `SECRET=placeholder` |
| `vitest.config.ts` | minimal `export default {}` |

- [ ] **Step 1: Write failing tests** — cases, all against `makeTmpRepo()` (non-git):
  1. `inventory.fileCount === 12`.
  2. `inventory.locByLang` has keys `ts` and `tsx`; `locByLang.tsx ≥ 1`.
  3. `biggestFiles[0].loc ≥ biggestFiles.at(-1).loc` and length ≤ 20.
  4. Oversize skip: mutate — write a 1.1 MB `big.txt`; expect `fileCount === 13`, `skippedForSize === 1`, and no `txt` key in `locByLang`.
  5. Skip list: mutate — add `node_modules/x/y.js`; expect `fileCount === 12` (fresh tmpdir per case; the walker never enters `node_modules`).
  6. CLI contract: spawn `node census.mjs <tmpdir>` → exit 0, stdout parses as JSON with `repo` and `generatedAt`; spawn against `<tmpdir>/nope` → exit 1.
  7. Fail-open on unreadable file: mutate — `chmod 000` one file; run exits 0, JSON still has `inventory` (file skipped or error-tallied, but no crash).
- [ ] **Step 2: Run tests, verify all fail** (`node --test test/census.test.mjs`; expected: every case fails — census.mjs missing/empty).
- [ ] **Step 3: Implement** walker (git/fs dual source), skip rules, size cap, LOC-by-extension, `inventory`, per-section try/catch harness, CLI entry (`import.meta.url` main check).
- [ ] **Step 4: Run tests, verify all pass.**
- [ ] **Step 5: Commit** `feat(audit): census walker + inventory + CLI contract`.

---

### Task 2: boundary + db sections

**Files:**
- Modify: `census.mjs` (add `boundary`, `db`)
- Modify: `test/census.test.mjs` (add cases)

**Interfaces:**
- Consumes: walker's file list `[{path, abs, size}]` from Task 1.
- Produces: `boundary` and `db` schema sections exactly as in the contract block.

Heuristics to implement (from spec):
- FE root: depth-1 dir whose name matches `client|frontend|web|ui|app` OR whose `package.json` deps include `react|vue|svelte|angular`. BE root: `server|backend|api|srv` OR deps include `express|fastify|@nestjs/core|koa|hapi`.
- Shared-type files: files under a depth-1 dir named `shared|common|types` whose source exports a type/interface, plus any `*.d.ts` outside FE/BE roots.
- Cross-import: a relative `import`/`require` specifier in a file under root A that resolves (with `.ts/.tsx/.js/.mjs/index.*` resolution) to a file under a different depth-1 root B.
- db deps list (match in any `package.json`/`requirements*.txt`/`pyproject.toml`/`go.mod`/`Cargo.toml`): `prisma, mongoose, typeorm, knex, pg, mysql2, sequelize, drizzle-orm, sqlalchemy, gorm, diesel, mongodb, redis`.
- schemaPaths: files matching `schema.(sql|prisma)`, dirs named `migrations`; sqlFiles: all `*.sql`.
- queryHits: per-file counts of `/SELECT\s.+\sFROM\s/i`, `/\.aggregate\(/`, `/\.find\(\{/` in non-test source files.

- [ ] **Step 1: Write failing tests** — cases (non-git tmp repo):
  1. `boundary.feDirs` includes `client`; `beDirs` includes `server`.
  2. `sharedTypeFiles` includes `shared/types.ts`.
  3. `crossImports` contains `{from:"server/index.ts", to:"shared/types.ts"}` AND `{from:"client/src/App.tsx", to:"shared/types.ts"}`; `crossImportCount ≥ 2`.
  4. `db.deps` includes `pg` and excludes `react`.
  5. `db.schemaPaths` includes `server/db/schema.sql`; `db.sqlFiles` includes it too.
  6. `db.queryHits` has an entry `path === "server/index.ts"` with `count ≥ 1`; no entry for `server/index.test.ts`.
- [ ] **Step 2: Run tests, verify new cases fail.**
- [ ] **Step 3: Implement both sections.**
- [ ] **Step 4: Run full suite, verify pass (Task-1 cases still green).**
- [ ] **Step 5: Commit** `feat(audit): census boundary + db sections`.

---

### Task 3: tests + docs sections

**Files:**
- Modify: `census.mjs` (add `tests`, `docs`)
- Modify: `test/census.test.mjs`

**Interfaces:**
- Consumes: walker file list.
- Produces: `tests` and `docs` schema sections.

Heuristics:
- Test files: `*.test.*`, `*.spec.*`, or code files under `__tests__|test|tests` dirs — never anything under a fixture dir (`fixture(s)`, `fixture(s)-*`, `__fixtures__`, `testdata`, `__snapshots__`). Source files: code extensions, not config (`*.config.*`), and nothing under a test dir (fixture sources included).
- Runners: presence of `vitest|jest|playwright|mocha` config file or dep → name; `pytest.ini|conftest.py` → `pytest`; `go.mod` + `*_test.go` → `go`.
- zeroTestDirs: depth-1 dirs containing ≥ 1 source file and 0 test files, counting both files beneath the dir and files under a root `test|tests|__tests__/<dir>/` mirror.
- docs: `README*` anywhere + everything under a `docs/` dir, markdown only. Per doc: extract relative link targets from `[..](..)` (strip `#anchor`, skip `http`), `deadLinks` = targets that don't exist; `staleAgainst` = existing linked paths whose mtime > doc mtime.

- [ ] **Step 1: Write failing tests** — cases:
  1. `tests.testFileCount === 1`; `sourceFileCount ≥ 4`.
  2. `runners` includes `vitest`.
  3. `zeroTestDirs` includes `client` and `shared`, excludes `server`.
  4. README doc entry: `links === 2`, `deadLinks` deep-equals `["docs/missing.md"]`.
  5. Staleness (deterministic via `fs.utimesSync`): mutate — set README mtime to 2020-01-01 and `shared/types.ts` mtime to now; expect README's `staleAgainst` to include `shared/types.ts`. Mirror case: set README mtime to now, types to 2020 → `staleAgainst` empty.
- [ ] **Step 2: Run tests, verify new cases fail.**
- [ ] **Step 3: Implement both sections.**
- [ ] **Step 4: Run full suite, verify pass.**
- [ ] **Step 5: Commit** `feat(audit): census tests + docs sections`.

---

### Task 4: security + meta sections

**Files:**
- Modify: `census.mjs` (add `security`, `meta`)
- Modify: `test/census.test.mjs`

**Interfaces:**
- Consumes: walker list + `execFileSync("git", ...)` (never `exec` with string interpolation).
- Produces: `security` and `meta` schema sections. After this task the schema is complete.

Heuristics:
- envFiles: tracked/walked files matching `.env*` except `.env.example|.env.sample|.env.template`.
- lockfile: any of the Global-Constraints lockfile names exists at root (they're excluded from the walk — check with direct `existsSync`).
- manifestAgeDays: days since mtime of root `package.json` (or the first manifest found: `pyproject.toml`, `go.mod`, `Cargo.toml`); null when none.
- grepHits: fixed needle list from the schema, literal substring count per non-test source file, only files with count > 0 listed.
- churnTop: `git log --name-only --pretty=format: -n 500` tally, top 20; empty array when not git.
- entryPoints: manifest `main|module|bin` values that exist + files named `index.*|main.*|app.*` at depth ≤ 3 under FE/BE roots. Dedupe.
- priorAudits: `audits/*.md` sorted desc by name.
- workspaces: `pnpm-workspace.yaml` → `pnpm` (parse `packages:` list lines), `lerna.json` → `lerna`, `[workspace]` in `Cargo.toml` → `cargo`, `go.work` → `go`; else `{type:null, packages:[]}`.

- [ ] **Step 1: Write failing tests** — cases:
  1. `security.envFiles` deep-equals `[".env"]`; `lockfile === false`; `manifestAgeDays` is a number ≥ 0.
  2. `grepHits["eval("]` has `server/index.ts` count 1; `grepHits["dangerouslySetInnerHTML"]` has `client/src/App.tsx` count 1; `grepHits["pickle.loads"]` deep-equals `[]`.
  3. Git churn: `makeTmpRepo({git:true})` (helper's own commit is #1), then in the test body append a line to `server/index.ts` and run `git -C <dir> add -A && git -C <dir> -c user.name=t -c user.email=t@t commit -m x` (commit #2) → `meta.churnTop[0].path === "server/index.ts"` with `commits === 2`; `git === true`.
  4. Non-git: `meta.churnTop` deep-equals `[]`; `git === false`.
  5. `meta.entryPoints` includes `server/index.ts`.
  6. priorAudits: mutate — create `audits/2026-01-01-audit.md` → listed.
  7. `meta.workspaces` deep-equals `{type:"pnpm", packages:["client","server"]}`.
- [ ] **Step 2: Run tests, verify new cases fail.**
- [ ] **Step 3: Implement both sections.**
- [ ] **Step 4: Run full suite, verify pass.**
- [ ] **Step 5: Commit** `feat(audit): census security + meta sections — schema complete`.

---

### Task 5: references/dimensions.md

**Files:**
- Create: `references/dimensions.md`

**Interfaces:**
- Consumes: census schema field names (exact).
- Produces: the severity rubric + 7 dispatch templates SKILL.md will reference by heading anchor: `## Severity rubric`, then `## architecture`, `## fe-be`, `## db`, `## tests`, `## docs`, `## bugs`, `## security`.

Content requirements (write as prose/templates, no code):
- **Severity rubric** (shared): Critical = exploitable security flaw, data-loss/corruption path, or defect that breaks a primary flow; Important = wrong behavior on realistic input, systemic maintainability hazard (god file > 800 LOC with > 5 responsibilities, contract drift), or meaningful coverage hole in high-churn code; Minor = everything real but survivable. Each finding MUST cite `file:line` and a failure scenario or concrete evidence; "could be cleaner" without consequence is not a finding.
- **Per-dimension template**, each containing: role line, what to look for (from DESIGN.md's dimension table, expanded to 4-6 bullets), which census fields it receives, quick-tier sampling rule, deep-tier rule, the known-findings/`still-open` instruction, and the output contract — finding lines in the exact format `<severity> | <dimension> | <file>:<line> | <claim> | <evidence>`, ≤ 15 lines total, no recap section (paste of the CLAUDE.md terse contract, verbatim, inside each template so it survives copy-paste dispatch).
- [ ] **Step 1: Write the file** per above.
- [ ] **Step 2: Self-check** — every census field named in templates exists in the schema block of this plan (grep each backticked field).
- [ ] **Step 3: Commit** `feat(audit): dimension templates + severity rubric`.

---

### Task 6: SKILL.md

**Files:**
- Create: `SKILL.md`

**Interfaces:**
- Consumes: `node "$CLAUDE_SKILL_DIR/census.mjs" <repo>` CLI + full schema; `references/dimensions.md` anchors.
- Produces: the user-facing skill. Target ≤ 330 lines (raised from 300 → 320 → 330 by controller ruling: the cap cost correctness twice).

Required content (order matters; write for a session with zero context, kaizen's register):
1. Frontmatter: `name: audit`; description covering triggers — `/audit`, `/audit deep`, `/audit <dims>`, "audit this repo", "find weaknesses", "health check the codebase" — and a one-line promise (ranked report + file:line evidence).
2. **Step 1 — census:** run via `$CLAUDE_SKILL_DIR`, never eyeball repo stats (compute-before-asserting). On script failure: fall back to one Explore agent approximating the census; stamp report header `census unavailable`.
3. **Step 2 — recon:** dimension applicability table copied from DESIGN.md (`architecture|bugs|security` always; `fe-be` needs both boundary sides; `db` any db signal; `tests` runner/tests exist else file the no-infra finding directly; `docs` any docs). User override wins both directions. Monorepo (`workspaces.type` non-null) → one AskUserQuestion: which package or all. Tier default `quick`.
4. **Step 3 — fan-out:** one read-only subagent per dimension, all in one parallel batch; each dispatch = census excerpt for that dimension + tier file list + known findings from newest `audits/*.md` (findings tables only) + the full per-dimension template from references/dimensions.md. Deep tier: shard file lists ~150 files/agent.
5. **Step 4 — dedupe/verify/rank:** merge same-file findings within ±3 lines keeping higher severity; skeptic subagent per Critical/Important ("try to refute; default refuted when uncertain"), batched parallel; refuted → appendix. Minors labeled `unverified`.
6. **Step 5 — health score (fixed):** per dimension, penalty = 10·Critical + 3·Important + Minors per 10 KLOC (post-verification), score = round(1000 / (10 + penalty)), letter A ≥ 90 · B ≥ 75 · C ≥ 60 · D ≥ 45 · E ≥ 30 · F. Overall = min(round(mean of the ran scores), lowest + 15). Full rule and anchor tables: `docs/superpowers/specs/2026-11-30-health-score-design.md`.
7. **Step 6 — report file:** exact section list from DESIGN.md (header → Report card → Critical → Important → Minor table → Still open → Refuted → Not covered). Path `audits/YYYY-MM-DD-audit.md`, `-2` suffix on same-day re-run. First run: suggest gitignoring `audits/` once.
8. **Step 7 — chat output:** verdict line + Critical list + report link + single backlog-promotion offer. Nothing else.
9. Edge cases block: non-git, empty repo ("too little to audit"), inapplicable override runs anyway, huge repo honesty ("Not covered").
- [ ] **Step 1: Write the file.**
- [ ] **Step 2: Self-check** — every schema field referenced exists; every DESIGN.md decision-table row is implemented by a numbered step (walk both tables).
- [ ] **Step 3: Commit** `feat(audit): SKILL.md orchestration`.

---

### Task 7: Naive-session prose verification

**Files:**
- Modify: `SKILL.md`, `references/dimensions.md` (fixes only)

**Interfaces:** consumes the finished skill; produces fixes.

- [ ] **Step 1: Dispatch one subagent** with ONLY: the text of SKILL.md, `$CLAUDE_SKILL_DIR` set to the audit dir, and a small real repo path (use `~/.claude/skills` itself or the fixture tmp copy). Instruction: follow the skill literally up to (not including) actually spawning auditor subagents; report every point where it had to guess, in a `file:line-of-SKILL.md | guess` table, ≤ 15 lines, no recap.
- [ ] **Step 2: Fix every reported guess** in the prose.
- [ ] **Step 3: Re-run the check once** — expect zero new guesses (one iteration is the budget; note leftovers in commit body if any).
- [ ] **Step 4: Commit** `fix(audit): close naive-session ambiguities`.

---

### Task 8: Live smoke on the dashboard repo

**Files:** none in the skills repo (report lands in the dashboard repo's `audits/`, untracked).

- [ ] **Step 1: Run `/audit`** (quick) against `~/Documents/custom-projects/claude-agents-dashboard` following SKILL.md exactly as a user invocation would.
- [ ] **Step 2: Verify** — census ran (no `census unavailable` stamp); ≥ 5 dimensions selected (repo has FE/BE/tests/docs, no DB → `db` skipped unless overridden); report file exists with all 8 sections; chat output was verdict + Criticals + link only.
- [ ] **Step 3: Report honestly** — paste the verdict line and grade; state anything not verified (e.g. deep tier untested, re-run awareness untested — file both as follow-ups if desired, don't silently claim them).
- [ ] **Step 4: Commit** any prose fixes surfaced: `fix(audit): smoke-run fixes`.
