# fe-arch Skill Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **This plan gives behaviour, signatures and exact test cases, never literal code** (user's global CLAUDE.md override of the writing-plans template).
> Write the bodies yourself; disagree with the plan where the spec says otherwise, and say so.

**Goal:** Ship `skills/fe-arch/` — our own copy of upstream `feature-arch` (42 rules, MIT) plus a measure → rules → conventions → sort procedure and a
zero-dependency `fe-metrics.mjs` measuring tool — as `/audit-manager:fe-arch`.

**Architecture:** The 42 rule files are vendored verbatim; `SKILL.md` is ours. `tools/fe-metrics.mjs` exports a pure `scan(root)` returning a result object
and `renderText(result)`; its CLI main (guarded by `isMain`) parses flags with `parseCli` and prints text or JSON. Tests call `scan`/`renderText`
in-process and spawn the CLI only for exit codes and `--json`.

**Tech Stack:** Node 22 ESM, built-ins only (`node:fs`, `node:path`, `node:url`, `node:child_process` in tests, `node:test`, `node:assert/strict`).

**Spec:** `docs/superpowers/specs/2026-12-04-fe-arch-skill-design.md`

## Global Constraints

- Zero-dependency Node ESM under `skills/`: built-ins only; nothing under `skills/` imports root `package.json` dependencies (CLAUDE.md).
- Every CLI guards its main with `isMain(import.meta.url)` and parses flags with strict `parseCli`, both from `skills/audit/cli.mjs`, imported as
  `../../audit/cli.mjs` (precedent: `skills/tests-sync/tools/tests-sync.mjs:9`).
- Authored prose (comments, docs, SKILL.md) wraps at 160 columns; commit bodies at 72.
- `/audit`, `skills/audit/dimensions.mjs` and `skills/audit/references/dimensions.md` are not touched.
- `package.json` `test:skill` and `.tests-sync/plan.json`'s `skill` suite change together.
- The skill is read-only toward the audited repo: it reports, never edits.
- Rule files are copied verbatim from upstream commit `d21b8fc05886` (full sha `d21b8fc0588601020c15e618446be9ac0ac5fc45`, committed 2026-12-02);
  the vetted copies sit in `/private/tmp/claude-501/s/722788398313/scratchpad/upstream/` (all 42, `SKILL.md` and `LICENSE` read in full, nothing
  instruction-like).
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`; stage files by path, never `git add -A`.

## Result shape (shared by Tasks 2–5)

`scan(root: string): FeMetrics`. All paths are POSIX, relative to root. `FeMetrics`:

| field | type | meaning |
|---|---|---|
| `root` | string | the absolute root scanned |
| `aliasSource` | string | `"none"` or `"tsconfig <absolute path of the tsconfig.json>"` |
| `totals` | `{ files, imports, typeOnlyImports, deepRelativeImports, barrelFiles }` | numbers |
| `edges` | `Edge[]` | every cross-layer edge |
| `upward` | `Edge[]` | subset of `edges` |
| `crossFeature` | `Edge[]` | subset of `edges` |
| `singleFeature` | `{ file, feature }[]` | `file` relative path, `feature` its sole importing layer |
| `largest` | `{ file, lines }[]` | top 15 |

`Edge = { from, to, count, typeOnlyCount, typeOnly, examples }`: `typeOnly` is true when `typeOnlyCount === count`; `examples` holds up to 3 strings
`"<file>:<line>"` (the importing file and the 1-based line the import starts on), first three in scan order (files sorted by path, imports in text order).
`scan` throws an `Error` whose message names the root when it is missing or not a directory.

## Review Focus

1. Multi-line imports (`import {\n  a,\n  b,\n} from '../board/B'`) — counted once, example line is where `import` starts (Task 2 test).
2. Importing a folder (`'../components'` resolving to `components/index.ts`) — layer comes from the resolved file, here `components/(root)` (Task 2 test).
3. Mixed inline types (`import { type A, b } from …`) — not type-only; `import { type A, type B } from …` — type-only (Task 2 test).
4. A relative `--root` with a trailing slash — identical JSON to the absolute root: `root` is resolved absolute, paths and layers unchanged (Task 5 test).
5. An edge used by more than 3 imports keeps exactly 3 examples; imports within one layer make no edge (Task 2 test).

---

### Task 1: Vendor upstream rules, license and provenance

**Files:**
- Create: `skills/fe-arch/references/*.md` (42 files), `skills/fe-arch/LICENSE-upstream`, `skills/fe-arch/UPSTREAM.md`

- [ ] **Step 1: Copy** the 42 files from the vetted scratch copy `…/scratchpad/upstream/references/` into `skills/fe-arch/references/`, and
  `…/upstream/LICENSE` to `skills/fe-arch/LICENSE-upstream`, byte for byte. If the scratch copy is gone, re-fetch with
  `gh api "repos/Pythoughts-labs/react-frontend-skills/contents/skills/feature-arch/references/<file>?ref=d21b8fc05886" -H "Accept: application/vnd.github.raw"`
  (list the folder first), and `SKILL.md` / the repo-root `LICENSE` at the same ref, and read every file before keeping it.
- [ ] **Step 2: Verify:** `ls skills/fe-arch/references | wc -l` → `42`; prefix counts struct 6, import 6, bound 6, fquery 6, fcomp 6, fstate 5, test 4,
  name 3; `diff -r` against the scratch copy is empty.
- [ ] **Step 3: Write `UPSTREAM.md`:** source repo `Pythoughts-labs/react-frontend-skills`, path `skills/feature-arch/`, full pinned sha and date,
  license MIT (see `LICENSE-upstream`, copyright line as upstream has it), what was copied (the 42 `references/` files, verbatim), and a
  `## Deviations` list: (1) `SKILL.md` rewritten — name `fe-arch`, our trigger description, the procedure, the guard; upstream's index and quick
  reference kept; (2) upstream `SKILL.md`'s "When to Apply", "How to Use" and "Related Skills" sections were dropped; (3) the cross-reference to sibling skills
  we do not ship (`nextjs`, `typescript`) at `references/import-public-api.md:37` is left as is; (4) `tools/fe-metrics.mjs` and `test/` are ours. Close with how
  to add a rule (new `references/<prefix>-<name>.md` plus one index line in `SKILL.md`, and a deviation line here). 160-column wrap.
- [ ] **Step 4: Commit** `feat(fe-arch): vendor feature-arch rules at d21b8fc` (the three paths).

### Task 2: `scan` — walk, layers, imports, edges, totals

**Files:**
- Create: `skills/fe-arch/tools/fe-metrics.mjs`, `skills/fe-arch/test/fe-metrics.test.mjs`
- Modify: `package.json:17` (`test:skill` gains `'skills/fe-arch/test/*.test.mjs'` at the end), `.tests-sync/plan.json:6` (`skill` command gains the
  same glob at the end)

**Interfaces:**
- Produces: `export function scan(root: string, opts?: { stopAt?: string }): FeMetrics` (`stopAt` used from Task 4);
  fields per the Result shape; `upward`, `crossFeature`, `singleFeature`, `largest` may be
  `[]` until Task 3; `export function layerOf(relPath: string): string`.

Test helper (inside the test file): `tree(files: Record<string, string>): string` writes the files into a fresh `fs.realpathSync(fs.mkdtempSync(...))`
dir and returns it; dirs are removed on `process.on("exit")`, as `skills/tests-sync/test/helpers.mjs` does.

- [ ] **Step 1: Write the failing tests** (`node:test`, `node:assert/strict`):
  - `layerOf`: `lib/x.ts` → `lib`; `components/board/A.tsx` → `components/board`; `components/board/orchestrate/T.ts` → `components/board`;
    `components/Side.tsx` → `components/(root)`; `features/auth/x.ts` → `features/auth`; `features/f.ts` → `features/(root)`; `App.tsx` → `(app)`.
  - skip rules: tree with `lib/a.ts`, `lib/a.test.ts`, `lib/b.spec.tsx`, `lib/__tests__/c.ts`, `node_modules/p/i.js`, `dist/x.js`, `build/y.js`,
    `styles.css` → `totals.files === 1`.
  - forms: one file `components/archive/A.tsx` holding, in order, `import x from 'react'`, `import type { T } from '../board/T'`,
    `import './A.css'`, `export { y } from '../board/Y'`, `const L = () => import('../board/L')`, `const r = require('../board/R')` →
    `totals.imports === 5`, `typeOnlyImports === 1`; one edge `components/archive → components/board` with `count 3`, `typeOnlyCount 1`,
    `typeOnly false`.
  - inline types: `import { type A, type B } from '../board/T'` → type-only; `import { type A, b } from '../board/T'` → not.
  - comments: `// import a from '../board/A'` and `/* import b from '../board/B' */` → not counted; a line `const u = 'http://x'; import c from
    '../board/C'` → counted; after a 3-line block comment at the top, an import on line 4 has example `"components/archive/A.tsx:4"`.
  - multi-line import spanning lines 2–5 → counted once, example line `2`.
  - deep relative: `components/board/A.tsx` importing `'../../../shared/t'` → `deepRelativeImports === 1`, edge `components/board → (outside root)`;
    a `'../../x'` import does not count as deep.
  - folder import: `lib/a.ts` importing `'../components'` with `components/index.ts` present → edge `lib → components/(root)`; `barrelFiles === 1`.
  - same layer: `lib/a.ts` importing `'./b'` → no edge.
  - examples cap: four files in `components/archive/` each importing `'../board/B'` → edge `count 4`, `examples.length === 3`, examples are the first
    three files by path.
  - order: edges `lib → hooks` ×2 and `hooks → lib` ×1 and `components/a → lib` ×1 → order `lib→hooks`, `components/a→lib`, `hooks→lib`.
  - empty root → all totals `0`, `edges` `[]`. Missing root and a file passed as root → `scan` throws, message contains the path.
  - symlinked dir: a symlink `lib/loop → ..` inside the tree does not hang and does not double-count (`totals.files` unchanged).
- [ ] **Step 2: Run** `node --test skills/fe-arch/test/fe-metrics.test.mjs` → FAIL (module missing).
- [ ] **Step 3: Implement `scan` and `layerOf` in `fe-metrics.mjs`.** File walk via `fs.readdirSync(dir, { withFileTypes: true })`, skipping
  `isSymbolicLink()` entries and the named dirs; sorted paths. Comment stripping is a single pass that tracks `'`, `"` and template strings, replaces
  comment characters with spaces and keeps newlines (line numbers stay true). Import matching per the spec's five forms on the stripped text, `require`
  excluded. Resolution: relative specifiers resolve against the importing file's dir; try the exact path, `+.ts/.tsx/.js/.jsx`, then `/index` + each; when
  none exists use the joined path. A resolved path outside root has layer `(outside root)`. Only extensionless or source-extension specifiers
  (`.ts .tsx .js .jsx .mjs .cjs`) make edges; all count in `totals.imports`. Leave aliases for Task 4 (bare specifiers are packages).
- [ ] **Step 4: Run** the test file → PASS. Then `pnpm test:skill` → all suites PASS.
- [ ] **Step 5: Commit** `feat(fe-arch): scan layers, imports and edges` (tool, test, `package.json`, `.tests-sync/plan.json`).

### Task 3: Derived reports — upward, cross-feature, single-feature, largest

**Files:** Modify `skills/fe-arch/tools/fe-metrics.mjs`, `skills/fe-arch/test/fe-metrics.test.mjs`

**Interfaces:** Consumes `scan`/`layerOf` from Task 2. Produces `upward`, `crossFeature`, `singleFeature`, `largest` filled per the Result shape.

- [ ] **Step 1: Write the failing tests:**
  - upward: `lib/x.ts` with `import type { T } from '../components/ui/Pill'` → `upward` has one edge `lib → components/ui`, `typeOnly true`.
    `hooks/useA.ts` importing `'../lib/x'` → not upward. `lib/y.ts` importing `'../hooks/useA'` → upward. `components/board/B.tsx` importing
    `'../../App'` → upward (`components/board → (app)`). `lib/z.ts` importing `'../views/V'` → not upward (unranked). `features/auth/a.ts` importing
    `'../../App'` → upward.
  - cross-feature: `components/archive/A.tsx` → `'../board/B'` → one entry `components/archive → components/board`; the same file into `'../ui/C'` →
    none; `components/ui/X.tsx` → `'../board/B'` → none; `components/board/A.tsx` → `'../../features/F'` → none.
  - single-feature: `hooks/useX.ts` imported from `components/jira/A.tsx` and `components/jira/B.tsx` only → `[{ file: "hooks/useX.ts", feature:
    "components/jira" }]`; separate fixtures each adding one more importer — in `components/board/`, `App.tsx`, `hooks/useY.ts` — → not listed; a
    `components/ui/P.tsx` imported only from `components/runs/R.tsx` → listed with `components/runs`; `lib/only.ts` imported only from `components/jira/A.tsx` →
    not listed (only `hooks/` and `components/ui/` qualify); a hook with no importer → not listed. List sorted by `file`.
  - largest: file `lib/c.ts` with 10 code lines and 30 comment lines, file `lib/d.ts` with 20 code lines and 5 blank lines → `largest[0]` is
    `{ file: "lib/d.ts", lines: 20 }`, `largest[1]` is `{ file: "lib/c.ts", lines: 10 }`; blank lines never count; ties by path; 16 files → 15 listed.
- [ ] **Step 2: Run** → FAIL on the new tests.
- [ ] **Step 3: Implement.** Ranks: `lib utils shared types` 0, `hooks` 1, `components/*` and `features/*` (incl. `(root)`) 2, `(app)` 3, everything
  else unranked; upward = both ranked and rank(from) < rank(to). Feature layer = `components/<x>` / `features/<x>` except `components/ui`,
  `components/(root)`, `features/(root)`. Single-feature needs per-target importer layers, so record each resolved target file's importer layers during
  the scan. Largest counts non-blank lines of the comment-stripped text.
- [ ] **Step 4: Run** the test file → PASS.
- [ ] **Step 5: Commit** `feat(fe-arch): upward, cross-feature, single-feature and size reports`.

### Task 4: tsconfig path aliases

**Files:** Modify `skills/fe-arch/tools/fe-metrics.mjs`, `skills/fe-arch/test/fe-metrics.test.mjs`

**Interfaces:** Consumes `scan`. Produces `aliasSource` and alias-resolved edges.

- [ ] **Step 1: Write the failing tests** (fixture repo `R` with `R/src` as root):
  - `R/tsconfig.json` = `{ "compilerOptions": { "paths": { "@/*": ["src/*"] } } }`; `src/components/board/A.tsx` imports `'@/lib/x'` → edge
    `components/board → lib`; `aliasSource === "tsconfig " + <abs path of R/tsconfig.json>`.
  - with `"baseUrl": "./src"` and `"@/*": ["*"]` → same edge.
  - exact mapping `"~cfg": ["src/lib/config.ts"]` → `'~cfg'` resolves to layer `lib`.
  - tsconfig with `//` comments and a trailing comma parses.
  - unparseable tsconfig (`{ nope`) → no throw, `aliasSource === "none"`, a warning naming the file went to stderr (capture by stubbing
    `process.stderr.write` or `console.error` for the call), `'@/lib/x'` treated as a package (no edge).
  - no tsconfig in `R` → `"none"` and `'@/lib/x'` makes no edge. Every test passes `{ stopAt: R }` so a stray tsconfig above the tmpdir is never read.
  - tsconfig without `paths` → `"none"`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** `scan(root, { stopAt } = {})`: walk up from root to the nearest `tsconfig.json` (not past `stopAt` when given); strip
  comments (same stripper) and trailing commas before `JSON.parse`; base = `baseUrl` resolved against the tsconfig dir, else the tsconfig dir; patterns
  ending `/*` match by prefix and substitute into the first target's `*`; exact keys match whole; the result then resolves like a relative path.
  `extends` and `tsconfig.app.json` are not followed.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(fe-arch): resolve tsconfig path aliases`.

### Task 5: Text renderer and CLI

**Files:** Modify `skills/fe-arch/tools/fe-metrics.mjs`, `skills/fe-arch/test/fe-metrics.test.mjs`

**Interfaces:** Consumes `scan`. Produces `export function renderText(m: FeMetrics): string` and the CLI
`node skills/fe-arch/tools/fe-metrics.mjs --root <dir> [--json]`.

- [ ] **Step 1: Write the failing tests:**
  - `renderText` on a fixture whose five totals are distinct and non-zero (e.g. files 6, imports 9, type-only 2, deep 3, barrels 1 — any swap of two
    totals must fail; the same fixture serves the `--json` check below): first line `fe-metrics — <root>`; contains the line
    `Totals: files <f>, imports <i>, type-only <t>, deep relative (../../..) <d>, barrels <b>` with the scan's numbers; contains `Aliases: none`; has
    sections headed `Layer edges`, `Upward imports`, `Cross-feature imports`, `Single-feature shared modules`, `Largest files (non-comment lines)`, in
    that order; each upward edge appears as `<from> → <to>` with its count, plus ` (type-only)` when `typeOnly`; an empty section prints `  none`.
  - spawn `--root <fixture> --json` → exit 0, stdout `JSON.parse`s, `totals` deep-equals `scan(fixture).totals`, and the text run's Totals line carries the
    same five numbers.
  - spawn with a relative root plus trailing slash (cwd = fixture's parent, `--root <name>/`) → `--json` output deep-equals the absolute run's.
  - spawn `--root /nonexistent` → exit 1, stderr names the path. `--root` on a file → exit 1.
  - spawn with no `--root`, with `--bogus`, and with a stray positional → exit 2, stderr `usage: fe-metrics.mjs --root <dir> [--json]`.
  - spawn on an empty dir → exit 0, Totals line all zeros.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** `renderText` (layout above; edge lines indented two spaces, examples after `e.g.`) and the main: `parseCli(argv, { root:
  { type: "string" }, json: { type: "boolean" } })`; null, positionals or no root → usage, exit 2; `scan` throw → message to stderr, exit 1. Header
  comment on the file states what it measures and that it is zero-dependency.
- [ ] **Step 4: Run** the test file and `pnpm test:skill` → PASS.
- [ ] **Step 5: Commit** `feat(fe-arch): fe-metrics text and JSON CLI`.

### Task 6: SKILL.md and repo touch-points

**Files:**
- Create: `skills/fe-arch/SKILL.md`
- Modify: `CLAUDE.md:3` and `:6`, `README.md:3`, `README.md:33` (add a `skills/fe-arch/` layout line after it), `README.md:95`, `docs/overview.md:3-6`,
  `.claude-plugin/plugin.json` description, `.claude-plugin/marketplace.json:8` description, `docs/.docs-sync.yml` out-of-scope list (after the
  `skills/docs-sync/references/` entry)

- [ ] **Step 1: Write `SKILL.md`.** Frontmatter: `name: fe-arch`, `trigger: /fe-arch`, a folded `description` that names the triggers (/fe-arch,
  "review the frontend architecture", "check module boundaries / imports / separation of concerns") and the two not-fors (a diff → /code-review; a
  whole-repo graded audit → /audit). Body: one paragraph on what it is and that it is read-only; the rule-category table and quick reference copied from
  upstream's `SKILL.md` (vetted scratch copy `…/scratchpad/upstream/SKILL.md`, lines 20-99; 8 categories, 42 ids); the six-step procedure from the spec
  §Procedure in SKILL.md verbatim in substance — Locate (no root → stop with one line; several → one pass and section per root; stack gates), Measure (the
  command with `<skill>` spelled as the skill's base directory; the alias
  `none` note), Apply the rules (metrics seed struct-/import-/bound-; the other five by reading code plus a grep per category; the three stack-gated
  skips named and reported), Check conventions (CLAUDE.md / AGENTS.md, `.claude/rules/`, design docs, the file's header comment; clashes go to the
  conflicts group with the citation), the guard (a measurement is not a finding — name the concrete-cost examples), Report (four groups, `file:line` +
  rule id + one-line fix, the dropped-measurements count line, chat only unless asked to save). A short "Adding a rule" note pointing at `UPSTREAM.md`.
  160-column wrap.
- [ ] **Step 2: Touch-points.** CLAUDE.md:3 names `skills/fe-arch/`; CLAUDE.md:6 lists `skills/fe-arch/test/*.test.mjs`. README:3 "three skills" → "four
  skills" plus one sentence on `/fe-arch`; README layout line `skills/fe-arch/ — SKILL.md, references/ (42 upstream rules, verbatim), UPSTREAM.md,
  tools/fe-metrics.mjs (zero-dependency) and test/`; README:95 adds `skills/fe-arch/test/`. overview:3 "three" → "four" and one clause on `/fe-arch`.
  plugin.json and marketplace.json descriptions append `, and fe-arch (/fe-arch) for frontend architecture reviews` (keep both identical).
  `.docs-sync.yml` gains three out-of-scope entries: `skills/fe-arch/SKILL.md` (the skill's own instructions, not a reference doc),
  `skills/fe-arch/references/` (vendored upstream rule prose, read by the skill at run time), `skills/fe-arch/UPSTREAM.md` (provenance of the vendored
  rules).
- [ ] **Step 3: Verify:** `awk 'length>160' skills/fe-arch/SKILL.md skills/fe-arch/UPSTREAM.md` prints nothing; `node -e` parses both JSON files;
  `grep -c fe-arch` hits each touched file.
- [ ] **Step 4: Commit** `feat(fe-arch): SKILL.md and repo touch-points`.

### Task 7: Smoke run and final verification

- [ ] **Step 1:** `pnpm test:skill` → PASS. `node --test --experimental-test-coverage skills/fe-arch/test/*.test.mjs` → `fe-metrics.mjs` lines ≥ 80 %,
  branches ≥ 70 % (the tests-sync thresholds).
- [ ] **Step 2:** `node skills/fe-arch/tools/fe-metrics.mjs --root ~/Documents/custom-projects/backlog-manager/client/src` and the same with `--json`.
  Expected near the hand sweep: ~295 files, ~262 `../../..` imports, an upward `lib → components/ui` edge whose examples include
  `lib/run-watchdog.ts:1`, a cross-feature `components/archive → components/board` edge, ~18 single-feature entries under `hooks/`. Record the actual
  numbers in the final report; explain any gap by the spec's definitions — do not change a definition to hit a number.
