# Claim pipe escape — design

Backlog #55. An auditor's finding line is `<severity> | <dimension> | <file>:<line> | <claim> | <evidence>`, and SKILL.md step 4 splits it on the first four
`|`. A `|` inside the claim therefore becomes the fourth separator: the claim is cut there and its tail is glued onto the evidence. The line still parses, so
the corruption is silent (observed in `audits/2026-12-01-audit-4.json`, finding `F-20261201T181922-c09911f-3`, whose claim quoted the regex `(md|json)`).

## The one change to `skills/audit/references/dimensions.md`

`dimensions.md` is the auditors' contract and changes only with a spec. This spec changes exactly one thing in it: in each of the 8 `### Output contract`
sections, right after the format line, the same sentence is added:

> A `|` inside `<claim>` is written `\|`; the evidence, last on the line, may hold a plain `|`.

Identical text in all 8, so `grep -cF` counts it. Nothing else in the file moves. The sha256 pinned by `skills/audit/test/skill-doc.test.mjs` is updated to the
new file's hash.

## What reads the escape (SKILL.md, not part of the contract)

- Step 4's parse rule treats a `|` as a separator only when it is not written `\|` and not inside a matched pair of backticks, then unescapes `\|` in the claim
  and evidence. The backtick rule recovers auditors who quote code without escaping; a bare pipe in claim prose outside backticks still mis-splits, which is
  why the contract asks for the escape.
- Step 3b's known-findings splice writes each `|` in a stored claim as `\|` (unless inside a backtick pair), so a prior finding is handed back in the same
  format the contract asks auditors to write.
