# Health score — real-data check (plan Task 10)

Date 2026-12-01. API built from this branch at 1b4f245 (`pnpm run build:server`) and started on port 4399 against the real registry (`~/.audit-manager`), then
stopped by its recorded pid. Raw responses are not kept; the numbers below are copied from them.

## `/api/rows` — every row loads

| Repo | state | unreadable | latest overall |
|---|---|---|---|
| claude-agents-dashboard | ok | `[]` | A 90, regraded, report printed F |
| ixray | ok | `[]` | D 52, held by bugs, regraded, report printed F |
| lookout | ok | `[]` | A 96, regraded, report printed C |

No run of the three repos failed to load.

## ixray `/trends?last=all` — the four imported deep audits

| Run | overall | regraded | +new | −resolved |
|---|---|---|---|---|
| 2026-11-06 | E 42 | yes | 85 | 5 |
| 2026-11-09 | C 65 | yes | 53 | 111 |
| 2026-11-17 | E 44 | yes | 42 | 50 |
| 2026-11-27 | D 52 | yes | 69 | 22 |

Expected (spec, *Tests*): E 42, C 65, E 44, D 52 — **matches**. The 27 Nov per-dimension scores are architecture 49, fe-be 91, db 52, runtime 52,
tests 52, docs 79, bugs 37, security 99, the spec's own overall-table row (mean 64, held to 52 by bugs).

## Other repos (for the record)

- claude-agents-dashboard, 10 runs oldest first: D 50, D 53, B 88, A 92, B 89, D 55, C 68, B 78, A 92, A 90 — all regraded; db never ran (`–`).
- lookout, 5 runs: B 85, C 69, A 96, A 91, A 96 — all regraded; carried cells (not run that time) carry their last score.
