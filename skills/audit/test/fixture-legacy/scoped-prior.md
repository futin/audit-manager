# Audit — @ixray/web (apps/web) — 2026-09-03

**Tier:** deep
**Dimensions run:** architecture, fe-be, tests, bugs, security
**Dimensions skipped:** db (`—`), docs (`—`) — reasons in *Not covered*
**Census topline:** 88 files, 10,927 LOC — tsx 4,757 · ts 4,313 · css 1,756 · json 48 · conf 22 · html 16. Git work tree, so churn data is real; `inventory.skippedForSize: 0`.
**Scope:** the user selected `apps/web` from the pnpm workspace (`packages/core`, `apps/api`, `apps/web`).
**Prior report:** first audit (`meta.priorAudits: []`).

---

## Report card

| Dimension | Grade | C / I / M | Note |
|---|---|---|---|
| architecture | **F** | 0 / 1 / 10 | 4 of its 5 Importants were refuted; the grade is carried by 10 unverified Minors |
| fe-be | **F** | 0 / 3 / 5 | Census detector reported no FE/BE dirs — dimension run by explicit user override |
| db | **—** | — | Skipped: no datastore in scope, signal was grep false positives |
| tests | **F** | 0 / 4 / 8 | 3 of 5 Importants upheld; two refuted on the grounds that the package has no DOM test environment |
| docs | **—** | — | Skipped: `docs.docs` empty — no markdown under `apps/web` |
| bugs | **F** | 0 / 7 / 6 | **Every one of its 7 Importants survived adversarial verification** |
| security | **A** | 0 / 0 / 0 | Ran and returned `No findings.` — clean at deep tier |

**Overall: F** — no bump applied. The bump requires exactly one dimension to hold the worst grade; four hold F.

**Read the grade honestly.** There are **zero Critical findings**. The F is arithmetic, not catastrophe.

---

## Critical findings

None.

---

## Important findings

### 1. Hand-mirrored tag palette with nothing testing the mirror

`Important | architecture+fe-be+tests | apps/web/src/components/tagPalette.ts:12 | Contract drift across the FE/BE boundary: the 12-entry tag palette is hand-duplicated in the web package instead of being shared | apps/web/src/components/tagPalette.ts:12 and apps/api/src/db/palette.ts:16 declare the identical array with only prose holding them together`

**Failure scenario.** Someone retires a hue from `apps/api/src/db/palette.ts` and does not touch `apps/web/src/components/tagPalette.ts`. The whole suite stays green, and the swatch grid still offers the retired color.

**Verification note (UPHELD).** The two arrays are byte-identical 12-entry lists joined only by prose.

### 2. A failed `/summary` or `/timeline` pins the Statistics tab on "Loading…"

`Important | bugs | apps/web/src/Dashboard.tsx:94 | A failed /summary or /timeline fetch leaves the Statistics tab on "Loading…" forever, with no error state | Dashboard.tsx:94 discards the rejection`

**Failure scenario.** The API is down when the user opens Statistics; the tab never leaves "Loading…".

**Verification note (UPHELD).** The prefetch has no `.catch`.

---

## Minor findings

All rows `unverified` — Minor findings get no skeptic pass by design.

| Severity | Dimension | file:line | Claim |
|---|---|---|---|
| Minor | architecture | apps/web/src/components/IndexKeyChips.tsx:1 | Unclear module boundaries: `src/`, `src/components/` and `src/sections/` all import each other, so no directory is a leaf layer |
| Minor | tests | apps/web/src/usePagedTable.ts:12 | The paging helpers are module-private, so nothing tests them |

---

## Still open from last audit

None. First audit.

---

## Refuted

Two Important findings did not survive adversarial verification and are **excluded from every grade**.

**1. `apps/web/src/api.ts:1` — "god file, 812 LOC, 6 responsibilities" (architecture+fe-be).**
REFUTED: every metric is literally true, but they measure a type-declaration file, not a god file. 470 of 812 lines (58%) are DTO/interface bodies.

**2. `apps/web/src/styles.css:1` — "god stylesheet, 1756 LOC, invites drift" (architecture).**
REFUTED: the single global stylesheet is a documented normative convention, not accidental sprawl.

---

## Not covered

- **`db` — skipped (`—`), signal was a false positive.** `db.deps: []`, `db.schemaPaths: []`, `db.sqlFiles: []`.
- **`docs` — skipped (`—`).** `docs.docs: []` — there is no markdown under `apps/web`.
- **No test suite was executed.** Coverage claims come from reading files.
