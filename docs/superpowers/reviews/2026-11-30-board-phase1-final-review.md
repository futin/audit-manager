# Final review — audit board phase 1

Branch `feat/board-phase1`, base `ee03470`, head `5d5fa03`. Reviewed against the spec (`docs/superpowers/specs/2026-11-30-board-phase1-design.md`), the plan
(`docs/superpowers/plans/2026-11-30-board-phase1.md`), `global-constraints.md`, both CLAUDE.md files, the mocks with `00-mock-audit.md`, and the ui-verify report.

Evidence gathered: `pnpm test` → 26 suites, 231 tests, all passing; `pnpm run typecheck` clean; `git status` clean before and after (only this report written).

## Critical

None.

## Important

### I1 — `client/src/lib/api.ts:34-46` — the API-down state never appears behind the Vite proxy

```ts
const text = await res.text().catch(() => '');
let parsed: unknown; let isJson = true;
try { parsed = text === '' ? undefined : JSON.parse(text); } catch { isJson = false; }
if (res.ok) { if (!isJson) throw new ApiDownError(); return parsed as T; }
if (!isJson && res.status >= 500) throw new ApiDownError();
... throw new ApiError(res.status, message);   // "Request failed (500)"
```

- Failure scenario: the Nest API is stopped (or has crashed, or is still starting) while the web container or `pnpm dev:web` is up. Every `/api/*` request goes
  through Vite's proxy, which on `ECONNREFUSED` answers `res.writeHead(500, {"Content-Type":"text/plain"}).end()` — an empty body
  (`node_modules/vite/dist/node/chunks/dep-BK3b2jBa.js:61783`). An empty body takes the `text === ''` branch, so `isJson` stays `true`, the `!isJson` guard is
  skipped and the client throws `ApiError(500, "Request failed (500)")`. The spec §8 state — "The board API is not reachable." with **Retry**
  (`components/ApiDown.tsx`, `App.tsx:36`) — is only reached when `fetch` itself rejects, which never happens behind the proxy. In practice the user sees a bare
  "Request failed (500)" in the rail, RunView and TrendsView with no Retry, in exactly the deployment the spec targets (compose / tailnet through Vite).
- Plan alignment: Task 7 says "a network failure or a non-JSON 5xx from the proxy throws `ApiDownError`". An empty 5xx is a non-JSON 5xx; the implementation
  contradicts the plan.
- Test gap: the only API-down test (`test/client/app-shell.test.tsx:69`) mocks a rejected `fetch`, the one path that does not occur in deployment. There is no
  direct test of `api.ts`.
- Fix: treat `res.status >= 500 && (text === '' || !isJson)` as `ApiDownError` (optionally also 502/503/504 regardless of body). Add `test/client/api.test.ts`
  covering: empty-body 500 → `ApiDownError`; non-JSON 502 (`text/html`) → `ApiDownError`; JSON 500 `{ message: "boom" }` → `ApiError(500, "boom")`; JSON 404
  `{ message }` → `ApiError(404, message)`; rejected `fetch` → `ApiDownError`; 200 with non-JSON body → `ApiDownError`; 204/empty 200 → `undefined`.

## Minor

Recommended in the same fix round (cheap, and the first contradicts an invariant the branch otherwise holds):

- **M1 — `server/src/rows/rows.service.ts:99-107` — the report route follows a symlinked `.md`.** Records are `lstat`-checked in `reader.ts:61-63` and symlinks
  skipped, but the report route reads the sibling `<stem>.md` with `readFileSync`, which follows a symlink. Scenario: `audits/2026-11-01-x.md` is a symlink to a
  file outside `audits/` (or outside the mounted projects root inside the read-only mount); `GET /api/rows/:id/runs/:runId/report` serves its contents. Loopback
  bind limits the blast radius, hence Minor, but it is a one-line fix: `lstatSync(p).isFile()` else 404, plus an e2e test with a symlinked `.md`.
- **M2 — `test/server/registry.e2e.test.ts:104-110` — vacuous "never writes into the repo" test.** It asserts `audits/` exists, which `makeRepo` created itself;
  it would pass if the server wrote anywhere. Replace with a recursive before/after listing (names, sizes, mtimes) of the fixture repo across `GET /rows`,
  `GET /registry`, `GET /runs`, `GET /report` and `DELETE /registry/:id`, or drop it.

Other Minors (fine to defer):

- **M3 — `client/src/views/Run/FindingDetail.tsx:46`** uses `f.verification ?? …`; the fixture and `runjson` write `verification: ""`, so the Verification section
  renders empty instead of the "Not verified — …" / "—" fallback. Use `||` (or `?.trim() ||`).
- **M4 — `client/src/views/Trends/AgingList.tsx:33`** `daysBetween(firstSeen, today)` goes negative when a run is dated in the future (clock skew, hand-edited
  filename). Clamp at 0.
- **M5 — `client/src/views/Trends/OpenBars.tsx:37`** `Math.round` can give a 0 px segment for a non-zero count in a tall bar, so a single Critical disappears.
  Floor at 2 px when `n > 0`.
- **M6 — `server/src/registry/registry.service.ts:31`** passes `name`/`scope` through unvalidated. A hand-edited entry without `name` makes the client's
  `sortRows` byName (`a.name.localeCompare`) throw; there is no React error boundary, so the whole board goes blank. Fall back to `basename(path)` server-side.
- **M7 — `shared/derive.ts:25`** `mode[k].mode` throws on a `null` entry in a malformed record's `mode` map; because it runs inside `/api/rows`, one bad file 500s
  the overview for every repo instead of being skipped. Guard with `?.` or have `validateRun` reject it.
- **M8 — `server/src/main.ts`** binds `127.0.0.1` by default but has no `Host` allowlist on Nest; a DNS-rebinding page could read `/api/*` when the API port is
  reachable directly. Vite's `allowedHosts` covers the proxied path only. Hardening note; the spec accepts no auth on loopback.
- **M9 — `client/src/App.tsx:68`** falls back to `'last10'` while the spec default is `last5`. Unreachable today (settings always carry a value) but wrong if hit.
- **M10** — dead `ageLabel` helper left after ae13286; Dockerfile comment about git/census is inaccurate; a carried `null` grade renders an empty chip; `folderFound`
  uses `existsSync` while the reader uses an `isDirectory` check, so a regular file at the registered path shows "folder found" with zero runs.

## Commit ae13286 (`fix(board): match the mocks`) — reviewed

The 21 visual fixes are sound and consistent with the mocks and `00-mock-audit.md`: tint tokens defined under `:root, [data-theme]` via `color-mix`; `.shell`
inset and the rail no longer sticky; `scopedName` removed (it double-appended the scope — a real bug fix); Facts split into `rv-facts-main` plus a right-aligned
chip; RepoHeader spacer removed; Not covered as a collapsed `<details>`; Trends chip label built from columns; OpenBars stacking C, I, M via `column-reverse`;
aging shows day count over unit with "since" through `formatDay`; matrix columns fixed at 104 px; Settings icons and ellipsized paths; DatePicker anchored
`right: 0` with blank out-of-month cells (this also resolves the T8 out-of-month focus item). Tests were updated alongside, and ui-verify ran after it with PASS.
Only nits: it left `ageLabel` dead (M10), and its co-author trailer names a different model than the session (process only).

## Constraint checks

- skills/ zero-dependency: `skills/audit/register.mjs` and its tests import `node:` built-ins only; no `dependencies` added to the root `package.json`. OK.
- realpath main guard: `register.mjs`, `bin/tailnet.js:262`, `bin/plugin-sync.js:244` all resolve `process.argv[1]` via `fs.realpathSync`. OK.
- `skills/audit/references/dimensions.md`: untouched. OK.
- SKILL.md §6 step 6 (register) and §0 resume edits present, with skill-doc tests; `docs/run-json.md` updated; CLAUDE.md lines replaced per spec;
  `marketplace.json` keeps `"./"` (R1); README carries the sparse command, register usage and tailnet. OK.
- Prose wrap: new authored text within 160 columns (plan lines were rewrapped on main in `7ede044`). OK.
- Registry handling: missing → empty board with banner; unreadable/malformed → banner, no crash; folder gone → row marked, no 500; md-only repos → runs with
  report only; malformed records skipped. Timezone: `daysBetween`/`addDays` on UTC midnights, filename dates parsed as UTC. Path traversal: row ids are
  `sha256(path).slice(0,12)` and `runId` is matched by equality against listed files, never joined from the URL. OK apart from M1.

## Deferred / parked items triage (progress.md)

| Item | Decision | Reason |
| --- | --- | --- |
| T1 ×3 (scaffold nits) | Stay deferred | Cosmetic / tooling; no user effect. |
| T2 ×5 (shared derive nits) | Stay deferred | No behaviour change at current inputs. |
| T3 compose `0.0.0.0` inside container check | Stay deferred | Host publish is `127.0.0.1`; container-internal bind is required for the publish to work. |
| T4 vacuous "never writes" test | Fix or drop in the fix round (M2) | Gives false assurance on a spec guarantee; not blocking alone. |
| T4 unvalidated `name`/`scope` | Stay, or add basename fallback (M6) | Only hand-edited registries hit it; `register.mjs` always writes both. |
| T4 meta reads `package.json` per request | Stay deferred | Single-user board; negligible cost. |
| T4 no RED run recorded | Noted | Process; tests do fail on the behaviours they name (spot-checked). |
| T5 ×4 (rows service nits) | Stay deferred | Null `mode` entry noted as M7 with its blast radius. |
| T6 symlinked `.md` not `lstat`-checked | **Fix before merge (M1)** | Cheap; serves a file outside `audits/`; contradicts the reader's lstat invariant. |
| T6 duplicated `OPEN` set | Stay deferred | Trivial duplication, both copies identical. |
| T6 optional chaining / error mapped to "missing" / NaN rank | Stay deferred | `validateRun` guarantees the inputs these guard. |
| T7 no direct `api.ts` test | **Fix now, with I1** | The missing test is why I1 shipped. |
| T7 `saveDisplay` inside updater, long lines, `localStorage.clear` in tests, rail null test | Stay deferred | No user effect. |
| T8 Esc on the date chip | Stay deferred | Opening moves focus into the grid, where Esc works. |
| T8 `aria-disabled` on out-of-range days | Stay (intentional) | Keeps them focusable for keyboard navigation. |
| T8 `hasSelectable`, ArrowUp assert, `monthGrid` 1–12 | Stay deferred | Test-quality / defensive nits. |
| T8 out-of-month `onFocus` | Resolved | ae13286 blanks out-of-month cells. |
| T9 | Stay deferred | No user effect. |
| T10 | Stay deferred | Impossible state given `validateRun`. |
| T11 failed `/runs` fetch | Stay deferred | Same row data already loaded; an error message shows, not a blank page. |
| T11 0 px segment | Stay, or 2 px floor (M5) | Visual only. |
| T11 rest | Stay deferred | No user effect. |
| T12 no refetch after failed DELETE | Stay deferred | 404/409 message shows in place; leaving and returning refreshes. |
| T12 stale save error, sort setting vs picked sort | Stay deferred | Edge interactions with a visible, recoverable outcome. |

## Declined to judge

- DNS rebinding beyond the hardening note in M8 — the spec explicitly accepts no auth with loopback binds.
- Overview live refresh without a reload — spec is silent; a reload to see new runs is a reasonable expectation for phase 1.
- Calendar-invalid filename dates (e.g. `2026-02-31`) — the skill only writes valid dates.
- Duplicate `runId`s across files in one `audits/` — the skill's naming makes them impossible.
- Pixel fidelity against the mocks — ui-verify PASS covers it.
- Docker image build and `compose up` — not run per the read-only/no-servers rule; T3 note stands.
- Mock-vs-spec choices recorded in `00-mock-audit.md` and the ui-verify deviations — decided upstream.
- The model name in ae13286's co-author trailer — process only, no code effect.

## Verdict

**Ready to merge: with fixes.** Fix I1 (with direct `api.ts` tests) before merge; M1 and M2 are cheap and recommended in the same round. Everything else can
stay deferred.

## Fix wave

Fixed in 08458c6 (`fix(board): address final review`): I1, M1–M7, M9, M10. M8 deferred (spec accepts no auth on loopback). Scoped re-review: all addressed;
two new Minors deferred — AgingList computes daysBetween twice per item; the 204 / empty-200 path has no test (behaviour unchanged).
