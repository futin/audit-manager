---
name: fe-arch
description: >-
  Review a frontend's architecture — separation of concerns, module boundaries, layer leaks, cross-feature and deep relative imports, file size — by
  measuring the source tree, applying 42 feature-architecture rules, checking the repo's own conventions and filing only what names a concrete cost. Use on
  /fe-arch, "review the frontend architecture", "check module boundaries", "check the imports", "check separation of concerns". Not for a diff, branch or
  PR — that is /code-review; not for a whole-repo graded audit — that is /audit.
trigger: /fe-arch
---

# /fe-arch — frontend architecture review that files costs, not measurements

A rule hit is a candidate, not a finding. This skill measures a frontend source tree with `tools/fe-metrics.mjs`, applies the feature-architecture rules in
`references/` to what the measurement and a read of the code turn up, checks every candidate against the repo's own documented conventions, and files only
the ones that name a concrete cost. It is read-only: it reports to chat and never edits the repo it reviews. The rules are vendored from upstream
`feature-arch` (MIT); provenance and our deviations are in [`UPSTREAM.md`](UPSTREAM.md).

`$CLAUDE_SKILL_DIR` is this skill's base directory, handed to you when the skill loads — substitute the real absolute path.

## Rule Categories by Priority

| Priority | Category | Impact | Prefix |
|----------|----------|--------|--------|
| 1 | Directory Structure | CRITICAL | `struct-` |
| 2 | Import & Dependencies | CRITICAL | `import-` |
| 3 | Module Boundaries | HIGH | `bound-` |
| 4 | Data Fetching | HIGH | `fquery-` |
| 5 | Component Organization | MEDIUM-HIGH | `fcomp-` |
| 6 | State Management | MEDIUM | `fstate-` |
| 7 | Testing Strategy | MEDIUM | `test-` |
| 8 | Naming Conventions | LOW | `name-` |

## Quick Reference

### 1. Directory Structure (CRITICAL)

- `struct-feature-folders` - Organize by feature, not technical type
- `struct-feature-self-contained` - Make features self-contained
- `struct-shared-layer` - Use shared layer for truly generic code only
- `struct-flat-hierarchy` - Keep directory hierarchy flat
- `struct-optional-segments` - Include only necessary segments
- `struct-app-layer` - Separate app layer from features

### 2. Import & Dependencies (CRITICAL)

- `import-unidirectional-flow` - Enforce unidirectional import flow
- `import-no-cross-feature` - Prohibit cross-feature imports
- `import-public-api` - Export through public API only
- `import-avoid-barrel-files` - Avoid deep barrel file re-exports
- `import-path-aliases` - Use consistent path aliases
- `import-type-only` - Use type-only imports for types

### 3. Module Boundaries (HIGH)

- `bound-feature-isolation` - Enforce feature isolation
- `bound-interface-contracts` - Define explicit interface contracts
- `bound-feature-scoped-routing` - Scope routing to feature concerns
- `bound-minimize-shared-state` - Minimize shared state between features
- `bound-event-based-communication` - Use events for cross-feature communication
- `bound-feature-size` - Keep features appropriately sized

### 4. Data Fetching (HIGH)

- `fquery-single-responsibility` - Keep query functions single-purpose
- `fquery-colocate-with-feature` - Colocate data fetching with features
- `fquery-parallel-fetching` - Fetch independent data in parallel
- `fquery-avoid-n-plus-one` - Avoid N+1 query patterns
- `fquery-feature-scoped-keys` - Use feature-scoped query keys
- `fquery-server-component-fetching` - Fetch at server component level

### 5. Component Organization (MEDIUM-HIGH)

- `fcomp-single-responsibility` - Apply single responsibility to components
- `fcomp-composition-over-props` - Prefer composition over prop drilling
- `fcomp-container-presentational` - Separate container and presentational concerns
- `fcomp-props-as-data-boundary` - Use props as feature boundaries
- `fcomp-colocate-styles` - Colocate styles with components
- `fcomp-error-boundaries` - Use feature-level error boundaries

### 6. State Management (MEDIUM)

- `fstate-feature-scoped-stores` - Scope state stores to features
- `fstate-server-state-separation` - Separate server state from client state
- `fstate-lift-minimally` - Lift state only as high as necessary
- `fstate-context-sparingly` - Use context sparingly for feature state
- `fstate-reset-on-unmount` - Reset feature state on unmount

### 7. Testing Strategy (MEDIUM)

- `test-colocate-with-feature` - Colocate tests with features
- `test-feature-isolation` - Test features in isolation
- `test-shared-utilities` - Create feature-specific test utilities
- `test-integration-at-app-layer` - Write integration tests at app layer

### 8. Naming Conventions (LOW)

- `name-feature-naming` - Use domain-driven feature names
- `name-file-conventions` - Use consistent file naming conventions
- `name-descriptive-exports` - Use descriptive export names

Each rule's file is `references/<rule-id>.md`: why it matters, then incorrect vs. correct code. Read it before filing anything under its id.

## Procedure

1. **Locate** the frontend source root(s) (e.g. `client/src`, `src`, `apps/web/src`); ask if ambiguous. No root found ends the run with a one-line message
   saying so; several roots mean one measure-and-report pass per root, each its own report section headed by the root. Detect the stack facts that gate
   rules: Next.js / React Server Components present? TanStack Query present? Path aliases configured (tsconfig `paths` or `baseUrl`, Vite `resolve.alias`)?
2. **Measure** with `node "$CLAUDE_SKILL_DIR/tools/fe-metrics.mjs" --root <src> [--json]`. It reports totals (files, imports, type-only, `../../..`
   imports, barrels), layer edges with examples, upward imports, cross-feature imports, `hooks/` and `components/ui/` files used by one feature only, and
   the 15 largest files by non-comment lines. When its `Aliases:` line says `none` but step 1 found aliases (Vite `resolve.alias`, or `paths`/`baseUrl` only in a
   tsconfig the tool does not follow, such as one reached through `extends` or `tsconfig.app.json`), the report says aliased imports were not counted.
   Its `Skipped by name:` line names each folder called `dist`, `build`, `coverage` or `out` that was not measured: one beside a manifest, or one git tracks no
   file in (without git, every one). When a named folder holds hand-written source, the report says it was not measured.
3. **Apply the rules** to the candidates, reading `references/<rule>.md` for each category that has any. The metrics seed `struct-`, `import-` and
   `bound-`; `fquery-`, `fcomp-`, `fstate-`, `test-` and `name-` get candidates by reading code: the largest files, the files named in edges, and a grep per
   category (fetch / `useQuery` / `useEffect` data loading, `createContext` and stores, the test folder layout, file-name casing). Skip the rules whose
   stack gate is false and say so in the report: `fquery-server-component-fetching` without RSC; `fquery-feature-scoped-keys` and the TanStack half of
   `fstate-server-state-separation` without TanStack Query.
4. **Check the repo's conventions** before filing: `CLAUDE.md` / `AGENTS.md`, `.claude/rules/`, design docs, and the header comment of the file itself. A
   candidate the repo deliberately chose is not dropped silently — it goes to the "conflicts with documented conventions" group with the citation.
5. **The guard — a measurement is not a finding.** Size, count, depth or "not colocated" alone is never filed as worth fixing. A line must name a concrete
   cost: a cycle, a layer leak a change already had to work around, a component that cannot move without dragging another feature along, a fix duplicated
   in two places.
6. **Report** in four groups, each line with `file:line`, the rule id and a one-line fix:
   - **Worth fixing (cheap)**
   - **Real but costly**
   - **Conflicts with documented conventions (rejected)**, each with its citation
   - **Already in line**

   A bare measurement that names no cost and clashes with no convention is dropped, and the report ends with one line counting them:
   `N bare measurements dropped`. The report goes to chat; save it to a file only when asked.

## Adding a rule

Add `references/<prefix>-<name>.md`, add its line to the quick reference above (and a category row if the prefix is new), and record it as a deviation in
[`UPSTREAM.md`](UPSTREAM.md).
