<!--
Title: Conventional Commits — feat(scope): / fix(scope): / docs: / chore: — `ci / pr-title` checks it, and feat/fix/perf go into the next nightly release.
Lowercase, imperative, no trailing period. Scope is the area (board, server, skill, bin, docs…).

House rules for the body:
  • Lead in user terms first — what someone using the board or the /audit skill can now do.
  • State what you did NOT verify.
  • Delete every optional section that does not apply. A docs-only PR is three lines.
-->

<!-- LEAD (required, unlabelled): 1–3 sentences. What this does, in user terms. -->

<!-- Optional, when the work has committed design artefacts: -->
Spec: `docs/superpowers/specs/YYYY-MM-DD-<name>-design.md` · Plan: `docs/superpowers/plans/YYYY-MM-DD-<name>.md`

## What's new

<!-- Required on feat / fix / perf, and `ci / pr-title` fails while it is empty: these lines become the release notes (docs/workflows/ci.md §Releases).
     1–3 lines in user terms: what someone using the board or the skill can now do. Nothing user-visible on a feat / fix / perf? Write `None` (or
     `None — <reason>`) on its own line; it is never shown. Other types may delete this section. -->

## Why this shape

<!-- The constraint that forced this design, and the alternative you rejected. For a fix, retitle this "## The bug" and give the symptom, the
     mechanism, and how it was found. -->

## What changed

<!-- Group by boundary; drop the groups you didn't touch. -->

**Server**
-

**Client**
-

**Skill**
-

**Docs**
-

## Verification

<!-- Required. Commands with their actual result, then what a human did by hand, then the honest gap. CI runs the full gate. -->

`pnpm test` → pass (N cases, M new) · `pnpm typecheck` clean · `pnpm build` clean

Verified by hand (jsdom never sees layout or the live stack):
-

**Not verified, and it needs a human:**
-

<!--
## After merge

Steps the reader must take — `pnpm run plugin:sync` after a `skills/` change, `docker compose restart client` after a vite.config.ts edit.
-->
