# Repo config reference

Every config inherits from the public template, [`configs/template.json`](../configs/template.json), and only says what
differs from it. Later layers win:

1. The template.
2. `.github/control-center.json` on the repository's default branch (`.gitlab/control-center.json` on GitLab).
3. The private config: `configs/<owner>__<repo>.json` in this app.

Objects such as `agents` are merged key by key. A list (`statuses`, `dimensions`, `filters`, `links`, `claudeArgs`) or a
single value replaces the one it overrides. A config with `dimensions` of its own doesn't need to repeat `primary`,
`priority`, `filters` and `links`: the template's choices that don't fit those dimensions are dropped. A repository with
neither 2 nor 3 gets a config detected from its issues (`detectConfig` in `shared/adapter.ts`).

So this is a complete config:

```json
{ "name": "Acme Shop", "primary": "type" }
```

**Private configs are never committed.** Git ignores everything in `configs/` except the template. Other places for them:

| Setting | |
|---|---|
| `MC_CONFIG_DIR` | Another folder with `<owner>__<repo>.json` files |
| `MC_CONFIGS` | All of them as one JSON object, `{"owner/name": {…}}`, for a deployment without files of its own. On AWS it can be a key of the Secrets Manager secret ([CICD.md](CICD.md)) |

A `/` in a GitLab subgroup also becomes `__`. The orchestrator reads the `agents` block the same way: the repository's
file, with the private config in its own checkout of Mission Control (or `MC_CONFIGS`) on top. With several agent hosts,
settings they must share belong in the repository's file.

The server validates every config and returns a readable error if something is off.

```jsonc
{
  "repo": "acme/shop",
  "name": "Acme Shop",                  // shown in the header
  "itemNoun": "Issue",                  // "Feature" if each issue is a spec requirement
  "key": { "pattern": "^([A-Z]{2,5}-\\d+):\\s*" },   // or null for #123 keys
  "statusSource": "derived",            // or "project:Status"
  "statuses": [
    { "id": "backlog",  "label": "Backlog",      "stage": "backlog",  "color": "backlog" },
    { "id": "progress", "label": "In progress",  "stage": "progress", "color": "progress" },
    { "id": "pr",       "label": "PR submitted", "stage": "pr",       "color": "pr" },
    { "id": "merged",   "label": "Done",         "stage": "merged",   "color": "merged" }
  ],
  "dimensions": [
    { "id": "status",    "label": "Status",    "from": "status" },
    { "id": "area",      "label": "Area",      "from": "label:area" },
    { "id": "milestone", "label": "Milestone", "from": "milestone" },
    { "id": "assignee",  "label": "Assignee",  "from": "assignee" },
    { "id": "priority",  "label": "Priority",  "from": "label:priority", "order": ["P0", "P1", "P2"] }
  ],
  "primary": "area",          // shown on the inspector and used for strands
  "priority": "priority",     // sizes backlog nodes, drives "N are P0"
  "filters": ["area", "milestone"],
  "links": ["body-references", "sub-issues", "strand:area"]
}
```

## Status

| `statusSource` | How status is decided |
|---|---|
| `derived` | Linked PR merged, or issue closed as completed → `merged` stage. Linked PR open (not draft) → `pr`. Draft PR, an assignee, or label `status:in-progress` → `progress`. Otherwise the first status. |
| `project:<Field>` | The value of that single-select field on the issue's GitHub Projects v2 item, matched case-insensitively to a status `id`. Issues not on the board fall back to the derived rules. |

Stages are fixed (`backlog`, `progress`, `pr`, `merged`) so stats, the live feed and PR links work for any board. You can have several statuses per stage, for example "In review" and "QA" both in `pr`.

`color` is a palette token (`backlog`, `progress`, `pr`, `qa`, `merged`) or a `#hex` colour.

## Dimensions (Group-by perspectives)

| `from` | Value |
|---|---|
| `status` | The resolved status id |
| `milestone` | Milestone title, or "No milestone". Used for filters, progress bars and recommendations; not offered as a perspective |
| `assignee` | First assignee's login, or "unassigned" |
| `label:<prefix>` | The part after `<prefix>:` on the first matching label, or "none" |

`order` fixes the order of values (useful for priority). Number keys 1–9 switch perspectives in the order listed.

## Links

| Rule | Draws a link when |
|---|---|
| `body-references` | An issue body mentions `#123` or a spec key like `PAY-4` |
| `sub-issues` | An issue is a GitHub sub-issue of another |
| `strand:<dimension>` | Thin threads join issues that share a value, for example the same module |

Issues closed as **not planned** are left out of the graph.

## Agents

An optional `agents` block turns on **Send to Claude** and configures the orchestrator. The minimum is:

```jsonc
"agents": {
  "dispatch": true,                         // show Send to Claude
  "ownerName": "Sam",                       // how agents and the orchestrator's comments refer to you (default "the maintainer")
  "start": "scripts/agent/start.sh {n}",    // claims issue {n} and creates its worktree (see templates/agent/start.sh)
  "claudeArgs": ["--permission-mode", "acceptEdits", "--allowedTools", "Bash(git:*)", "Bash(gh:*)", "Bash(npm:*)"]
}
```

Every other setting (parallel agents, Claude model and effort, reviewers, fix rounds, budgets, auto-merge) is described in [AGENTS.md](AGENTS.md). Model and effort can also be set per issue with `mc:model:` and `mc:effort:` labels.

