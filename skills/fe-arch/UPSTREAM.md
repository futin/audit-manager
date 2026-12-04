# fe-arch — upstream provenance

- **Source:** [`Pythoughts-labs/react-frontend-skills`](https://github.com/Pythoughts-labs/react-frontend-skills), path `skills/feature-arch/`.
- **Pinned commit:** `d21b8fc0588601020c15e618446be9ac0ac5fc45`, committed 2026-12-02. Upstream changes after it are not tracked.
- **License:** MIT, "Copyright (c) 2026 Mohamed Elkholy (PyModel)"; the full text is in [`LICENSE-upstream`](LICENSE-upstream).
- **Copied verbatim:** the 42 rule files under `references/` (struct 6, import 6, bound 6, fquery 6, fcomp 6, fstate 5, test 4, name 3).

## Deviations

1. `SKILL.md` is rewritten: name `fe-arch`, our trigger description, the measure → rules → conventions → sort procedure and the "a measurement is not a
   finding" guard. Upstream's rule-category table and quick reference are kept.
2. Upstream `SKILL.md`'s "When to Apply", "How to Use" and "Related Skills" sections were dropped.
3. The cross-reference to sibling skills we do not ship (`nextjs`, `typescript`) at `references/import-public-api.md:37` is left as is.
4. `tools/fe-metrics.mjs` and `test/` are ours.

## Adding a rule

Add `references/<prefix>-<name>.md` (an existing prefix, or a new one with its own row in the category table), add one line for it to `SKILL.md`'s quick
reference, and add a deviation line here naming it.
