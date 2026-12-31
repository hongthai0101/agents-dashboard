# AI-DLC: how a team ships with Mission Control

This is a development life cycle for teams whose code is mostly written by Claude agents. People decide what to build and
settle what only they can settle. Agents build, review, fix and merge. It works for one person with a laptop or for
several teams with a rack of servers: the process is the same, and everything that differs is configuration.

**To adopt it,** paste this into Claude Code on your own machine, with your project's folder filled in:

```
Follow https://github.com/pestack26-dev/agents-dashboard/blob/main/AI-DLC.md to set up AI-DLC for <project-folder>, then be my Cockpit.
```

Use the same prompt every time you come back: once a project is set up, it goes straight to the Cockpit.
**Claude: your steps are in [Set it up](#set-it-up-steps-for-claude).** The rest of this page explains the process to people.

> **Status: proposed design.** Each part says whether it works **today** or is still **to build**.
> [What exists and what doesn't](#what-exists-and-what-doesnt) lists them all. Setting names marked *to build* may change.
>
> "AI-DLC" is also the name of a method published by AWS. This document is Mission Control's own process, not that one.

## Set it up: steps for Claude

You were given this page and a project folder. Do these in order. Ask before every step that writes to GitHub or changes the
machine outside the project folder, as [AGENT.md](AGENT.md#rules-for-you) says.

1. **Get this repository and read it from disk,** because a web fetch may shorten pages. Use the clone in `~/agents-dashboard` if
   there is one (`git pull --ff-only`), otherwise
   `git clone https://github.com/pestack26-dev/agents-dashboard ~/agents-dashboard`. Then run `npm install` there.
2. **Look at the project.** Its folder needs a GitHub remote, and `gh auth status` must show an account that can write to it. If
   either is missing, say what to do and stop.
3. **Is it set up already?** It is if the default branch has `.github/control-center.json` with `agents.dispatch: true` and an open
   issue has the label `mc:orchestrator`. Then skip to step 8.
4. **Ask everything at once,** with your recommendation for each:
   - Where do agents run: this machine, or another one? (Start with this one.)
   - How many at once? (2.)
   - May the Cockpit settle routine questions itself? (Yes. Scope, protected topics and access always wait for the owner.)
   - Any topics to add to the protected ones? (Save this answer and the one above as [docs/COCKPIT.md](docs/COCKPIT.md) says.)
   - Which documents hold the product spec, the design and the engineering rules?
5. **Write the config** on a branch in the project: the `agents` block and the start script from
   [AGENT.md, step 4](AGENT.md#4-turn-on-agents-in-the-repository), with these choices:
   - `maxFixRounds: 2`, which makes three review rounds.
   - Leave `autoProceed` out. With it, agents go ahead without the Cockpit or the owner.
   - Leave `autoMerge` out. Offer it after the first few pull requests went well.
   - `reviewers.<kind>.sources` with the documents from step 4.

   Show the owner the diff, then open a pull request. It must be merged before agents can start.
6. **Prepare the agent host and start the orchestrator:** [AGENT.md, steps 5 and 6](AGENT.md#5-prepare-the-agent-host). If the host
   is another machine, give the owner the commands to run there. Check that its heartbeat says online.
7. **Offer the dashboard,** which shows all of this on one screen: [AGENT.md, steps 2 and 3](AGENT.md#2-github-token-for-the-web-app-the-user-does-this).
   It is optional: agents and the Cockpit work without it.
8. **Be the Cockpit.** Read [docs/COCKPIT.md](docs/COCKPIT.md) and follow it from here on. After a new setup, suggest one small,
   well-specified issue as the first run and follow it to the merge together.

Report what you set up, what you checked, and what is left. Don't describe a part marked *to build* as working.

## The cycle

```
 COCKPIT  (an owner + Claude)             MISSION CONTROL  (agents on your hosts)
 ───────────────────────────             ───────────────────────────────────────
 1 Shape     idea → design → spec
 2 Queue     order, machine  ──────────▶ 3 Build    one agent, one worktree, one PR
                                              │
 Answer   ◀── questions, also in Slack ───────┤
          ─── answer or decision ────────────▶│
                                              ▼
                                         4 Review   3 independent reviewers, up to 3 rounds
                                              │     findings go back to the same agent
                                              ▼
                                         5 Merge    when nothing blocks it
                                              ▼
 6 Release   a person approves production ◀───┘
```

GitHub is the only thing in between. Every request, question, answer, verdict and decision is an issue label or comment, so
any machine can stop without losing state and anyone can see why something happened. (Mission Control also supports GitLab
today, see [docs/GITLAB.md](docs/GITLAB.md). The new parts below are designed for GitHub first.)

## Roles

| Role | Who | Does |
|---|---|---|
| **Owner** | A person. Every issue has one: whoever opened it, or the login in its `mc:owner:<login>` label | Decides scope, answers what waits for them, approves releases |
| **Cockpit** | A Claude Code session on the owner's own machine | Designs with the owner, writes and queues issues, researches agents' questions and settles the routine ones |
| **Orchestrator** | The Mission Control process on each host | Starts agents and reviewers, runs the fix loop, merges |
| **Author** | One Claude agent per issue | Writes the code and tests, opens the PR, fixes findings |
| **Reviewers** | Three fresh Claude sessions per round: spec, UI, code | Try to find what is wrong. They never see the author's reasoning |

The Cockpit runs beside the owner on purpose: whatever is settled for them, they see it happen. The price is that a sleeping laptop
answers nothing, so questions wait until it wakes. The agents' hosts keep working on everything else, and
[Slack](#questions-in-slack-optional) will reach the owner meanwhile.

## 1. Shape: from idea to an issue an agent can build

In the Cockpit, the owner and Claude explore the idea, make a clickable design where there is something to see, and write the
issue. An issue is **ready** when a stranger could build it from the issue alone:

- [ ] The problem and who has it, in the first paragraph.
- [ ] Acceptance criteria that a test or a screenshot can prove.
- [ ] **Out of scope**: what the agent must not add.
- [ ] The design as files: the HTML and a screenshot of each screen and state, committed to the repository and linked from the
      issue. A Claude Artifact link may be added, but artifacts are private by default, so agents may not be able to open it.
- [ ] "Blocked by" links, and sub-issues if it is more than one PR of work.
- [ ] One owner.

The **scope** of an issue is its acceptance criteria and its out-of-scope list. That definition matters below, because scope is
what an agent may never change by itself.

[docs/MODELLING.md](docs/MODELLING.md) has the labels and milestones, and [docs/COCKPIT.md](docs/COCKPIT.md) is what the Cockpit
follows. *Today.*

## 2. Queue: order and machine

**Order** (*today*). `mc:queued` puts an issue in the queue, and `next:1` to `next:5` say what starts first. Blocked issues
wait by themselves. With `autoDispatch`, idle hosts pick the best ready issue. [docs/SUPERVISOR.md](docs/SUPERVISOR.md) says
how to choose what matters most.

**Machine** (*to build*, except where noted). By default any host may take any issue. To choose, add a label:

| Label | Who may start the issue |
|---|---|
| none | Any host |
| `mc:host:build-1` | Only the host named `build-1` |
| `mc:host:macos` | Any host with the tag `macos` |
| both of the above | Any host that matches either one |

Tags describe what a machine is or has, so issues don't have to name machines that come and go:

```json
"agents": {
  "hosts": {
    "build-1":  { "tags": ["linux", "server"], "maxParallel": 4 },
    "dana-mac": { "tags": ["macos", "laptop"], "maxParallel": 1 }
  },
  "assign": [
    { "label": "area:ios", "host": "macos" }
  ]
}
```

- **Three ways to assign.** Pick a host in **Send to Claude**, add the label by hand (or have the Cockpit do it), or let an
  `assign` rule do it from an issue's label. A label on the issue wins over a rule.
- **An offline host.** The issue waits, and Mission Control says "waiting for build-1, offline for 2 h". It does not move to
  another machine silently: someone chose that machine for a reason. Set `assignFallbackMinutes` to release it to any host
  after that long.
- **Whose machine.** Assignment doesn't override `issueScope`. If a host only works on its own people's issues, assigning
  someone else's issue to it is refused with the reason, so nobody's Claude plan is spent by surprise.
- **Work already started stays put.** Its worktree and session are on that host. To move it, pause the issue (`mc:paused`),
  then assign and send it again. The new host starts a fresh agent.
- **Older hosts.** A host running an older version doesn't know the label and would take the issue. Each heartbeat therefore
  lists what the host supports, and Mission Control offers assignment only when every online host supports it.
- **Capacity.** `maxParallel` is how many agents a host runs. There is no team-wide number to set: capacity is the sum of
  the hosts online. Where a machine also runs CI, set its number low enough to leave room, because CI that queues slows
  every PR.

*Today* there are two narrower tools: `hostMaxParallel` sets the slots per host, and a host started with `--queue <name>` takes
only issues labelled `mc:queued:<name>`. That host takes nothing from the shared queue, which is why `mc:host:` is needed: a
machine should be able to do both.

## 3. Build

The orchestrator claims the issue, makes a worktree and starts one author agent. The agent posts its plan and progress on the
issue, writes the tests with the code, and opens a PR that says `Closes #n`. *Today*, in full: [docs/AGENTS.md](docs/AGENTS.md).

## Questions: who decides, and how they are reached

Only people with write access to the repository can decide anything: comments by others are ignored
([Whose comments count](docs/AGENTS.md#whose-comments-count)).

An agent that is stuck posts an `agent-question:` with its options and its recommendation, then stops. What happens next
depends on the kind of question:

| Kind | Examples | Who decides |
|---|---|---|
| **Routine** | Which library, how to name something, how to handle an edge case the spec implies | The Cockpit researches it and accepts its recommendation at once. The owner can overrule it |
| **Scope** | Adding, dropping or changing an acceptance criterion; building something listed as out of scope | **The owner. It waits, however long that takes** |
| **Protected** | Topics the team lists: by default money, security, production, data deletion, migrations and design changes | The owner. A team may shorten this list |
| **Access** | A missing permission, secret or account | The owner, because no answer from Claude can fix it |

**Keeping scope honest.** The author labels its own question, and an agent that wants to carry on has a reason to call a scope
question routine. So:

1. The Cockpit judges the question by what would change, not by what the agent calls it. If in doubt, it waits.
2. The spec reviewer compares the PR with the issue's acceptance criteria. A difference with no decision by the owner is a
   blocking finding.
3. The Cockpit changes acceptance criteria only after the owner's answer, and that answer is recorded.

**Every answer leaves a trace**: what was decided, by whom (the owner or the Cockpit), the reason and the alternatives, as a comment
on the issue. The decision log records it too. The Cockpit tells the owner about each one, because Claude answering Claude can be
wrong in a way that later passes every review.

*Today:* the Cockpit does this while its session is open. Leave `autoProceed` unset: with it, an agent goes ahead with its own
recommendation after a wait unless the question contains a protected word, and scope is not one of them. *To build:* the
orchestrator knows the kind of each question and enforces that scope waits, whatever the settings.

### Questions in Slack (optional)

*To build.* Slack is off unless a team sets it up. Without it, questions are on the issue, in Mission Control and in the Cockpit, and
an answer in any of them works. With it, they also reach the owner as a direct message, even while their laptop sleeps:

```
 Agent asks on the issue ──▶ its host sends the owner a Slack message
                                   │  the question, the options as buttons, ★ the recommendation,
                                   │  a link to the issue
 Agent resumes ◀── comment on the issue ◀── the owner presses a button, or replies in the thread
```

| Kind | What the owner sees |
|---|---|
| Scope, protected, access | "**Needs you**", with buttons. A reminder after 4 hours, then once a day |
| Routine, settled by the Cockpit | "**Settled**: chose B because …", with an **Overrule** button. Can be moved to a daily digest |
| Routine, and the Cockpit is asleep | After 15 minutes, the question with buttons, so work doesn't have to wait for the laptop |
| Reviews stopped after the last round, or a PR waiting for a person | "**Needs you**", with a link |

- **GitHub stays the record.** Slack only carries messages. The answer is posted on the issue, naming who gave it, and the agent
  acts on that comment. If Slack is down, or a team doesn't use it, answering on the issue or in Mission Control still works.
  The first answer wins, and the Slack message is updated to show it.
- **Nothing to expose.** Hosts use Slack's [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/), an
  outgoing connection that also carries button presses. No public address is needed.
- **Several hosts.** The host that runs the agent sends its question, so it is sent once. Slack may deliver the answer to any
  connected host, which is fine: that host posts it on GitHub, where the right one reads it. Slack allows 10 connections per
  app, so larger fleets let only some hosts listen.
- **Who may answer.** Only the issue's owner, or a deputy the owner has named, matched by Slack user ID. Anyone else's reply is
  declined with a note saying who can answer.
- **What Slack sees.** The question, its options and the issue's title and link. Set `"detail": "link"` to send only the link.

```json
"agents": {
  "slack": {
    "users": { "dana": "U0000000001", "sam": "U0000000002" },
    "deputies": { "dana": ["sam"] },
    "routine": "digest",
    "remindHours": [4, 24]
  }
}
```

The team creates its own Slack app from a manifest this repository will provide. Its two tokens, `SLACK_BOT_TOKEN` and
`SLACK_APP_TOKEN`, live in each host's environment, never in a config file. User IDs belong in the team's own repository or a
private config, as [AGENT.md](AGENT.md#private-information-this-repository-is-public) requires.

## 4. Review: three reviewers, up to three rounds

Each round starts fresh Claude sessions that have not seen the author's reasoning:

| Reviewer | Question | Must use |
|---|---|---|
| **Spec** | Does it do what the issue asks, no less and no more? | The issue, its design files, the decision log |
| **UI** | Does it match the design, and is it good? | The running app, plus the team's design skills |
| **Code** | Is it correct, safe and maintainable? | `/code-review` for bugs **and** `/security-review` for vulnerabilities, which looks for nothing else |

**Rounds.** Round 1 is the first review. If something blocks, the findings go back to the author, who still has its context,
and the fix is reviewed again. After round 3 the issue goes to the owner. *Today:* this is the default, since `maxFixRounds: 2`
means a first review and two fixes. A CI failure sent back to the author uses a round too.

**What blocks.** Only something that breaks the spec, a recorded decision or a team rule, or that would hurt users or the
business. Everything else is a note that doesn't hold up the merge. Design skills nearly always find something to improve, so
their output is sorted the same way: accessibility failures, broken layouts and differences from the design block; matters of
taste are notes.

**Who runs again.** The code reviewer looks at every new commit. The spec reviewer runs again only if it failed. The UI reviewer
is skipped when no screen changed, and its pass stands until one does. *Today*, by default.

**Required skills** (*to build*). A team lists the skills each reviewer must use:

```json
"reviewers": {
  "ui":   { "skills": ["impeccable", "ui-ux-pro-max", "improve-animations", "motion"] },
  "code": { "skills": ["code-review", "security-review"] }
}
```

"Must" is checked, not only requested. A host reports which skills it is missing and doesn't start that reviewer without them,
and a verdict counts only if the session's log shows that each skill ran. The template requires only the two code skills, which
come with Claude Code. Design skills are third-party code that runs on your hosts, so a team chooses its own, pins their
versions, and reads any hooks they install. The names above are examples:

| Skill | From | Used for |
|---|---|---|
| `impeccable` | [pbakaus/impeccable](https://github.com/pbakaus/impeccable) | Its `critique` and `audit` of the changed screens |
| `ui-ux-pro-max` | [nextlevelbuilder/ui-ux-pro-max-skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill) | Layout, type, colour and accessibility rules |
| `improve-animations` | [emilkowalski/skills](https://github.com/emilkowalski/skills) | Its `review` of motion in a diff, which ends in Block or Approve |
| `motion` | [Motion AI Kit](https://motion.dev/docs/ai-kit-install) | Correct, fast use of Motion. Its performance audits need a paid Motion+ plan |

## 5. Merge

*Today*, with `autoMerge.enabled`. A PR merges by itself when the reviews passed, every check is green, there is no conflict, the
default branch is healthy, the owner's comments are handled, and nobody put `mc:hold` on it. PRs that touch protected paths,
such as infrastructure, CI, migrations and payments, wait for a person. A team can change that list with `autoMerge.protect` and
`autoMerge.allow`. It is off by default: turn it on once you trust the reviews.

If the default branch turns red, an agent opens a PR that fixes it, and a person merges that one.

## 6. Release

Merging may deploy to a development environment by itself. **Production needs a person's approval**, and no setting here
changes that. Mission Control doesn't deploy your project; use your own pipeline with an approval step, such as a GitHub
environment with required reviewers.

## Use it for your team

Nothing in the process depends on team size. These are starting points:

| | Solo | Small team | Several teams |
|---|---|---|---|
| Hosts | Your laptop | Laptops for design, one or more servers for agents | Servers, tagged by what they can do |
| `issueScope` | `all` | `all` on shared servers, `mine` on laptops | Logins per team |
| Cockpit | On your laptop | One per owner, on their laptop | One per owner, on their laptop |
| Slack | Optional | Direct messages | Direct messages, with deputies |
| `autoMerge` | Off until you trust it | On, with protected paths | On, with a merge queue |

Every project's settings inherit from [configs/template.json](configs/template.json) and say only what differs
([docs/CONFIG.md](docs/CONFIG.md)). They live in the project's own repository, in `.github/control-center.json`. A team that needs
something no setting covers adds a general setting, never a special case.

**Watch four numbers** to see whether it works: time from queued to merged, how many PRs pass in round 1, how long questions wait
for a person, and how often an owner overrules the Cockpit. Many round 3 stops usually mean the specs are thin. Many
overruled answers mean too much counts as routine.

## What exists and what doesn't

| Part | Status |
|---|---|
| Queue, order, dependencies, auto-dispatch | Today |
| Author agents, worklogs, several hosts sharing one queue | Today |
| Three reviewers, three rounds, skipping reviews that aren't needed | Today |
| Guarded auto-merge, fixing a red default branch | Today |
| Slots per host, a queue only one host reads, hosts limited to their people's issues | Today |
| The Cockpit, as instructions Claude follows in a session, and setup from one prompt | Today |
| Questions with a kind, options and recommendation Mission Control can read | To build, phase 1 |
| Scope questions wait for the owner | Today, as the Cockpit's instructions. Enforced by the orchestrator: to build, phase 1 |
| Questions and answers in Slack | To build, phase 1 |
| Assigning issues to machines | To build, phase 2 |
| Required reviewer skills, checked | To build, phase 3 |
| The Cockpit as an installable skill, with a daily digest | To build, phase 4 |

The order is deliberate. Phase 1 comes first because a question nobody sees stops work today, and because scope must be protected
by more than instructions. Phases 2 and 3 don't depend on it and can move. Before a whole team switches, try one owner and one
feature from idea to merge.
