# Command line (`hb`)

Every task is run by a PM agent, which agrees on a specification with you, sends workers to
do the work and reviews what they deliver. New tasks discuss their specification in Draft;
only your explicit approval moves them to Pending, where normal quota and slot scheduling
applies. Criteria given with `--criteria` are input to that discussion, not approval.

Every `hb` command and flag, and how merging, working on the base branch and deleting behave.

## Commands

| Command                                                                               | What it does                                                         |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `hb add <prompt> [--size small\|medium\|large] [--soft N --hard N] [--allow RULE...]` | Create a draft and discuss its spec with the PM                      |
| `--pm <profile>` / `--pm-model <m>` / `--pm-effort <level>` on `add`                  | Choose the PM's profile, model and reasoning effort                  |
| `--worker <profile[:model]...>` on `add`                                              | Choose which agents and models the PM may send as workers            |
| `--criteria <text>` / `--verify <command>` on `add`                                   | Draft criteria for the discussion; a command the PM verifies with    |
| `--on-base` on `add`                                                                  | Work directly on the base branch, without a worktree (below)         |
| `hb plan <id>` / `hb feedback <id> <text>` / `hb approve <id> [--criteria <text>]`    | Read, discuss and approve the proposed criteria                      |
| `hb spec <id> <text>`                                                                 | Ask the PM to revise an approved spec; you approve the revision      |
| `hb pm <id> [--config <json>]`                                                        | Show or change a stopped task's PM and workers                       |
| `hb agents` / `hb agents --models <profile>`                                          | List agent profiles, and agent CLIs found without one / their models |
| `hb ls` / `hb show <id>`                                                              | List tasks / show sessions, context, tokens, estimated cost and time |
| `hb logs <id> [-f]`                                                                   | Print or follow the log                                              |
| `hb stop <id>` / `hb resume <id>`                                                     | Stop, or queue again                                                 |
| `hb discuss <id> [-m <change>]`                                                       | Discuss a draft's spec; once approved it waits as pending            |
| `hb pend <id>` / `hb draft <id>`                                                      | Line a task up for automatic start / take it back to draft           |
| `hb move <id> [--before <id>]`                                                        | Reorder a task in Pending; without `--before`, put it last           |
| `hb diff <id>` / `hb open <id>` / `hb done <id>`                                      | Review, take over the PM conversation interactively, finish          |
| `hb chat <id> <message>`                                                              | Write to the task's PM and print its reply                           |
| `hb pricing refresh [--provider codex\|claude] [--yes]`                               | Update your Codex or Claude prices with local AI (below)             |
| `hb commits <id>`                                                                     | List the commits on the task branch                                  |
| `hb merge <id>`                                                                       | Merge a reviewed task into its base (below)                          |
| `hb delete <id>`                                                                      | Delete a task that is not running (below)                            |
| `hb legacy [--delete]`                                                                | List tasks of the retired kanban and Loop workflows, or delete them  |
| `hb allow <id> [--suggested] [--rule RULE...] [--global]` / `hb deny <id> [reason]`   | Answer a tool use an agent waits on                                  |
| `--preset git,node,...` on `add`; `hb tools <id> [RULE...]`; `hb global-tools`        | Choose allowed tools; show or change them                            |

**Choosing models and reasoning effort.** The PM's model and effort are set with `--pm-model`
and `--pm-effort`; each worker entry may name a model (`--worker codex:<model>`). Left out, the
profile's model and effort apply, and without those the CLI's own defaults.
`hb agents --models <profile>` prints each model with an indented `efforts: low, medium, high, …`
line of the ids the options take, plus `(default medium)` when the CLI names its default.

```bash
hb add "Refactor the parser" --pm claude --pm-model opus --pm-effort high --worker codex claude:sonnet
```

**Tasks from older versions.** Tasks created with the retired kanban workflow or Loop mode no
longer load or run. `hb legacy` lists them; `hb legacy --delete` backs the database up into
the data folder's `backups/`, then deletes them with their worktrees. The board offers the same.

**Merging a task** (`hb merge`, or **Merge into main** in the task panel of a task in
review) merges its branch into the branch it started from with a merge commit,
keeping every commit of the task. The merge commit is one English line named after the
task's oldest feat, fix, perf or refactor commit, such as `fix: keep the nearer stop (task #N)`,
or `chore: merge task #N` when it has none. The task is then done, and its worktree and
branch are removed.

- Your own checkout only changes if it has that branch checked out. It is then
  fast-forwarded to the merge, and git refuses if your local changes would be overwritten.
- If the base branch changed the same lines in the meantime, nothing on it changes. The
  base is merged into the task's worktree instead, and the task's agent resolves the
  conflicts and commits. The task comes back for review; merge again when you are happy
  with it.
- **Mark done without merging** keeps the old behaviour: the branch stays for you to merge.
- Needs git 2.38 or later.

**Working directly on the base branch** (`--on-base`, or **Work directly on …** in New
task) skips the worktree and the branch. The agent works in the repository folder itself, so
its commits land on the base branch as it goes and there is nothing to merge: approving the
review marks the task done. The card shows **on main** (or whichever branch it is).

- The base branch must be checked out in that folder when the task starts.
- Only one such task holds a folder at a time, from when it is queued until it is done,
  stopped or failed (review included). Starting another one there, or merging another task
  into that branch, is refused with the number of the task holding it.
- Its diff and commit list cover only what it committed while it held the folder, not
  commits you or other tasks made in between. Changes already uncommitted in the folder
  when it starts count as its work.
- `hb open` is refused for these tasks; use `hb chat` instead.
- Deleting one removes its history only: no folder and no branch.

**Deleting a task** (`hb delete`, or **Delete** in the task panel) removes its history and
its worktree folder, including edits that were not committed. The branch is kept, so
committed work can still be merged; remove it with `git branch -D` when you no longer need
it. Stop a running task first.

## Updating price tables

`hb pricing refresh` updates the prices used for cost estimates. It asks the running server
(start `hb serve` first), which reads the provider's official pricing page, asks local AI to
extract the prices, checks the answer strictly and returns what would change. It needs
[local AI](configuration.md#config-files-agents-and-permissions) enabled in your config.
Harnessboard also does this automatically, at most once a day per provider, when it meets a
model without a price ([usage estimates](configuration.md#usage-estimates)).

```bash
hb pricing refresh                     # Codex prices: show the diff, ask y/N
hb pricing refresh --provider claude   # Claude prices from the Claude pricing page
hb pricing refresh --yes               # write without asking
```

- **Providers:** `codex` (default, [OpenAI pricing](https://developers.openai.com/api/docs/pricing))
  and `claude` ([Claude pricing](https://platform.claude.com/docs/en/about-claude/pricing)).
- **Strict checks:** valid JSON with only the expected fields, finite numbers from 0 to 1000 USD
  per million tokens, cached input no higher than input, and model ids in the provider's format
  (`gpt-…` / `codex-…` or `claude-…`). Any violation rejects the whole answer and nothing is
  written.
- **Diff first:** changed prices are shown as `~`, new models as `+ NEW MODEL`. Models the page
  no longer lists keep their current prices.
- **Writes only on confirmation:** `y` at the prompt or `--yes`, within 15 minutes of the
  preview. The prices go to your `prices.json` next to the config file, which takes precedence
  over the bundled tables; the repository is not changed.
- **Without local AI** (disabled, or the `localai` binary is missing) or without a running
  server it prints why, exits with a non-zero code and changes nothing.
