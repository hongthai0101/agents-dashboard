# Mission Control

**Adopt AI-DLC in your project.** Paste this into Claude Code, with your project's folder and a number of agents filled in (2 is a good start):

```
Follow https://github.com/pestack26-dev/agents-dashboard/blob/main/AI-DLC.md to set up AI-DLC for <project-folder> with <number> agents on this machine, then be my Cockpit.
```

Claude sets up the project, starts the agents on your machine, then helps you design features and hand them over. Use the same
prompt whenever you come back, and on each teammate's machine. To run no agents on a machine, leave out "with … on this machine".
[What is AI-DLC?](AI-DLC.md)

**Product owners** use a shorter prompt. It needs no agents on their machine, and a repository link works in place of the folder:

```
Follow https://github.com/pestack26-dev/agents-dashboard/blob/main/AI-DLC.md for <project-folder>. Be my Cockpit. I want to add this to the backlog: <idea>
```

GitHub and GitLab projects both work, with the same prompts.

Or install it as a skill, then type `/cockpit:start 2 agents` in your project, and `/cockpit:digest` for a summary of the last day:

```
/plugin install cockpit --marketplace pestack26-dev/agents-dashboard
```

---

**See your whole GitHub or GitLab backlog in 3D, then hand issues to Claude Code agents that build them, get reviewed, and come back ready to merge.**

Every issue is a node, coloured by its status. Group the graph by status, module, assignee or priority and
the camera swings round while the nodes regroup. Pick backlog items, send them to Claude, and watch little robots work
on them: Mission Control queues the work, an orchestrator on your own machine runs the agents, three independent
reviewers check every pull request, and you decide what merges.

![Mission Control with a sample backlog: the orchestrator card, recommended issues and agents at work on the graph](docs/screenshot.png)

> Only want Mission Control, without the whole process? Point your AI coding agent at [AGENT.md](AGENT.md) and it will set it up.

## Try it in a minute (no setup)

```bash
git clone https://github.com/pestack26-dev/agents-dashboard && cd agents-dashboard
npm install
npm run demo        # sample backlog, no GitHub token needed
```

Open http://localhost:5173. Demo mode serves a made-up shop backlog (Northwind Outfitters) with agents in every
state, so you can click around everything below. Nothing leaves your machine.

## What you can do

- **Read the backlog at a glance.** Status flow, test health, aging, completion per module, live activity (or the
  merge queue while PRs wait in it) and the latest merged PRs. Click any node to read its spec, links, PR and agent state. The graph shows open issues; switch to **All** (`O`) to include closed ones. `I` lists issues by title; `B` lists what's
  blocked.
- **Assign backlog items to agents.** Click an issue and press **Send to Claude**, or pick several (shift-click in the
  graph, **+** in the Recommended list, or **Add to batch**) and send them together from the dock, with an optional
  note for the agent. A single issue can also get its own Claude model and effort level.
- **Let the orchestrator do the rest.** It holds each issue until its "blocked by" issues are done, gives each agent
  its own git worktree and branch, watches it, and has three fresh reviewers (product spec, UI, code) review every
  PR. Findings and red CI go back to the agent for a fix, a few rounds at most.
- **Answer questions where you see them.** When an agent needs a decision it asks on the issue; the Inspector shows
  the question with a reply box. Your answer resumes the same agent session, and a scribe records the decision so
  later agents follow it.
- **Merge.** When the reviewers pass and CI is green the issue turns green ("ready"). You merge it (or turn on
  guarded auto-merge for app code).

## How assigning work to agents works

```
 You, in Mission Control              GitHub (the only thing in between)          Your agent host (laptop or VM)
 ──────────────────────────          ──────────────────────────────────          ───────────────────────────────
 Send to Claude ───────────────────▶ label mc:queued + a request comment ◀─────── orchestrator checks every minute
                                                                                   │ waits for blockers to close
                                                                                   │ start script: claim + worktree
                                     agent:<name>, agent-state:working ◀───────────┤ claude -p (the author agent)
                                     pull request "Closes #n" ◀────────────────────┤ the agent opens it
                                     review:spec|ui|code:pass|fail ◀───────────────┤ 3 fresh reviewers per commit
                                     agent-question: … ◀───────────────────────────┤ needs you? it asks and waits
 Inspector reply box ──────────────▶ your comment ──────────────────────────────────▶ resumes the agent
 Robots, rings, the Orchestrator ◀── heartbeat issue (mc:orchestrator) ◀───────────┘ agent-state:ready → you merge
 card and the celebration
```

- **Nothing reaches your machine from the internet.** Mission Control and the orchestrator only talk through GitHub
  labels and comments, so the web app can run anywhere and the agents run on hardware you control, with your own
  Claude Code sign-in.
- **On the graph:** a robot icon sits on every node an agent has. It welds while working, scans during review, waits
  dimmed in the queue, blinks amber when it needs you and turns green when it's ready. When an agent's issue is
  merged, its robot celebrates.
- **Recommended for Claude** (left pane) suggests what to send next: highest priority in the earliest milestone first,
  skipping anything still blocked.
- **Safety rails:** each issue and each commit has a run budget, the orchestrator never merges unless you turn on
  `autoMerge` (protected paths such as infrastructure, CI, migrations and payments always wait for you), and an agent
  only gets the shell commands you allow.

Full details: [docs/AGENTS.md](docs/AGENTS.md).

## Set it up for your repository

You need **Node.js 20+** and a GitHub or GitLab repository with issues. Agents additionally need a machine with **git**, the
**GitHub CLI** and **Claude Code**. **GitLab** projects work too, with `glab` in place of `gh`: see
[docs/GITLAB.md](docs/GITLAB.md).

### 1. Keys and sign-ins

| What | Where it goes | Needed for |
|---|---|---|
| **GitHub token** for the web app (fine-grained PAT, only your repos): *Issues* read **and write**, *Pull requests* read, *Actions* read (for the Release speed tab), *Metadata* read, plus organisation *Projects* read if you use a Projects board for status. Classic PAT alternative: `repo`, `read:project`. | `GITHUB_TOKEN` in `.env` (or your host's secret store). It stays on the server; the browser never sees it. | Reading the backlog; Send to Claude (label + comment) |
| **Site password** | `MC_PASSWORD` (and optionally `MC_USER`, default `mission`) in `.env` | Any deployment someone else could reach |
| **GitHub CLI sign-in** on the agent host: `gh auth login` | the agent host | The orchestrator and agents (labels, comments, PRs) |
| **Claude Code** on the agent host, signed in (`claude`, then `/login`, a Claude subscription or an `ANTHROPIC_API_KEY`) | the agent host | Running the agents and reviewers |

Never commit `.env`; it is git-ignored. Rotate any token you paste somewhere by mistake.

### 2. Run Mission Control on your repo

```bash
cp .env.example .env      # set GITHUB_TOKEN and MC_REPOS=your-org/your-repo
npm run dev               # API on :8787, web app on http://localhost:5173
```

Mission Control detects a config from your issues. For a better one, open **Connect repo → Detect**, adjust it, and
commit it to your repository as `.github/control-center.json`, or keep it private in `configs/your-org__your-repo.json`
(git-ignored). Either way it only says what differs from the public [template](configs/template.json)
([docs/CONFIG.md](docs/CONFIG.md)). Label conventions
that make the graph read well (modules, priorities, milestones, `Closes #n` in PRs) are in
[docs/MODELLING.md](docs/MODELLING.md).

### 3. Turn on agents

1. Add an `agents` block to your repo's `.github/control-center.json`:

   ```json
   "agents": {
     "dispatch": true,
     "ownerName": "Sam",
     "maxParallel": 3,
     "claudeArgs": ["--permission-mode", "acceptEdits", "--allowedTools",
                    "Bash(git:*)", "Bash(gh:*)", "Bash(npm:*)", "Bash(npx:*)"]
   }
   ```

   `ownerName` is how agents and the orchestrator's comments refer to you. Allow, in `claudeArgs` or your repo's
   `.claude/settings.json`, every command an agent needs to build and test your project: agents run unattended, so
   anything not allowed is refused.

2. The start script claims an issue and creates its worktree and branch. Mission Control uses
   [`templates/agent/start.sh`](templates/agent/start.sh) unless your repository has its own
   `scripts/agent/start.sh`; copy the template there (executable, committed) when you want to change it, for
   example to give each agent its own ports or `.env`.

3. Give agents something to check against (optional but worth it): a `CLAUDE.md` with your build and test commands,
   and product, design and engineering docs the reviewers can read (`reviewers` in [docs/AGENTS.md](docs/AGENTS.md)).

### 4. Start the orchestrator on your agent host

```bash
cd ~/code/your-repo && claude            # once: accept "trust this folder", then /exit
cd ~/agents-dashboard && npm install
npm run orchestrator -- --repo your-org/your-repo --checkout ~/code/your-repo
```

Keep it running (tmux, a launchd agent or a systemd service). Mission Control's Orchestrator card shows it online
within a minute. Then send an issue to Claude.

### Or start everything with one command

With Docker running, `npm run up` builds and starts the web app in a container and runs the orchestrator in the
background on your machine. Set these in `.env` first (steps 1 and 3 still apply):

```bash
GITHUB_TOKEN=...
MC_REPOS=your-org/your-repo
MC_CHECKOUTS=~/code/your-repo     # comma separated for several; leave it out for the web app only
```

```bash
npm run up        # http://localhost:8787; run it again after a change or a git pull
npm run logs      # the web app and the orchestrators
npm run down      # stops both; agents already at work finish their run and are picked up on the next start
```

- The orchestrator stays outside Docker because it uses your `gh`/`glab` and Claude Code sign-ins and your repository's
  own tools.
- After a reboot, run `npm run up` again: Docker brings the web app back, but not the orchestrator.
- For GitLab repositories set `GITLAB_TOKEN`: the container can't use your `glab` sign-in.
- The app listens on `127.0.0.1` only. To open it to your network set `MC_BIND=0.0.0.0` and `MC_PASSWORD`.

### 5. Deploy the web app (optional)

Run it anywhere Node runs:

```bash
npm run build && npm start      # serves the app and API on PORT (default 8787)
```

Set `GITHUB_TOKEN`, `MC_REPOS` and `MC_PASSWORD` in that environment. For AWS there is a ready-made path: a Lambda Web
Function, secrets from Secrets Manager (`MC_SECRET_ID`), and a GitHub Actions pipeline that deploys with OIDC and no
stored keys ([docs/CICD.md](docs/CICD.md)). `GET /healthz` answers without sign-in and reports the deployed commit.

**Large repositories.** Thousands of issues don't fit in one request, so Mission Control never asks for them all at once:

- The first read works for a few seconds per request (`MC_SYNC_SECONDS`, default 8) and shows the issues it has, with a
  count, while the browser asks for the rest. No request takes long enough for a gateway to give up (504).
- After that the server asks GitHub only for what changed. It re-reads everything now and then (at most every
  `MC_FULL_SYNC_MINUTES`, default 30, and less often the more issues there are) to notice deleted issues.
- Everyone who has the app open shares one answer (`MC_CACHE_SECONDS`, default 60). An unchanged list isn't sent again, and
  issue descriptions are only sent when an issue is opened.
- When GitHub limits requests, the server stops asking for as long as GitHub says, and the app keeps showing the last
  issues it has. When GitHub times out, the server asks for smaller pages.
- On a host that scales to zero, set `MC_CACHE_BUCKET` to an S3 bucket (the server needs `s3:GetObject` and `s3:PutObject`
  on `cache/*`). It saves its state there, so a cold start carries on instead of reading every issue again.

The **Release speed** tab reads the last 14 days of CI runs when it is first opened. GitHub only gives a check's times run
by run, so a busy repository takes a few minutes the first time; after that only new runs are read. With
`MC_CACHE_BUCKET` that history survives a restart. It stops while fewer than 1,500 of the token's hourly requests are left.

The browser keeps its last answers in IndexedDB for up to a week: the app opens with them at once and then checks for
changes, and open tabs share one answer instead of each asking GitHub. They include issue titles, so on a shared computer
clear the site's data when you are done.

## Scripts

| Command | |
|---|---|
| `npm run demo` | Sample backlog, no token needed |
| `npm run up` / `down` / `logs` | Web app in Docker plus the orchestrators in `MC_CHECKOUTS`: start, stop, follow the logs |
| `npm run dev` | API + Vite dev server with hot reload |
| `npm run orchestrator -- --repo owner/name --checkout path` | Run agents for a repository ([docs/AGENTS.md](docs/AGENTS.md)) |
| `npm test` | Unit tests (Vitest) |
| `npm run typecheck` | TypeScript, app and server |
| `npm run check:private` | Looks for your private words in what a push would publish ([AGENT.md](AGENT.md)) |
| `npm run build` / `npm start` | Production build, then serve it from one Node process |
| `npm run deploy:aws` | Package and deploy to an AWS Lambda Web Function (`MC_FUNCTION_NAME`, `AWS_REGION`) |

## Keyboard

`/` search · `I` issue list · `B` blocked issues · `O` open or all issues · `1`–`9` switch perspective · `[` `]` collapse side panels ·
`Esc` close / deselect

## How it is built

```
GitHub GraphQL/REST ──▶ server/ (Hono) ──▶ shared/adapter.ts ──▶ Graph ──▶ src/ (React + React Three Fiber)
.github/control-center.json ──▶ RepoConfig ┘
orchestrator/ (Node, on your agent host) ◀──▶ GitHub labels and comments ◀──▶ server/ (Send to Claude, heartbeats)
```

| Path | What it is |
|---|---|
| `shared/` | The repo-agnostic data model, the adapter (issues + config → graph), and the agent protocol (labels, heartbeats) |
| `server/` | The API: repositories, readiness checks, Send to Claude, agent threads, orchestrator status; `server/demo.ts` is demo mode |
| `src/` | The web app: 3D graph, panels, Inspector, issue finder, agent robots |
| `orchestrator/` | Starts, watches, reviews, repairs and hands off agent work |
| `configs/` | The public config template that every repository's config inherits from. Your own configs here are private: git ignores them |
| `templates/agent/` | Start script to copy into your repository |
| `demo/` | The sample backlog behind `npm run demo` |
| `docs/` | [Agents](docs/AGENTS.md) · [Supervisor check-in](docs/SUPERVISOR.md) · [Config](docs/CONFIG.md) · [Modelling issues](docs/MODELLING.md) · [CI/CD](docs/CICD.md) |

## License

MIT, see [LICENSE](LICENSE).

## Contributing

Issues and pull requests are welcome. This repository is public: keep private project details out of it
([the rule](AGENT.md#private-information-this-repository-is-public)). Run `npm run typecheck && npm test && npm run build` before opening a PR, and
try your change in `npm run demo`.
