# Share server-owned constants with the client — design

Date: 2026-12-01 · Status: draft · Size: project (multi-area refactor, one PR) · Backlog: #18 (refactor) → the task it was promoted to

## Intent

Four kinds of value the server owns are copied as literals into the client or into a second module, so each copy drifts without any compile or test failure
(2026-12-01 deep audit, `audits/2026-12-01-audit.md`, four Minor findings in architecture + fe-be). Give each one a single source both sides import or read,
and make the remaining hand-written lists (labels) fail to compile when the source grows.

## The four seams, and the source each one gets

| Seam               | Today                                                                                                        | Single source after                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| Grade bands        | `skills/audit/grade.mjs:19` `BANDS`; legend text hand-written in `OverviewView.tsx:16` and `GradeMatrix.tsx:19` | `grade.mjs` `BANDS`, loaded by the server's skill bridge and served on `GET /api/meta` as `bands`            |
| Open statuses      | `shared/derive.ts:4` `OPEN` (private) and a copy at `server/src/rows/trends.ts:6`                              | `shared/derive.ts` exports it, derived from a `Record<FindingStatus, boolean>`                               |
| Board settings     | `settings.service.ts:8-13` `DEFAULTS` + `ALLOWED`, `BoardPane.tsx:6-11`, `OverviewView.tsx:9-13`, `route.ts:11`, `range.ts:4-11`, `App.tsx` fallbacks | new `shared/settings.ts`: the value lists and the defaults; `BoardSettings` derived from it              |
| 404 error matching | `RunView.tsx:110` compares `e.message === 'No such run.'` with `rows.service.ts:71`                            | a machine `code` on every 404 the services throw, from new `shared/errors.ts`; the client's `ApiError` carries it |

## Decisions

Settled inline while grooming (no interactive brainstorm was available in the session); each is open to the reviewer.

1. **Bands travel over `/api/meta`, not through a client import of `skills/`.** `grade.mjs` is the authority and the server already loads it through
   `server/src/skill/skill.ts` (the same way `dimensions` reach the client). A client import of `skills/audit/` would make Vite bundle skill code and couple
   the board's build to the skill's layout. Wire shape: `bands: { letter: string; min: number }[]`, best first, exactly `BANDS` in order, each
   `[letter, min]` tuple mapped to `{ letter, min }`. The `Skill` type's `GradeModule` gains `BANDS`, and `loadSkill` passes it through (today it exposes only
   `gradeDimension` and `overallOf`, `server/src/skill/skill.ts:36-39,65`).
2. **Legend text is derived on the client, by pure helpers in `client/src/lib/grades.ts`, and renders exactly today's strings.** No visual change, so no canvas
   or mock change and no `/ui-verify` (the mocks in `docs/design/mockups/` already show these strings).
   - `bandScale(bands)` — the one-line scale for the Trends matrix: each band `"<letter> <min>+"`, the floor band (min 0) `"<letter> below <previous min>"`,
     joined with `" · "`.
   - `bandLegend(bands)` — the Overview chips: consecutive bands whose `gradeClass` is the same merge into one chip (A and B share `gG` today); the chip's
     letter is the group's last letter; a one-band group is labelled `"<min>+"`, a merged group `"<letter> <min>+"` per band joined with `" · "`, and the floor
     band `"below <previous min>"`.
   - **Invariants the helpers assume**, all true of `grade.mjs`'s `BANDS` and asserted by the `/api/meta` e2e test against the served list: non-empty, `min`
     strictly descending, the last band (and only it) has `min` 0 — that is how the floor band is recognised — and every letter is one `gradeClass` knows
     (A–F). Outside them the helpers stay total but make no visual promise: an empty list gives `""` and `[]`; a floor band with no band before it is
     labelled `"<min>+"` (`bandScale`: `"<letter> <min>+"`); a floor band inside a merged group keeps its `"below <previous min>"` text in the group's
     label.
3. **Open statuses become exhaustive.** `derive.ts` declares one `Record<FindingStatus, boolean>` (open or not) and exports the derived set as `OPEN_STATUSES`
   (`ReadonlySet<FindingStatus>`); `openCounts` and `trends.ts` both use it. A new `FindingStatus` fails to compile until someone says whether it is open.
4. **Settings values live in `shared/settings.ts`** (runtime module, no Node imports — the `derive.ts` precedent). `BOARD_SETTING_VALUES` holds the three
   ordered value lists `as const`; `DEFAULT_BOARD_SETTINGS` the defaults. `BoardSettings` in `shared/types.ts` is derived from the lists (type-only import), so
   adding a value is one edit. Labels stay in the client (presentation), but as `Record<union, string>` maps, so a new value without a label fails to compile.
   `OverviewSort` (`client/src/lib/rows.ts:3`), `RangePresetId` (`range.ts:4`) and the `RangeValue` preset union (`route.ts:3`) become aliases of the
   `BoardSettings` field types. The sort labels, duplicated today in `BoardPane.tsx:7-11` and `OverviewView.tsx:9-13`, become one map in `lib/rows.ts`.
5. **404 bodies carry `{ message, code }`.** Codes, in `shared/errors.ts` as `ERROR_CODES` (`as const`) with an `ErrorCode` union: `no-such-repo`
   (`rows.service.ts:64`, `registry.service.ts:53`), `no-such-run` (`rows.service.ts:71`), `report-missing` (`rows.service.ts:110`). Messages stay as they
   are — they are what the user reads. `ApiError` gains `code: string | null`, read from the body when it is a string, `null` otherwise. Other 4xx/5xx bodies
   are unchanged (only 404s have a client that branches on them). Nest's own 404 for an unmatched `/api/...` route carries no `code`; the client reads it as
   `null`.

## Non-goals

- No change to grading, scores, band edges, settings values, defaults or any message text. Every rendered string stays byte-identical.
- No codes on 400/409/500 bodies; no general error-code framework.
- No change under `skills/` (`grade.mjs` already exports `BANDS`); `skills/audit/references/dimensions.md` untouched.
- Historical specs that list `/api/meta`'s fields are not rewritten.
- The letter lists that stay hand-written: the `Grade` type (`shared/types.ts:1`) and `CLASS_BY_GRADE` (`client/src/lib/grades.ts:3`). Changing a letter
  is a grading change, out of scope here; changing an edge is what this spec covers.

## Verification

`pnpm typecheck` and `pnpm test` green. The tests that prove the seams: `/api/meta` serves `bands` equal to `grade.mjs`'s `BANDS` mapped to `{ letter, min }`; the
legends render from `meta.bands` (a changed band edge in the test's meta changes the text); trends' aging list and `openCounts` agree for every
`FindingStatus`; PUT accepts every value in `BOARD_SETTING_VALUES` and the settings pane, the Overview sort control and the Trends picker offer exactly those
values; the "Latest run" link follows `code`, not `message`.
