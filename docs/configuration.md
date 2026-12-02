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

**Compacting:** successful turns (planning, implementation, testing, review or chat)
compact only when they finish at or above `compactPct` (30 % by default).
Completing a workflow stage below the warning does not trigger compaction.
Work is never interrupted just to compact, and the agent's reply stays the result.
Each implementer, tester and reviewer continues its own session across stages and fixes;
compaction preserves the session ID. Claude Code uses `/compact`; Codex uses its native
`thread/compact/start` RPC and waits for the compaction turn to finish. Gemini currently
manages its own context; Harnessboard cannot request its compaction through the headless
adapter. Codex's cumulative usage is not treated as current context size, so threshold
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

## Token spike protection

Protection is enabled by default. Each task pauses as `paused_safety` when its reported
consumption **exceeds 100,000 tokens in a sliding 60-second window**. Input, output, cache
reads and cache writes all count, across workflow roles, chat and compaction. Other tasks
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
and cumulative snapshots are not counted twice. Gemini reports only at turn end, so its
pause can prevent the next run but cannot interrupt consumption earlier in that turn.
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
| `pmCoalescing.maxDelaySeconds`      | 20      | Longest an event waits for others; `0` turns coalescing off (at most 3600). |
| `pmCoalescing.thresholdCap`         | 3       | A batch starts at min(running workers, this) waiting events (whole number). |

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

## Fallback implementer

A task can name a second agent that implements while the implementer's platform is out of
quota (past its pause level, or refused outright). Harnessboard then starts the next session
with that agent instead of waiting for the reset; it reads the commits, `feature_list.json`,
`progress.md` and the notes and goes on from there. The conversation does not carry over.
The fallback runs with the model and reasoning effort chosen for it in the task (the
**Stand-in model** next to the fallback in the New task dialog and the task's agents,
`--fallback-model` / `--fallback-effort`), or its profile's when none is chosen; switching
the fallback to another agent clears them. Once the implementer has quota
again, it takes over at the next session. When both are out of quota, the task waits until
whichever has quota first. Only the implementer is replaced; the spec author, designer,
tester and reviewer wait for their quota as before.

New tasks get `defaultImplementerFallback` (set it under **Settings**, or in the user
`config.json`); the New task dialog, `--fallback <agent>` on `hb add` / `hb loop` and
`hb models <id> --fallback <agent>` change it per task, and `none` turns it off. A default
that is the task's own implementer is left out.

```json
{
  "defaultImplementerFallback": "codex"
}
```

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

- **Automatically:** when an estimate meets a model that has no price and
  [local AI](#config-files-agents-and-permissions) is enabled, Harnessboard refreshes that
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

**Local AI (optional):** Harnessboard can ask a local model through
`localai serve` (LocalAICLI) for small helper jobs. It is off by default and never
required: when it is disabled, the binary is missing, a request times out or the answer fails
validation, every flow works exactly as without it.

```json
{
  "localAi": {
    "enabled": true,
    "command": "/opt/localai/bin/localai",
    "selectedModel": null,
    "models": { "pricing": "gpt-oss-20b", "slug": "mellum2.1", "commit": "lfm2.5" }
  }
}
```

- `enabled`: `false` by default.
- `command`: path of the `localai` binary; `null` (default) looks `localai` up on your PATH.
- `models`: the model each use case runs. The defaults are shown above; set only the ones you
  want to change.
  - `pricing`: extracts prices from the official pricing pages (automatic refresh above and
    `hb pricing refresh`).
  - `slug`: when a task title has no usable ASCII slug (a Chinese title, for example), drafts
    an English title (at most 80 characters) and a branch slug matching `^[a-z0-9-]{1,30}$`.
    The branch becomes `hb/<id>-<slug>`; the task keeps its original title. The request has a
    short timeout (6 s, queue wait included) so task creation is never held up; without an
    answer the branch is `hb/<id>` as before.
  - `commit`: drafts the integration commit message for delegated work from its goal and
    file list. It is used only if it is English and matches
    `^(feat|fix|docs|style|refactor|perf|test|chore): [^\n]{1,72}$`; otherwise the usual
    `feat: integrate delegated work <id>` message is kept. A CHANGELOG bullet draft is
    attached to the integration result only and never written to a file.
- `selectedModel`: the global registered model selected from the header. It applies to questions,
  pricing, branch naming and commit drafts and is saved for the next launch. Before the first
  selection, existing purpose models remain effective; questions default to `lfm2.5`.
- All local AI requests share one sequential queue and an owned `localai serve` process.
  The first request loads the model; later requests reuse it. After **five minutes with no
  active or queued work**, Harnessboard stops the service and releases model memory.
  Questions automatically reload it. A model change waits for active work to finish,
  then unloads the old model; the panel distinguishes selected and loaded models.
  Shutdown reaps the service. Unexpected exits show an error; the next request retries.
  LocalAICLI remote mode is never enabled.
- **Questions:** the panel answers operation and progress questions using built-in help and
  a bounded snapshot of up to 50 task IDs, titles, brief goals, states and update times, with a snapshot
  timestamp. It cannot change tasks or execute commands, and reads no logs or repository.
  Follow-ups stay in page memory across model unloads, and clear on page refresh.
  Answers support Markdown. Clear context removes the conversation; Compact context replaces
  the bounded recent conversation with a model-generated summary for follow-up questions.
  Compaction preserves the original conversation if it fails; review summaries for lost details. Each question
  is limited to 4000 characters; the latest 12 messages (up to 16000 characters) form context.
  Missing information must be acknowledged. Task snapshot IDs/time accompany each answer.
  Disabled AI, missing binaries, load errors and timeouts leave the rest of the board usable;
  check the displayed error, fix configuration and retry.
- **Status chip:** the **Local AI** chip next to the quota in the board header shows
  Disabled / Binary missing / Not loaded / Loading / Idle / Running / Error, with model,
  work description and queue length. Open it to select a registered model, ask questions,
  or inspect errors. Binary paths and legacy purpose defaults are under Details.
- The design notes are in [docs/plans/local-ai.md](plans/local-ai.md).

**Agent profiles:** each profile names an agent CLI and how to run it. `claude` always exists.
Harnessboard looks for the `claude`, `codex` and `gemini` commands on your PATH and points out any that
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
    "codex": { "provider": "codex", "command": "codex", "model": null },
    "gemini": { "provider": "gemini", "command": "gemini", "model": null }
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
  Gemini CLI has no such option, so a Gemini profile's effort is ignored and no effort is
  offered for it.
- **Which effort a session gets:** the effort chosen for that role on the task, else the
  profile's `"effort"`, else none, leaving it to the CLI. The profile's effort applies whatever
  model the task picks, so a level that model does not offer is still sent; the CLI may then
  refuse or ignore it.
- **Setting it:** `hb agents --add <provider> --effort <level>`, the **Reasoning effort**
  column in **Settings → Agents**, or by hand. Loading the config fails on a value that is not
  a single word, naming `config agents.<id>.effort`. Remove the key (or pick **Default** in
  Settings) to leave it to the CLI.

Supported providers: `claude-code`, `codex` and `gemini`. A Codex profile uses the signed-in
[Codex CLI](https://github.com/openai/codex) (`codex app-server`, checked with CLI 0.162.0),
so a ChatGPT plan works without an API key. Codex runs in the task's folder with its
workspace sandbox. Requests to run commands outside that sandbox, change protected files,
or approve MCP confirmations go through the board's permission flow. Plain command requests
covered by the task's tool rules are approved; auto-approve allows other requests unless
they are dangerous. Compound commands do not inherit a simple command's prefix rule.
Broad filesystem/network grants and MCP confirmations require an explicit answer.
Commands that Codex can already run inside its sandbox do not produce a board approval
request; the rules are applied to requests Codex sends, not to every command it executes.
Reviewers remain read-only and cannot obtain extra permissions. Only an edit task that
explicitly skips permissions runs without the Codex sandbox. Existing threads resume with
the task's current policy, including threads created by the earlier `codex exec` adapter.
Configured Codex writable roots and network access are preserved for editing sessions.
An installed CLI without the required app-server protocol fails the task instead of falling
back to an unsandboxed process. Interactive forms requiring entered values and MCP URL
flows are declined with a notice in the activity log; the board currently supports binary
approvals only. A Gemini profile uses the signed-in
[Gemini CLI](https://github.com/google-gemini/gemini-cli) (`gemini`, with the prompt on stdin). It can not ask
about a tool either: reviewers run in its `plan` mode plus an admin policy that lets them
only read and search files. The policy outranks your own Gemini allowances (settings,
`~/.gemini/policies`) and keeps headless Gemini from leaving plan mode for `yolo`. Gemini
ignores it on a machine with system policies (`/etc/gemini-cli/policies` and the like), so
there a Gemini reviewer is not started and its task fails; pick another reviewer. With no
shell, the harness runs `git log`, `git diff` and `git status` for them. Each output is saved whole
under `<data dir>/evidence/<task id>/`, which the reviewer may read (`--include-directories`);
the prompt quotes what fits in 12,000 characters and names the files for the rest. Gemini's read
tools skip the git-ignored `.harnessboard/notes.md`, so a copy of the notes goes there too. Tasks that
skip permissions (the default) run in `yolo` mode, and other tasks in `auto_edit` mode, where
shell commands are refused. Gemini does not report usage, so it has no quota reading on the
board; a usage-limit error pauses the task and retries it later. The Gemini adapter has not
been tried against the real CLI yet. How to add another CLI is in [architecture.md](architecture.md).

**Permissions:** tasks run with `--permission-mode acceptEdits` and a list of allowed tool
rules such as `Bash(npm *)`:

- **Presets** cover common needs: `git` (the default, so the agent can commit), `node`,
  `python`, `rust` (`cargo`, `rustc`), `gradle`, `docker`, `web` (`WebFetch`, `WebSearch`) and `files`. `docker` is
  nearly unrestricted, because a container can mount any folder. A task created on the
  board gets `git`; pick others with `--preset` in the terminal.
- Add single rules with `--allow`. Entries that are not tool rules, such as a sentence, are
  rejected instead of being silently ignored.
- **Dangerous things are asked, not refused:** with auto-approve (the default, see below)
  only dangerous tool uses pause the task; with it off, every tool the rules do not
  cover does. The task pauses as **Needs permission** and waits for you. Allow it once, allow it
  and add a rule to the task (the agent's suggestion, e.g. `Bash(node *)`, is filled in), or
  deny it with a reason the agent is told. In the terminal: `hb allow <id> [--suggested]
[--rule RULE...]` and `hb deny <id> [reason]`. A waiting task keeps its slot; reviewers are
  never asked and stay read-only.
- Change a task's rules while it is not running: **Details → Allowed tools → Edit** on the
  board, or `hb tools <id> RULE...`.
- **For every task:** **Allow for all tasks** on a request (or `hb allow <id> --global`)
  adds the rule to `allowedTools` in your user config. Every task's sessions get these rules
  on top of their own. Edit them with `hb global-tools [RULE...]` or in the config file.
- **Auto-approve** (on by default; the only permission choice when creating a task on the
  board, also under Details, `--no-auto-approve`, or `hb auto <id> on|off`): tools the rules do not cover are allowed
  without asking, except dangerous ones, which still ask and say why. Dangerous means
  wiping the system or your home directory (`rm -rf /`, `rm -rf ~`), writing to a disk
  (`mkfs`, `dd of=/dev/...`), shutting the machine down, writing to system paths (`/etc`,
  `/usr`, `~/.ssh`, `~/.claude`...), and deleting recursively outside the task's worktree.
  `git push`, `sudo`, network commands, containers and MCP tools are allowed. A dangerous
  request can only be allowed once; it offers no rule to remember. A list like this cannot
  catch everything, so it is a safety net, not a sandbox. It can be switched while the task
  runs. Tasks created before 0.0.10 keep their old setting.
- `--skip-permissions` removes all checks; use it only in a sandbox.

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
  directory a worktree commits to (read-only for reviewers), the CLI's login and settings
  (`~/.claude` and `~/.claude.json`, `~/.codex` or `~/.gemini`) and a Gemini reviewer's
  evidence folder (read-only). Nothing else of your computer is visible to the agent.
- **You build the image:** it needs the profile's `command` on its PATH, plus whatever the
  task runs (git, node, your build tools). Harnessboard does not pull or build it.
- **Commits carry your git identity:** your `~/.gitconfig` is not mounted, so the `user.name`
  and `user.email` git uses in the task's folder are passed in as `GIT_AUTHOR_*` and
  `GIT_COMMITTER_*`. Nothing else from your git config is (commit signing, aliases, hooks
  paths). If git has no identity on your computer, commits fail in the container too; set one
  with `git config --global user.name "Your Name"` and `git config --global user.email you@example.com`.
- **Gemini reviewers stay read-only:** the image's Gemini system policy folder
  (`/etc/gemini-cli/policies`) is replaced by an empty one they can not write to, so it can
  not switch off their read-only policy. A computer with its own system policies still
  refuses Gemini reviewers, in a container or not.
- **When docker is missing** or its daemon does not answer, the task fails with that reason;
  the agent is never run outside the container instead.
- **Limits:** Linux and macOS only (Windows paths can not be mounted at the same path). The
  agent runs with your user id and `HOME`; that home is an empty, writable folder that holds
  only what is mounted (the login, settings and task folder) and is thrown away with the container, so caches
  (`~/.npm` and the like) start empty on every session. No other environment variables are passed in, so
  sign in through the CLI rather than with an API key variable; `CLAUDE_CONFIG_DIR`,
  `CODEX_HOME` and `GEMINI_CLI_HOME` are not followed. The network stays open, so the agent
  can still reach its API and anything else online. On SELinux hosts the container runs
  without SELinux labels instead of relabelling your folders. The git directory is the whole
  repository's, so the agent can still change other branches. Not yet tried with a real
  agent CLI in a container.
