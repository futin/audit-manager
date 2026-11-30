# Audit — lookout — 2026-10-15 (deep, fe-be + bugs)

Tier: deep · Dimensions run: fe-be, bugs · Not requested: architecture, db, tests, docs, security · Census: 269 files, 33,153 LOC (ts 15,173 · tsx 8,535 · md 6,120 · css 2,883) · Prior report: [2026-10-15-audit.md](2026-10-15-audit.md) (quick tier)

## Report card

| Dimension | Grade | C / I / M | Note |
|---|---|---|---|
| architecture | — | — | Not requested (this run: /audit deep fe-be,bugs) |
| fe-be | D | 0 / 1 / 7 | score 10; 5 still open from the quick audit |
| db | — | — | Not requested (this run: /audit deep fe-be,bugs) |
| tests | — | — | Not requested (this run: /audit deep fe-be,bugs) |
| docs | — | — | Not requested (this run: /audit deep fe-be,bugs) |
| bugs | C | 0 / 1 / 3 | score 6; 1 still open from the quick audit |
| security | — | — | Not requested (this run: /audit deep fe-be,bugs) |

**Overall: C.** Worst grade is D (fe-be), held by one of the two dimensions run, so it bumps one letter to C.

## Critical findings

None.

## Important findings

Important | bugs | client/src/screens/ActionSheet/ActionSheet.tsx:46 | When an input action makes the app drop the row or action it ran on (approve/reply clears the item), the user is left on "This no longer exists" instead of going back to the board | server/src/actions/actions.service.ts:73 waits for `poller.refreshNow(tileId)`, which publishes the refreshed `tile` event, before it sends the HTTP response. So the stream delivers the new data first. ActionSheetRoute then re-evaluates `row`/`action`, hits `return <NotFound />` at :46 and unmounts ActionSheet, which sets `live.current = false`. The success branch at :111 (`else if (live.current) close()`) then skips navigation, and nothing else returns the user to the board.

**Failure scenario.** User opens a row action with an input (approve / reply), sends it, and the app drops that row in its refreshed data. The SSE `tile` frame lands before the POST resolves, the route swaps to "This no longer exists", and the success path never navigates — the user is stranded on a not-found screen with a link to the first board, which may not be the board they came from. **Fix direction:** navigate on success regardless of `live.current` (or have ActionSheetRoute keep rendering the sheet while a send is in flight / route back to the originating board when the row disappears after a send). Add a test where the store drops the row between send and response.

**Verification:** UPHELD — actions.service.ts:73 awaits poller.refreshNow -> fetchOnce, which publishes the tile event (poller.service.ts:255) and stream.controller.ts:80 writes the SSE frame before the HTTP result returns at :77. The store applies it (store.ts:43), ActionSheetRoute returns <NotFound /> at :46, ActionSheet unmounts and its cleanup sets live.current=false, so the success branch at :111 skips close(). NotFound only offers a "Back to {first board}" link. The race is very likely, not guaranteed (separate connections), and only when refreshed data drops the row/action. No test covers it: ActionSheet.test.tsx:106 uses a stub store that never changes.

## Minor findings

| Severity | Dimension | Location | Claim | Status |
|---|---|---|---|---|
| Minor | bugs | `client/src/screens/AddApp/AddApp.tsx:51` | Edit app keeps a port override for a machine that is removed or renamed while the form is open; the form sends it but cannot show it, so Save fails until the user leaves | unverified |
| Minor | bugs | `server/src/prober/prober.service.ts:153` | A machine registered by tailnet IP (the spec's form for manual entries) is never matched to its tailnet device. It never gets the tailnet online dot or the "not running" state, and Add machine never marks it as added. | unverified |
| Minor | fe-be | `client/src/screens/TileSettings/ParamField.tsx:74` | Tile settings keeps a stored choice value that the app's static options no longer list ("so it is not lost by looking"). The hub refuses that same value on save. A user who opens such a tile only to change its size or title gets 400 "invalid value for param X" and cannot save until they pick a different option. | unverified |
| Minor | fe-be | `client/src/screens/TileSettings/TileSettings.tsx:26` | Several tile rules are hand-copied in the client even though shared/tiles.ts exists so that "neither copies the numbers": the max-rows range, the 40-character board name limit and the poll-interval clamp. If the server bound changes, the stepper offers values the hub rejects with 400, or the tile's stale timing stops matching the real poll interval. | unverified |
| Minor | fe-be | `server/src/poller/poller.service.ts:15` | Fixing an app's port, token or a machine's host through Edit app or Edit machine does not refresh the tiles. The client keeps showing the old failure (for example "<app> answered 401" after a token is added) until the key's next tick, up to refreshSeconds, while the dock already shows the pair online from the re-probe. | unverified |

Notes: `server/src/poller/poller.service.ts:15` shares its root cause with the still-open `poller.service.ts:182` finding (issue #7): `schedule()` returns early with an unchanged interval, so neither a new tile on an existing key nor a registry edit triggers a fetch. `client/src/screens/TileSettings/TileSettings.tsx:26` extends the duplicated-rules finding tracked in issue #9.

## Still open from last audit

- `server/src/main.ts:11` — LOOKOUT_PORT and LOOKOUT_VIEWER_PORT are read differently in three places, so an empty value puts the hub on a random port while the tailnet serve and the Vite proxy still target 4340 (bugs, Minor)
- `server/src/poller/poller.service.ts:182` — A tile placed on a poll key that is already being polled, or PATCHed to params that match another tile's key, gets no `tile` stream event until that key's next timer tick (up to 3600 s). Until then the client shows a skeleton or the result for the old params, while a fresh snapshot would show the right result. (fe-be, Important)
- `client/src/api/client.ts:26` — The request shapes for POST /api/preview (`PreviewBody`) and GET /api/options (`OptionsQuery`) are defined only in the client and are missing from shared/api.ts. The server parses both as untyped Record<string, unknown>, so the compiler checks neither contract. (fe-be, Minor)
- `client/src/screens/Settings/Settings.tsx:58` — Neither side imports the shared `HasTilesError` type (shared/api.ts:146) for the 409 removal contract. If either side renames `tiles`, nothing fails to compile and the "Removes N tiles" confirmation silently stops appearing. (fe-be, Minor)
- `client/src/screens/registryForm.ts:6` — The id rule and the port rule are copied by hand on each side instead of living in shared/. If one copy changes, the client form accepts ids or ports the hub rejects with 400, or blocks ones the hub would accept. (fe-be, Minor)
- `server/src/widgets/widgets.controller.ts:17` — Copy meant only for the UI ("Couldn't load options") is hard-coded on the server, and the client keeps its own copy. The client never reads the server's string for this route, so the server copy does nothing and can drift from what the screen shows. (fe-be, Minor)

## Refuted

None.

## Not covered

- Dimensions not requested this run: architecture, db, tests, docs, security — see the quick report for their grades.
- Deep scope was the 112 non-test `.ts`/`.tsx` files under client/, server/, shared/ and scripts/ (fe-be took the 109 outside scripts/). Excluded on purpose: test files, CSS modules, docs, and test/ (fixture app, integration, e2e).
- bugs ran as two shards (client 55 files; server + shared + scripts 57 files); each treated its shard as complete, so a bug that needs both halves read together could be missed by bugs (fe-be read both sides).
- No auditor hit its 15-line cap. `inventory.skippedForSize` = 0. No census section failed.
- `meta.priorAudits` was empty because `audits/` is untracked (the census lists tracked files only); the prior report's fe-be and bugs lines were passed to the auditors by hand.
