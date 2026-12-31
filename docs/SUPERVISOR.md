# The supervisor's check-in: find the constraint first

The orchestrator starts, reviews and repairs agent work on each host ([AGENTS.md](AGENTS.md)). It doesn't decide what the whole pipeline should do next. That is the supervisor's job: you, or a Claude session you give a recurring check-in (a "backlog commander"). This page is the instruction for that check-in. Paste it into the supervisor's scheduled prompt, or follow it by hand.

## Why this order

An agent pipeline is a line of stages: **issue ready → agent builds → reviewers → repair → merge queue → merged**. At any moment exactly one stage limits how many PRs merge per hour. Work done anywhere else doesn't raise that number. It only adds open PRs that go stale. The check-in therefore finds that one stage and puts every free agent, repair lane and CI runner behind it. Four standard ideas are combined here:

| Idea | From | What it means here |
|---|---|---|
| Find the constraint and subordinate everything to it | Theory of Constraints | Each check-in acts on one stage, the first empty one counted from the merge end |
| Pull, with a work-in-progress limit | Kanban | Finish the PRs nearest to merging before starting new issues. Keep a cap on active PRs |
| Critical path first | Project scheduling | Rank a ready issue by how many open issues it unblocks, not by its number or age |
| Work stealing | Parallel schedulers | A free host takes work that a busy or paused host is sitting on |

Idle CI runners or idle agents are not a problem by themselves. They only tell you the constraint is somewhere upstream of them.

## Before each check-in: read the state

Read these once, then decide. All of it comes from GitHub, so keep the calls few (every host and the supervisor usually share one account's API limit).

1. **Hosts.** Each host's `mc:orchestrator` heartbeat issue: when it last wrote, its agents and their states, its queue, and the newest lines of its log. Note any host that is paused for Claude's usage limit, paused by `maxRunsPerHour`, or on `hold`.
2. **Default branch.** Whether its required checks are green.
3. **Merge queue.** What is in it, and whether a queue run just failed.
4. **Open PRs.** For each: CI on its head, conflicts, `review:*` labels on its issue, `mc:hold`, and whether it adds a migration or touches files another open PR touches.
5. **Open issues in the milestones you are shipping.** Open "blocked by" links, open sub-issues, `mc:paused`, `agent:*` and `agent-state:*` labels.

## The six steps

Walk the steps in order. **Act at the first step whose condition is true, do everything that step asks, then go on down the list only for work that doesn't compete with it.** A red default branch comes before all six: fix it or confirm a fixer is on it, because nothing merges and nothing is repaired until it is green.

### 1. The merge queue has room: fill it

*Condition: fewer PRs are queued than your queue limit (3 is a good default), and at least one PR is ready.*

A PR is ready when its own CI is green on its current head, it has no conflict, and all three reviewers passed that head. Queue ready PRs until the limit is reached, in this order: PRs that open issues are blocked by, then your module priority, then the least file overlap with what is already queued. Queue at most one PR that adds a database migration, and only when it sits on the default branch's single migration head. Never queue straight after a push: wait for CI on the new head first, or the queue tests the old one.

### 2. Nothing is ready: finish the PRs nearest to merging

*Condition: the queue has room and no PR is ready.*

Pick the **3 to 5 open PRs closest to merging** (fewest failing reviews, then fewest failing checks, then smallest conflict). These are the fast lane. For each:

- Do the mechanical work yourself instead of waiting for its agent: merge the default branch in (never rebase), point its migration at the current head, regenerate lockfiles. Run the quick checks, push, and let CI run.
- Put `next:1` to `next:5` on their issues, so the orchestrator fixes them at once without waiting for a repair lane. Remove the label when the PR is queued.
- Leave every other failing PR in the repair queue. If CI runners or repair lanes are short, add `mc:hold` to PRs outside the fast lane and `mc:paused` to their issues until the fast lane has merged. Say on each issue why, and undo it afterwards.

### 3. Work is claimed but nobody is working on it: free the claim

*Condition: an issue or PR has an `agent:*` label, and its agent has produced nothing for longer than `stallMinutes`, or its host is paused, offline, or failed to start it (the heartbeat log says "skipped" or "couldn't start" for it more than twice).*

Release the claim so a free host takes it: post the `agent-release:` comment for the claiming agent's id (the repo's `release.sh` does this), remove `status:in-progress`, the `agent:*` and `agent-state:*` labels and the assignee, then add `mc:queued` again. Also remove `mc:queued` from an issue that an agent already holds: every host tries to start it on each pass and loses the claim ("skipped: another agent claimed it first"), which fills the log and uses GitHub API calls for nothing. Don't release an issue whose agent is waiting on the maintainer's answer; that belongs to step 5.

*Not automatic yet.* Today the supervisor does this by hand. The orchestrator change that would do it (a host takes over a claim another host has held idle for `stallMinutes`) is not built.

### 4. Agents are free and nothing above needs them: start the issue that unblocks the most

*Condition: a host has free slots, the active-PR cap has room, and steps 1 to 3 left nothing for those slots.*

Among issues that are open, unpaused, unclaimed, and have no open blocker or open sub-issue, queue the one with the most open issues behind it (count its dependants, and theirs). Break ties with your milestone and module priority, then the lowest number. Queue one issue per free slot, not more. Auto-dispatch may skip protected modules, so add `mc:queued` to those by hand.

If no issue qualifies, don't invent work. Look at what the blocked issues wait on: usually one open PR (make it fast lane in step 2), a design, or the maintainer (step 5).

### 5. The pipeline waits on a person: ask once, in one place

*Condition: an issue is `needs-you`, a PR the supervisor may not merge is waiting (design or decision docs, anything on a protected path), or a "blocked by" link points at something only the maintainer can close.*

Collect every such item into **one list** for the maintainer, at most once an hour, each as one line: what you need, your recommendation, and what it unblocks. Lead with the item that unblocks the most. Don't decide protected topics yourself and don't remove blocker links yourself. Keep working on the other steps while you wait.

### 6. A host has hit a limit: move its urgent work

*Condition: a heartbeat log shows Claude's usage limit, or the `maxRunsPerHour` pause, on a host that holds fast-lane work.*

The orchestrator already pauses that host and resumes it at the reset time. If the pause is longer than about 15 minutes and the host holds a fast-lane PR or the issue that unblocks the most others, release that claim as in step 3 so another host takes it. Leave its other work to resume by itself. If the same host hits the limit twice in an hour, lower its agent count or give it its own Claude sign-in (the hosts of one Claude plan share its limits), and tell the maintainer.

*Not automatic yet*, for the same reason as step 3.

## After each check-in

- Subscribe to every PR you queued or pushed to, so a merge, an ejection or a CI result wakes you between check-ins.
- Write down, for the next check-in, which step you acted at and what you expect to be true next time. If the same step is the constraint three check-ins in a row, tell the maintainer what would remove it.
- Report to the maintainer only a result, a blocker, or the step 5 list. "Nothing changed" is not a report.

## Rules that hold at every step

- Never merge a PR directly, skip or weaken a test, rebase or force-push someone else's branch, or create issues for follow-ups, unless the maintainer asked for exactly that.
- The supervisor's comments are posted from the maintainer's account, so start worklog comments with `agent-log:`. A plain comment is read as the maintainer's decision and resumes the agent, so use one only to pass on what the maintainer actually decided, or to ask an agent to merge the base branch and fix named findings.
- A pause, hold or release made by the supervisor is temporary. Record it where the next check-in will see it, and undo it when its reason is gone.
