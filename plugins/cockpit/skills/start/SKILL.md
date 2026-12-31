---
name: start
description: Be the owner's Cockpit for a project that uses AI-DLC and Mission Control, or set AI-DLC up in one. Use when the user asks for their Cockpit, wants to start agents or an orchestrator on this machine, wants to shape or queue issues for agents, assign issues to a machine, or answer agents' questions.
argument-hint: "[project-folder or repository link] [number of agents] [what to do]"
---

The project is the folder or repository link in the arguments, else the current folder. It can be on GitHub or GitLab. A number of agents, such as `2 agents`, means: run that many on
this machine. Without one, start none. Anything else in the arguments is what the owner wants done first.

1. Get the instructions. Use the clone of `pestack26-dev/agents-dashboard` in `~/agents-dashboard`: run `git pull --ff-only` there. If
   there is no clone, ask, then run `git clone https://github.com/pestack26-dev/agents-dashboard ~/agents-dashboard` and `npm install`
   in it.
2. Read `~/agents-dashboard/AI-DLC.md` from disk and do its section "Set it up: steps for Claude", from step 2. In a project that is
   set up already, that leads to `~/agents-dashboard/docs/COCKPIT.md`, after starting the agents if a number was given. Follow that file for the rest of the session.
