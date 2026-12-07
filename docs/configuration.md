# Configuration

Context budget, config files, agent profiles, permissions and the Docker sandbox.

## Context budget

| Task size          | Soft threshold: ask the agent to commit and write a handoff note | Hard threshold: end the session |
| ------------------ | ---------------------------------------------------------------- | ------------------------------- |
| `small`            | 30 %                                                             | 40 %                            |
| `medium` (default) | 40 %                                                             | 50 %                            |
| `large`            | 50 %                                                             | 60 %                            |

The next session starts fresh with the original task and the handoff note. Percentages are of
the model's context window, which the CLI reports.

**Compacting:** successful turns of the PM and its workers compact only when they finish
at or above `compactPct` (30 % by default). Work is never interrupted just to compact, and
the agent's reply stays the result. Compaction preserves the session ID. Claude Code uses
`/compact`; Codex uses its native `thread/compact/start` RPC and waits for the compaction
turn to finish. Codex's cumulative usage is not treated as current context size, so threshold
compaction requires current-context telemetry. Without that telemetry, automatic
compaction is not requested.
Change the warning level with `--compact <pct>` or `compactPct` in a context policy;
`0` disables automatic compaction. While compaction is
on, the soft and hard thresholds do not act within a turn: the agent is not asked to wrap up
and is not cut off; compaction runs after the turn if the warning has been reached. Only a context at 90 % or more
ends a turn early, so a runaway turn can not overflow the window. With compaction off, or for
an agent that can not be compacted, the soft and hard thresholds apply within the turn.
Emergency context handoffs and unavailable conversations can still require a fresh session.

**PM compacting:** a PM task can give its PM conversation its own warning level with
`pmCompactPct` (0–89; `0` disables it); without it the PM uses `compactPct`. The PM is
only cut off at 90 %, so its level may lie above the task's hard limit. Change it at any
time in the task's Details tab; it applies from the PM's next turn.
Details also shows what each level means in tokens, using the window of the task's latest
session (30 % of a 1M window is about 300k tokens).

The PM gets its standing instructions on every run, outside its messages (Claude Code: an
appended system prompt; Codex: developer instructions). Compaction keeps them, so they are
never sent again in the conversation.

## Token spike protection

Protection is enabled by default. Each task pauses as `paused_safety` when its reported
consumption **exceeds 100,000 tokens in a sliding 60-second window**. Input, output, cache
reads and cache writes all count, across the PM, its workers, chat and compaction. Other tasks
keep running. The task's branch, files and pause evidence are preserved.

Change **Settings → Token spike protection**, or set the complete policy in the user
`config.json`:

```json
{
  "tokenSpike": { "enabled": true, "windowSeconds": 60, "maxTokens": 100000 }
}
```

`windowSeconds` and `maxTokens` must be positive safe integers. `PUT /api/settings` accepts
this same `tokenSpike` object; `GET /api/settings` returns the effective policy. Changes
apply to subsequent usage readings. Disabling protection does not resume a paused task.
The rule is global; there are no per-task exemptions.

The board shows the observed consumption, window and limit. Browser and paired-phone
notifications use the existing notification preferences. Select **Resume**, or run
`hb resume <id>`, to continue the pending workflow. Resume clears only that task's recent
window and retains its conversation usage baseline; another spike pauses it again.
Neither quota reset, queued chat nor a server restart automatically resumes safety pauses.
The task API exposes `safetyPause` evidence while paused, and the event log retains each
`safety_pause` record after resume.

This is based on **reported consumption**, not context size or an account quota. Claude
Code messages and Codex app-server updates allow checks during a run; duplicate messages
and cumulative snapshots are not counted twice.
Missing usage is unavailable, not zero. Delayed reports are counted when received; already
consumed tokens cannot be recovered, and the threshold is not a guaranteed spending cap.
A restart clears in-memory windows but preserves safety pauses and recorded conversation totals.

Real-device acceptance still needs a live Claude/Codex spike and resume, plus browser and
paired-phone notifications with their notification permissions enabled. Automated tests
use fake agents and do not consume paid tokens.

## PM watchdog and event coalescing

These tune the [PM workflow](pm-workflow.md) and go in the user `config.json`. Both groups
are merged key by key, so you can set only the keys you want to change.

```json
{
  "pmWatchdog": {
    "deadlineMultiplier": 1.5,
    "defaultMinutes": 30,
    "idleMinutes": 15,
    "repeatedCallLimit": 3,
    "environmentRepeatLimit": 2
  },
  "pmCoalescing": { "maxDelaySeconds": 20, "thresholdCap": 3 }
}
```

| Key                                 | Default | Meaning                                                                     |
| ----------------------------------- | ------- | --------------------------------------------------------------------------- |
| `pmWatchdog.deadlineMultiplier`     | 1.5     | Deadline = the PM's `expectedMinutes` × this (above 0, at most 100).        |
| `pmWatchdog.defaultMinutes`         | 30      | Estimate used when the PM gave none (above 0, at most 10080).               |
| `pmWatchdog.idleMinutes`            | 15      | Minutes without any transport event before an idle alert (at most 10080).   |
| `pmWatchdog.repeatedCallLimit`      | 3       | Identical failed tool calls in a row that pause the worker (whole number).  |
| `pmWatchdog.environmentRepeatLimit` | 2       | Same environment error in a row that pauses the worker (whole number).      |
| `pmCoalescing.maxDelaySeconds`      | 20      | Longest a result waits for others; `0` turns coalescing off (at most 3600). |
| `pmCoalescing.thresholdCap`         | 3       | A PM turn starts at min(running workers, this) waiting results (whole no.). |

Invalid values (negative, non-numeric, out of range) stop loading with a message naming the
group. Changes apply to tasks started after a server restart.

## Quota pause level

When a platform's 5-hour usage reaches its pause level, no session of that platform starts
and the ones running stop; they continue in the same conversation after the reset. The
spec discussion and chats with a task are not stopped. `quotaPauseUtilization` (0–1,
default 0.95) applies to every platform; `quotaPauseByProvider` sets another level for
single platforms (`claude-code`, `codex`). Change both under **Settings**, or in the user
`config.json`:

```json
{
  "quotaPauseUtilization": 0.9,
  "quotaPauseByProvider": { "codex": 0.8 }
}
```

Codex reports no usage while it runs; Harnessboard reads it from Codex's logs once a
minute, so a fast-rising Codex quota can pass its level by a few points before the session
stops. A lower level for Codex leaves room for that.

## Usage estimates

Codex task summaries estimate USD using a bundled price table checked on October 9, 2026
against [OpenAI API pricing](https://developers.openai.com/api/docs/pricing) and the
linked model pages. The table covers GPT-6.1 Sol, GPT-6 Sol/Astra/Luna, GPT-5.6
Sol/Terra/Luna, GPT-5.5, GPT-5/5.1/5.2/5.3 Codex and `codex-mini-latest`.
Prices are standard short-context rates; estimates exclude long-context premiums,
Fast/Ultrafast processing, regional surcharges and separate tool fees.

Claude runs use the `costUSD` Claude Code reports. When a Claude model reports no cost,
Harnessboard estimates it from a bundled Claude price table the same way.

**Your own prices:** prices are looked up first in `prices.json` next to your config file
(`~/.config/harnessboard/prices.json` on Linux, or in `HARNESSBOARD_HOME`), then in the
bundled tables. Harnessboard writes this file; entries that fail validation are ignored.
It is updated in two ways:

- **Automatically:** when an estimate meets a model that has no price and the
  [Admin agent](#config-files-agents-and-permissions) is on, Harnessboard refreshes that
  provider's prices (Codex or Claude) from the official pricing page in the background. Each
  provider is tried at most once every 24 hours, failed attempts included. The estimate
  itself never waits: it stays blank until the refresh succeeds, and later estimates use the
  new prices at once. Success and failure are recorded as events.
- **By hand:** `hb pricing refresh` ([CLI reference](cli.md#updating-price-tables)).

Input, cached input, cache writes and output are counted separately. Output already
includes reasoning tokens. Models before GPT-5.6 use the regular input rate for cache
writes. Subscriptions are not charged per token.

New runs store the resolved model and estimate. Historical records with a known model,
token counts and no model cost are estimated when read, without rewriting the database;
recorded model costs are preserved. Records named only `codex` and unknown models stay
unpriced. A task containing unpriced models totals only its known costs; unpriced rows
remain blank. Resumed conversations use the latest cumulative report rather than adding
each report again.

## Config files, agents and permissions

Settings are layered, and later layers win: built-in defaults < user config file <
environment < CLI flags.

- **User config:** `config.json` in the platform config directory (`~/.config/harnessboard` on Linux),
  or in `HARNESSBOARD_HOME` when that is set.
- **Environment:** `HARNESSBOARD_HOME` (data directory and config file), `HARNESSBOARD_PORT`,
  `HARNESSBOARD_MAX_CONCURRENT`, `HARNESSBOARD_LANG` (`en`, `zh-TW`), and
  `HARNESSBOARD_CLAUDE_PATH` / `HARNESSBOARD_MODEL`, which apply to the `claude` agent profile.
- **Per repository:** `.harnessboard.json` with `baseRef`, `allowedTools`, `contextPolicy` and
  `verifyCommand`.

**Admin agent:** one global agent, set up like Security, that does Harnessboard's upkeep.
It runs on an agent profile you choose (default `claude`, with that CLI's own model) and is
set in **Settings → Admin** or in `config.json`:

```json
{ "admin": { "agentId": "claude", "model": null, "effort": null } }
```

- **Jobs:** refreshing the price tables (automatic and `hb pricing refresh`), giving a task
  whose title has no ASCII words (a Chinese title, for example) an English title and a branch
  slug, drafting integration commit messages with a CHANGELOG bullet, and answering your
  questions about the board.
- **One job at a time, one conversation:** jobs queue and run as single turns of the same
  conversation. After **every** job the conversation is compacted (`/compact`), so it stays
  small until the next one. Changing the profile, model or effort starts a new conversation.
- **Read-only:** each turn may only call that job's own tool (`submit_prices`, `submit_name`,
  `submit_commit` or `answer`). It can not run commands, edit files or change tasks. Page text,
  titles, goals and file names are passed as data.
- **Every result is validated** before it is used: prices as described under
  [usage estimates](#usage-estimates), branch slugs against `^[a-z0-9-]{1,30}$` (the branch
  becomes `hb/<id>-<slug>`; the task keeps its original title), commit messages against
  `^(feat|fix|docs|style|refactor|perf|test|chore): [^\n]{1,72}$` in English. A rejected
  result goes back to the Admin with the reason, so it can correct it in the same turn.
- **Never in the way:** task creation does not wait for the branch name. When the branch is
  made before the Admin answers, it stays `hb/<id>`. An integration waits at most two
  minutes for its commit draft, then uses `feat: integrate delegated work <id>`. The CHANGELOG
  bullet is attached to the integration result only and never written to a file.
- **Off:** `"agentId": null`, or a profile that is missing, runs in a sandbox or waits for
  quota, skips every job: prices keep their last values, branches stay `hb/<id>`, the fixed
  commit message is used and questions are refused.
- **Chat window:** **Admin** in the board header opens the Admin's chat. Ask about
  Harnessboard or task progress; Enter sends, Shift+Enter starts a new line. The Admin
  answers from a snapshot of the latest 50 tasks (ids, titles, short goals, states, update
  times) and only explains: it can not change anything. The last 200 messages are kept in
  `admin/state.json` across restarts, with the upkeep jobs shown between them. A question
  waits while another job runs.
- **Job list and tokens:** the settings page lists the recent jobs with their outcome and the
  tokens the Admin used. Its state is kept in `admin/` in the data directory.

**Agent profiles:** each profile names an agent CLI and how to run it. `claude` always exists.
Harnessboard looks for the `claude` and `codex` commands on your PATH and points out any that
have no profile yet (in `hb serve`'s output, `hb agents` and **Settings → Agents**). Add one
with one click in **Settings**, or:

```bash
hb agents --add codex                  # profile "codex" with the CLI's default model
hb agents --add codex --id fast --model gpt-6-luna
```

Profiles are saved in `config.json`, where you can also write them by hand, for example a
second Claude with another model:

```json
{
  "agents": {
    "claude": { "provider": "claude-code", "command": "claude", "model": null },
    "opus": { "provider": "claude-code", "command": "claude", "model": "opus" },
    "codex": { "provider": "codex", "command": "codex", "model": null }
  }
}
```

**Reasoning effort:** a profile may also set `"effort"`, how deeply its model reasons by
default. It is one of the level ids its CLI lists (`hb agents --models <profile>`), for
example `low`, `medium`, `high`, `xhigh` or `max` for Claude Code:

```json
{
  "agents": {
    "deep": { "provider": "claude-code", "command": "claude", "model": "opus", "effort": "high" },
    "codex": { "provider": "codex", "command": "codex", "model": null, "effort": "medium" }
  }
}
```

- **Who honours it:** Claude Code (passed as `--effort`) and Codex (the turn's `effort`).
- **Which effort a session gets:** the effort chosen for the PM or worker on the task, else the
  profile's `"effort"`, else none, leaving it to the CLI. The profile's effort applies whatever
  model the task picks, so a level that model does not offer is still sent; the CLI may then
  refuse or ignore it.
- **Setting it:** `hb agents --add <provider> --effort <level>`, the **Reasoning effort**
  column in **Settings → Agents**, or by hand. Loading the config fails on a value that is not
  a single word, naming `config agents.<id>.effort`. Remove the key (or pick **Default** in
  Settings) to leave it to the CLI.

Supported providers: `claude-code` and `codex`. Profiles of the retired Gemini adapter are
skipped with a warning when the config loads. A Codex profile uses the signed-in
[Codex CLI](https://github.com/openai/codex) (`codex app-server`, checked with CLI 0.162.0),
so a ChatGPT plan works without an API key. Codex runs in the task's folder with its
workspace sandbox. Requests to run commands outside that sandbox, change protected files,
or approve MCP confirmations go through the board's permission flow. Plain command requests
covered by the task's tool rules are approved. Compound commands do not inherit a simple command's prefix rule.
Broad filesystem/network grants and MCP confirmations require an explicit answer.
Commands that Codex can already run inside its sandbox do not produce a board approval
request; the rules are applied to requests Codex sends, not to every command it executes.
Read-only sessions cannot obtain extra permissions. Existing threads resume with
the task's current policy, including threads created by the earlier `codex exec` adapter.
Configured Codex writable roots and network access are preserved for editing sessions.
An installed CLI without the required app-server protocol fails the task instead of falling
back to an unsandboxed process. Interactive forms requiring entered values and MCP URL
flows are declined with a notice in the activity log; the board currently supports binary
approvals only. How to add another CLI is in [architecture.md](architecture.md).

**Permissions:** tasks run with `--permission-mode acceptEdits` and a list of allowed tool
rules such as `Bash(npm *)`:

- **Presets** cover common needs: `git` (the default, so the agent can commit), `node`,
  `python`, `rust` (`cargo`, `rustc`), `gradle`, `docker`, `web` (`WebFetch`, `WebSearch`) and `files`. `docker` is
  nearly unrestricted, because a container can mount any folder. A task created on the
  board gets `git`; pick others with `--preset` in the terminal.
- Add single rules with `--allow`. Entries that are not tool rules, such as a sentence, are
  rejected instead of being silently ignored.
- **Anything else goes to [Security](security.md):** routine reads, builds and tests inside
  the task's worktree run without asking. Clearly dangerous requests (wiping the system or
  your home directory, writing to a disk or system paths, deleting outside the worktree,
  changing Harnessboard's own data) are denied with the reason. Security decides the rest
  and passes what it is unsure about to you as **Needs permission**. Allow it once, allow it
  and add a rule to the task (the agent's suggestion, e.g. `Bash(node *)`, is filled in), or
  deny it with a reason the agent is told. Choose Security's profile, model and effort in
  **Settings → Security** (`security` in the config file). In the terminal: `hb allow <id> [--suggested]
[--rule RULE...]` and `hb deny <id> [reason]`. A waiting task keeps its slot.
- Change a task's rules while it is not running: **Details → Allowed tools → Edit** on the
  board, or `hb tools <id> RULE...`.
- **For every task:** **Allow for all tasks** on a request (or `hb allow <id> --global`)
  adds the rule to `allowedTools` in your user config. Every task's sessions get these rules
  on top of their own. Edit them with `hb global-tools [RULE...]` or in the config file.

**Docker sandbox** (off by default): add `"sandbox": "docker"` and an image to a profile, and
every session of that profile runs in a container with `docker run`:

```json
{
  "agents": {
    "boxed": {
      "provider": "claude-code",
      "command": "claude",
      "model": null,
      "sandbox": "docker",
      "sandboxImage": "my-agents:latest"
    }
  }
}
```

- **Mounted, each at the same path as on your computer:** the task's folder, the git
  directory a worktree commits to (read-only for read-only sessions), and the CLI's login and
  settings (`~/.claude` and `~/.claude.json`, or `~/.codex`). Nothing else of your computer is visible to the agent.
- **You build the image:** it needs the profile's `command` on its PATH, plus whatever the
  task runs (git, node, your build tools). Harnessboard does not pull or build it.
- **Commits carry your git identity:** your `~/.gitconfig` is not mounted, so the `user.name`
  and `user.email` git uses in the task's folder are passed in as `GIT_AUTHOR_*` and
  `GIT_COMMITTER_*`. Nothing else from your git config is (commit signing, aliases, hooks
  paths). If git has no identity on your computer, commits fail in the container too; set one
  with `git config --global user.name "Your Name"` and `git config --global user.email you@example.com`.
- **When docker is missing** or its daemon does not answer, the task fails with that reason;
  the agent is never run outside the container instead.
- **Limits:** Linux and macOS only (Windows paths can not be mounted at the same path). The
  agent runs with your user id and `HOME`; that home is an empty, writable folder that holds
  only what is mounted (the login, settings and task folder) and is thrown away with the container, so caches
  (`~/.npm` and the like) start empty on every session. No other environment variables are passed in, so
  sign in through the CLI rather than with an API key variable; `CLAUDE_CONFIG_DIR`,
  and `CODEX_HOME` are not followed. The network stays open, so the agent
  can still reach its API and anything else online. On SELinux hosts the container runs
  without SELinux labels instead of relabelling your folders. The git directory is the whole
  repository's, so the agent can still change other branches. Not yet tried with a real
  agent CLI in a container.
