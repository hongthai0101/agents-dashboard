# Slack (optional)

With Slack, the owner of an issue gets a direct message when something waits for them, and can answer it there. It is off unless
you set it up. Without it nothing is lost: questions are on the issue, in Mission Control and in the owner's
[Cockpit](COCKPIT.md), and an answer in any of them works.

| What happened | What the owner gets |
|---|---|
| An agent asks for a change to the scope, or for access | A message at once, with a button per option and the recommendation marked ★ |
| An agent asks a question without saying what kind it is | The same |
| An agent asks a routine question | The same, but only if nobody has settled it after 15 minutes |
| The Cockpit, or the agent by `autoProceed`, settled a question | "Settled for you", with what was chosen. A reply in its thread overrules it |
| An agent stopped for another reason, such as reviews that still fail | A message with the reason. A reply tells the agent how to go on |
| A PR passed every review and a person must merge it | A message with the link |
| Nothing happened for 4 hours, then every 24 | A reminder |

**How an answer travels.** Press a button, or reply in the message's thread. The host posts it on the issue as
"Decided by the owner (dana, in Slack)", and the agent goes on at the next check. The issue stays the record, so the answer is a
decision like any other comment, and a question answered elsewhere loses its buttons in Slack.

**Who can answer:** the issue's owner (its `mc:owner:` label, else whoever opened it) and the deputies they have in the config,
matched by Slack member ID. Anyone else is told who can.

## Set it up

1. **Create the app.** At <https://api.slack.com/apps>, choose **Create New App → From a manifest**, pick your workspace and paste
   [templates/slack/manifest.json](../templates/slack/manifest.json). Use one app per repository: Slack hands an answer to any host that
   listens, and a host only passes on answers for its own repository.
2. **Get two tokens.** Under **Basic Information → App-Level Tokens**, create one with the scope `connections:write` (`xapp-…`). Under
   **Install App**, install it and copy the bot token (`xoxb-…`).
3. **Give them to each agent host** as `SLACK_APP_TOKEN` and `SLACK_BOT_TOKEN`, in the environment that starts the orchestrator
   (its service file or secret store). Never put them in a config file. The orchestrator takes them out of its environment at start,
   so the agents it runs don't inherit them.
4. **Say who is who** in the project's `.github/control-center.json`, or in a private config. A member ID is under
   **Profile → ⋮ → Copy member ID** in Slack.

   ```json
   "agents": {
     "slack": {
       "users": { "dana": "U0000000001", "sam": "U0000000002" },
       "deputies": { "dana": ["sam"] },
       "fallback": "dana"
     }
   }
   ```

5. **Restart the orchestrator.** Its log warns if a token is missing.

Nothing has to reach your hosts: they open the connection to Slack themselves
([Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/)). They need outgoing access to `slack.com` and Slack's
WebSocket hosts, and Node 22 or newer to listen for answers.

## Settings (`agents.slack`)

| Setting | Meaning |
|---|---|
| `users` | GitHub or GitLab login → Slack member ID. Slack stays off while this is empty |
| `deputies` | Login → logins who are told too and may answer for them |
| `fallback` | Who hears about issues whose owner isn't in `users`, such as ones a bot opened. Default: nobody |
| `routineAfterMinutes` | How long a routine question is left to the Cockpit (default 15) |
| `remindHours` | Hours to the first reminder and between later ones (default `[4, 24]`; `0` turns one off) |
| `settled` | `"off"` stops the "Settled for you" messages |
| `detail` | `"link"` sends only the issue's title and link, for text that mustn't be in Slack. There are no buttons then; replies still work |

## Several hosts

The host that runs an agent sends its messages, so each is sent once. Any listening host can take the answer, because it only posts
a comment. Slack allows 10 connections per app. With more hosts, leave `SLACK_APP_TOKEN` out on some: they still send.

## When it doesn't work

| Symptom | Fix |
|---|---|
| "can't listen for answers from Slack (invalid_auth)" | `SLACK_APP_TOKEN` is wrong or revoked, or is a bot token |
| "couldn't tell dana in Slack: channel_not_found" | The member ID is wrong, or belongs to another workspace |
| "nobody to tell in Slack" | Add the issue's owner to `users`, or set `fallback` |
| "missing_scope" | The app wasn't made from the manifest. Add the scopes there and install it again |
