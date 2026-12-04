# fe-arch: our own frontend-architecture review skill — design

Date: 2026-12-04. Status: approved by the user in conversation (backlog-manager session, after a feature-arch sweep of backlog-manager's client).

## Intent

The user wants a frontend review focused on separation of concerns, modular files and clean imports, owned by us so rules can be added over time. The
source is the MIT-licensed `feature-arch` skill from `Pythoughts-labs/react-frontend-skills` (`skills/feature-arch/`, upstream commit `d21b8fc05886`,
2026-12-02): `SKILL.md` plus 42 rule files in 8 categories (`struct-`, `import-`, `bound-`, `fquery-`, `fcomp-`, `fstate-`, `test-`, `name-`).

A hand-run sweep of backlog-manager with it (2026-12-04) found real, cheap structural fixes the Vercel react-best-practices sweep did not (`lib/` importing
types from `components/ui/`, a data-fetching component in the shared UI kit, cross-feature component imports), but about half its raw hits conflicted with
that repo's documented conventions (central `test/<feature>/`, one global stylesheet, a "one home in `components/ui/`" rule) or were bare measurements
(file size, missing path aliases). The useful part was the procedure: measure, apply the rules, check the repo's own conventions, then sort.

## Goals

- A skill `skills/fe-arch/` in audit-manager, shipped with the `audit-manager` plugin, invoked as `/audit-manager:fe-arch`, run on demand.
- Read-only: it reports, it never edits the audited repo.
- Easy to extend: a new rule is a new `references/<prefix>-<name>.md` plus one index line in `SKILL.md`.

## Non-goals

- No ninth `/audit` dimension, no grade, no board, ledger or run-record integration. `/audit`, `dimensions.mjs` and `references/dimensions.md` are untouched.
  (Possible later; out of scope here.)
- No tracking of upstream changes beyond the pin in `UPSTREAM.md`.

## Anti-goals

- A report that is mostly measurements or convention clashes — the failure the 2026-09-06 `/audit` architecture run (6 of 7 Importants refuted) and the
  2026-12-04 sweep both showed.

## Approaches considered

1. **New `/audit` dimension `fe`** — graded, ledgered, on the board. Rejected for now: touches ~15 audit files plus the board server and needs a
   `dimensions.md` spec; the user wants it on demand.
2. **Install upstream as-is** — rejected: we cannot add our own rules without forking.
3. **Own copy as a standalone skill in audit-manager** — chosen: cheap, versioned with the plugin, ours to edit.

## Design

### Files

- `skills/fe-arch/references/*.md` — the 42 upstream rule files, copied verbatim at `d21b8fc05886`.
- `skills/fe-arch/LICENSE-upstream` — upstream's MIT license text, verbatim (the MIT condition for copying).
- `skills/fe-arch/UPSTREAM.md` — source repo, path, pinned commit and date, and a running list of our deviations (rewritten `SKILL.md`, any edited or
  added rule).
- `skills/fe-arch/SKILL.md` — ours: frontmatter `name: fe-arch` with a trigger description (e.g. /fe-arch, "review the frontend architecture",
  "check module boundaries / imports / separation of concerns"; not for a diff — that is /code-review; not for a whole-repo graded audit — that is
  /audit). Keeps the rule index table and quick reference from upstream, then adds the procedure below.
- `skills/fe-arch/tools/fe-metrics.mjs` — zero-dependency Node ESM (built-ins only, per audit-manager's CLAUDE.md), main guarded with
  `isMain(import.meta.url)` from `skills/audit/cli.mjs` and flags via its strict `parseCli`.
- `skills/fe-arch/test/fe-metrics.test.mjs` — `node --test`, fixture trees built in tmpdirs.

### Procedure in SKILL.md

1. **Locate** the frontend source root(s) (e.g. `client/src`, `src`, `apps/web/src`); ask if ambiguous. Detect stack facts that gate rules: Next.js / RSC
   present? TanStack Query present? Path aliases configured (tsconfig `paths`, Vite `resolve.alias`)?
2. **Measure** with `node <skill>/tools/fe-metrics.mjs --root <src> [--json]`.
3. **Apply the rules** to the measured candidates, reading `references/<rule>.md` for each category that has candidates. Skip rules whose stack gate is
   false (`fquery-server-component-fetching` without RSC; `fquery-feature-scoped-keys` and the TanStack half of `fstate-server-state-separation` without
   TanStack Query) and say they were skipped.
4. **Check the repo's conventions** before filing: CLAUDE.md / AGENTS.md, `.claude/rules/`, design docs, and the header comment of the file itself. A
   candidate the repo deliberately chose is not dropped silently — it goes to the "conflicts with conventions" group with the citation.
5. **The guard — a measurement is not a finding.** Size, count, depth or "not colocated" alone is never filed as worth fixing; a line must name a concrete
   cost (a cycle, a layer leak a change already had to work around, a component that cannot move without dragging another feature, a fix duplicated).
6. **Report** in four groups, each line with `file:line`, the rule id and a one-line fix: **Worth fixing (cheap)**, **Real but costly**,
   **Conflicts with documented conventions (rejected)** with the citation, **Already in line**. The report goes to chat; offer to save it if asked.

### fe-metrics.mjs behaviour

Input: `--root <dir>` (required), `--json` (machine output; default is a readable text summary). Scans `.ts`, `.tsx`, `.js`, `.jsx` under root, skipping
`node_modules`, `dist`, `build`, and test files (`*.test.*`, `*.spec.*`, `__tests__/`).

A file's **layer** is its first path segment under root; under `components/` (or `features/`), it is the second segment (`components/board`,
`features/auth`); a file directly under `components/` is `components/(root)`; a file at root is `(app)`.

Reports:

- totals: files, imports, type-only imports, `../../..`-or-deeper relative imports, barrel files (`index.ts(x)`).
- layer edges: `(from, to, count)` for every relative import crossing layers, with up to 3 examples each; imports leaving root are `(outside root)`.
- upward imports: edges from a lower layer into a higher one, where `lib`, `utils`, `shared`, `types` are lower than `hooks`, which is lower than
  `components/*`, which is lower than `(app)`. Type-only edges are counted and flagged as type-only.
- cross-feature imports: edges between two different `components/<x>` / `features/<x>` layers, excluding `components/ui` and `components/(root)`
  as targets (shared by definition).
- single-feature shared modules: files in `hooks/` or `components/ui/` imported by exactly one feature layer.
- largest files: top 15 by NON-COMMENT line count.

Path aliases: when `tsconfig.json` `compilerOptions.paths` is present at or above root, resolve aliased specifiers through it (simple `prefix/*`
mappings); otherwise bare specifiers are packages and ignored.

Test cases (the plan pins exact expectations):

- fixture with `lib/x.ts` → `import type { T } from '../components/ui/Pill'` → one upward edge `lib → components/ui`, flagged type-only.
- `components/archive/A.tsx` importing `../board/B` → one cross-feature edge; the same into `../ui/C` → none.
- `hooks/useX.ts` imported only from `components/jira/*` → listed single-feature; imported from two features → not listed.
- a `../../../shared/t` import counts once toward the deep-relative total.
- a file that is 70% comments ranks by its non-comment lines.
- a `tsconfig.json` with `"@/*": ["src/*"]` resolves `@/lib/x` to the `lib` layer.
- test files and `node_modules` are not scanned.
- `--json` output parses and carries the same numbers as the text output.
- missing or non-directory `--root` exits non-zero with a message.

### Repo touch-points

- `package.json` `test:skill` gains `'skills/fe-arch/test/*.test.mjs'`; `.tests-sync/plan.json`'s `skill` suite mirrors it (CLAUDE.md: change together).
- `README.md` skills list, `docs/overview.md` opening paragraph, `.claude-plugin/plugin.json` and `marketplace.json` descriptions mention `/fe-arch`.
- CLAUDE.md's zero-dependency line names `skills/fe-arch/` too.

## Left to the builder

- Exact SKILL.md wording and the description's trigger phrases, within the above.
- Text-output layout of `fe-metrics.mjs`.
- Whether `fe-metrics.mjs` imports `isMain`/`parseCli` from `../audit/cli.mjs` (preferred, as other skill CLIs do) — if the plugin may ship skills
  separately, note it, as `docs/overview.md` does for docs-sync.
