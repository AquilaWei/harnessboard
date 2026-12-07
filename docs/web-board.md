# Web board

New tasks automatically discuss their specification in Draft. Only explicit spec
approval moves them to Pending, where normal quota and slot scheduling applies.
Prefilled criteria are discussion input, not approval. This applies to the UI, CLI
and API; `confirmPlan` and `queue` creation fields are deprecated and ignored.
CLI `--no-discuss` and `--no-confirm-plan` are no longer supported; `--no-queue`
is deprecated and does not prevent automatic discussion.

`hb serve` also serves the board at **http://127.0.0.1:4317**:

- **Version next to the name:** the header shows the server's version (for example
  `v0.0.21`), in the browser and in the desktop app alike.
- **Five stages that fit one screen:**
  - **Draft:** not started, or its spec is being planned with an agent
  - **Pending:** planned and waiting; the harness starts these by itself, one at a time,
    when the agent's quota allows. Drag a card above or below another to set its order;
    dropping in blank space puts it last.
  - **In progress:** queued, running, or waiting for quota
  - **Needs you:** ready for review, failed, or stopped
  - **Done**

  Each card shows its exact state as a labelled chip.

- **Every card says what is happening** in one sentence, for example "claude is managing
  the task", "The PM is waiting for your answer", or "Paused for quota; continues at 20:40".
- **Every card has one button** for the next step: Plan the spec, Start, Stop, Review or
  Retry. Dragging between stages still works and follows the same rules. You can drag an
  idle task to **Draft** to discuss it again. Only tasks with a confirmed spec can
  move to **Pending** or **In progress**; a running task has to be stopped first.
- **Plan now, run later:** **Plan the spec** discusses a draft with the PM while it stays
  in Draft. When you approve the criteria, the task moves to **Pending** instead of
  starting. Pending tasks start in order whenever quota is available and a slot is free, so
  after the quota resets they are taken up one by one. **Start** on a pending card runs it
  now. Reopening a done task keeps its branch and history; planning a draft that already has
  agreed criteria asks what should change, and the PM discusses the spec again.
- **Task panel:**
  - At the top, the current situation and what you can do about it (for example Merge or
    Mark done). The PM's acceptance report is shown right there.
  - **Agent team:** the PM and the workers it sent, with what each is doing. Select one to
    open its **terminal** beside the tree: its output and a prompt line (Enter sends,
    Shift+Enter starts a new line).
    - The **PM's terminal** is the task conversation: your prompt wakes the PM, also while
      workers are running, and its questions are answered here. It also copies `hb open <id>`
      to work in Claude Code itself.
    - A **worker's or subagent's terminal** shows that agent's log. Your prompt continues its
      own conversation once its current turn has ended (until then it is shown as waiting),
      and the PM is told what you wrote.
  - **Timeline:** each session with its role and agent, handoffs, the agreed criteria,
    permission requests and merges.
  - **Changes:** the commits on the task branch (open one for its patch), then the diff against the base branch.
  - **Log:** the live log.
  - **Details:** tokens, estimated cost and time; paths, agents and budget. The cost is the
    CLI's estimate at API prices; a subscription is not charged per token. A task in review or
    done also shows a one-line summary under its status.
- **Models and reasoning effort:** in **New task** and in the task's Details, the PM and
  each worker have a **Reasoning effort** select next to its model. It lists only the levels the
  chosen model offers (with "Profile default", the profile's own model), and each level's
  description shows as its tooltip. **Default** names the level that will apply when one is
  known: the profile's effort, else the CLI's default (Codex names one; Claude Code does
  not). Switching to a model without the chosen level resets it to Default. The select is
  hidden for a model typed by hand, and for "Profile default" when the
  profile names no model. The editor's summary shows the level after the model (`· High`). A stored
  level the model does not offer stays selected as "(not offered by this model)" until you
  pick another.
- **Picking a repository:** type a path (`~` works) or click Browse… to walk through your
  folders. Git repositories are marked. The field checks what you picked right away: missing
  folder, not a repository (with the command to fix it), or no commits yet.
- **Context meter** while a session runs. It is blue under budget, amber past the wrap-up
  point and red past the limit, with ticks at both.
- **Admin chat:** **Admin** in the header opens a chat with the
  [Admin agent](configuration.md): ask about Harnessboard or task progress. Its price
  refreshes, branch names and commit drafts show as lines between the messages.
- **Quota:** the header shows the 5-hour usage of each platform you use (Claude, Codex);
  click one for both windows and the pause level. Each platform pauses on its own. Claude
  Code reports usage while it runs; Codex does not, so Harnessboard reads it every minute
  from the session logs Codex keeps under `~/.codex/sessions`, which also counts what you
  used in Codex yourself. It is also read at startup, before any task starts. A running
  session also stops as soon as its platform reaches the pause level, and continues in the
  same conversation after the reset. A task that hits the limit waits until the reset time
  the platform gives, or `quotaRetryMinutes` when none is known. For Codex this is the reset
  of the used-up window; when the latest reading shows neither window used up, the sooner
  reset is tried first.
- **Tasks from older versions:** tasks of the retired kanban and Loop workflows no longer
  run. A notice above the board lists them and deletes them once you confirm, after backing
  the database up (the same as `hb legacy --delete`).
- **Settings:**
  - Concurrency, the quota pause level of each platform (Claude, Codex) and the default task
    size. These are saved to your user config file.
  - The agent profiles and whether each CLI runs, with each profile's default **Reasoning
    effort** (see [configuration](configuration.md#config-files-agents-and-permissions)),
    saved with Save.
  - Language (English, 繁體中文) and theme (system, light, dark), which apply to this browser
    only.
  - **Notify me when a task needs me:** a desktop notification from this browser when a task
    waits for permission, approval or review, or fails, while the board is open but not in
    front. Click it to open the task.

The API accepts only loopback `Host` headers, plus this computer's own Tailscale name and any
`remoteHosts` in `config.json`, for [phone access](phone-access.md), and it requires a custom header on every write. A web page you
visit cannot drive your agents through the browser.
