# Backlog

This repo's backlog lives in GitHub issues, not in files. `backlog/source.json` (`{ "kind": "github", "repo": "futin/audit-manager" }`) points the
backlog-manager tools at the tracker, so this folder holds only that marker and this README — every item is an issue in `futin/audit-manager`.

| Type     | Label           | Lifecycle                                                                 |
|----------|-----------------|---------------------------------------------------------------------------|
| bug      | `type:bug`      | open issue → closed when its fix merges                                   |
| idea     | `type:idea`     | open issue → promoted into a task by a groom                              |
| task     | `type:task`     | open issue → closed when its work merges                                  |
| refactor | `type:refactor` | open issue → promoted into a task by a groom                              |
| rejected | its `type:*`    | closed as out of scope                                                    |

An item is named by its issue number: `#31`, `31` and the URN `gh:futin/audit-manager#31` are the same item. New items are filed with `/backlog-capture` or
the issue forms under `.github/ISSUE_TEMPLATE/`, each of which applies its `type:*` label.

Every read and write goes through the backlog-manager API on this machine, which holds the GitHub credential, so the stack must be running. Work in progress is
recorded on the issue itself: `start <id> --as groom|execute` posts a claim comment that a heartbeat keeps fresh (a claim reads stale after 15 minutes), and
two labels guard an item from being worked twice — `plan-review` (a plan written unattended, waiting for a person) and `in-review` (a PR is open for it). A
PR whose body says `Closes #<n>` closes the issue when it merges into `main`.
