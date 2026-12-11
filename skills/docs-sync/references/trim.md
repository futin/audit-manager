# Trimming a doc to what earns its place

Reached from SKILL.md step 4b when the checker's `budget: <N> over` section lists a doc, and from a restates-code finding. A trim removes prose that
restates code; it never removes a reason.

## The rule

A section earns its place when it holds at least one of:

1. **Contract** — the shape of something that crosses a boundary the code on one side does not show: a file one component writes and another reads, a CLI or
   HTTP surface another program calls, a format another repo consumes. A field list documenting a persisted or cross-process format is a contract.
2. **Decision** — why something is the way it is: the failure it prevents, the alternative rejected, the invariant that must not be broken.
3. **Operational fact** — what a person or agent must do or know to run, release, recover or configure the system and cannot learn from one file: ports, env
   keys, required CI checks, release steps.

Anything else restates code (what a module does, where files live, call flows, lists of routes, fields or exports the code enumerates). Deleting it loses
nothing. A fact the code does not say is not a restatement and stays.

## Procedure

1. Classify every section of the doc by the rule.
2. Delete restated content. Keep rule-1/2/3 content verbatim where possible; tighten wording only, and never drop a reason.
3. **Edit only the doc, never a source file.** Writing header comments into sources would change other docs' sources and leave them stale.
4. Never split, merge, move or rename docs. Deleting sections inside the doc is the one in-doc exception to *Do not restructure*, and only here.
5. Re-run the checker. Restamp only per the stamp rules: commit the prose first, then stamp, then commit the stamp.

## Attended

Show the cut list per doc and apply it after the user's yes. If the doc still exceeds its cap with only earning content left, offer an exemption: a plan
edit through `references/bootstrap.md` (`budget:` + `budget-reason:` on the doc's `docs:` item), with the user's own reason.

## Unattended

No person answers: `/improve` rounds, an autopilot run, any headless session. Apply the cut list without asking. **Never write an exemption.** Under autopilot,
park the doc with the exemption it would need as the recommended answer. A doc that cannot get under budget without dropping earning content is trimmed as
far as the rule allows and its finding is `skipped` with `needs an exemption: <why>`.
