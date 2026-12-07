# PM-led tasks

Every task uses one PM conversation as the user-facing entry point. The PM agrees the
scope and acceptance criteria with you, then delegates implementation and verification
and reviews the architecture and functionality. Workers' permission requests go to the
global [Security agent](security.md), not to the PM. Delegation
summaries and PM acceptance carry the results forward; inspect individual worker results
in the Agent team tab.

```mermaid
flowchart LR
    U[User] <--> P[PM: direction and specification]
    P --> A[User approves once]
    A --> D[PM delegates to worker]
    D --> W[Worker: implement, test, commit]
    W --> R[PM: inspect code and verification evidence]
    R -->|required fixes| W
    R -->|report| V[User review]
    V -->|confirmed| F[Done]
    V -->|changes requested| P
    W -->|execution question| P
    W -->|permission| S[Security]
    S -->|unsure| U
```

## Create and configure

Choose a PM profile/model and the worker model pool in **New task**. The PM currently
requires a local Claude Code or Codex profile. Workers can use any configured provider,
including Docker profiles. No additional model API credentials are introduced.
Under **Available workers**, enable a profile, choose a model from its platform menu,
and click **Add model**. Repeat to allow multiple models; remove individual entries to
narrow the pool. The profile default is initially included. Custom model IDs remain
available when the platform does not list a model. These controls are also available
when editing a stopped task's PM configuration.
Only configured, explicitly permitted worker models can be dispatched.
**No workers:** leave every profile under **Available workers** unchecked and the PM does
all of the work itself, with `edit_work` and `continue_work` on its own model. `dispatch` is
then refused, and the PM reviews its own diff.

## Worker events

After specification approval the PM dispatches workers itself. Worker questions
(`ask_pm`), deliveries, failures and stops wake the PM, which answers or directs the
original worker with `continue_work`. Two kinds of event do not wake it:

- A nested child's delivery. Its parent worker is still running and goes on by itself;
  the PM reads the result in its next turn.
- `report_progress` notes. They are stored and shown in the Team panel, and the next PM
  turn receives only each job's latest note.

User messages and watchdog alerts wake the PM at once.

```bash
hb add "Add a dark mode toggle" --pm claude --pm-model sonnet \
  --worker claude:sonnet codex:gpt-5.5
hb approve 1
hb chat 1 "Please check keyboard navigation too."
hb stop 1
hb resume 1
```

The first specification always requires explicit approval, including supplied criteria.
Material scope changes use the same approval. Other uncertainties are questions answered
in the PM's terminal on the Agent team tab; answering a question does not approve a
specification.

```bash
hb pm 1                             # inspect PM configuration
hb pm 1 --config '{"agentId":"claude","model":null,"effort":null,"workers":[{"agentId":"codex","models":[null]}]}'
```

Stop a task before changing its PM configuration. The Details panel shows PM and worker
usage, child results and acceptance findings. Standard task totals include every managed
PM and worker session exactly once; missing provider usage stays unknown.

## Worker watchdog

The watchdog finds stuck managed workers **without calling any model**. It only notifies
the PM or pauses one worker; it never cancels or kills work, deletes files or worktrees, or
dispatches again. Alerts are recorded as `watchdog` events and wake the PM directly, so
event coalescing never delays them. There is no polling: each running worker
has one deadline timer and one idle timer, and nothing scans.

- **Expected time.** `dispatch`, `edit_work` and `continue_work` accept an optional
  `expectedMinutes` (a number above 0, at most 10080). The PM should supply it whenever it
  can estimate. Other values are rejected. The estimate and the actual run time (time spent
  executing, not waiting) are stored on the work record and shown in the Team panel and in
  `hb show`.
- **Deadline.** At the estimate × 1.5 (30 minutes × 1.5 when there is no estimate), a worker
  that is still running produces one `watchdog` event. A `continue_work` with a new
  `expectedMinutes` starts the deadline over, including for a worker that is still running
  (then only the estimate changes; the message is not delivered). A reported deadline is not
  repeated until a new estimate arrives.
- **Idle.** No transport event for 15 minutes produces one `watchdog` event; any event
  resets the clock, and an idle stretch is reported once.
- **Repeated failure.** Checked when a tool result arrives: the same environment error
  twice in a row (missing command or module, no name resolution, full or read-only disk), or
  the identical failed call (same tool and exact arguments) three times in a row, pauses that
  worker. Pausing ends only the current CLI turn: the session, files, worktree and branch are
  kept, the work shows as waiting for the PM, and the PM receives a bounded excerpt (at most
  2 KB) of the last failing output. Resume with `continue_work` and new direction. The
  environment classifier is deliberately narrow; test, compiler and lint failures never match.
- **Pausing the clocks.** Timers run only while the worker executes. They stop while the
  agent waits for a permission answer, and a worker that is queued, waiting for the PM or
  user, or in `wait` has no turn running and so no timers. Each turn resumes with the
  remaining time recorded on the work record. Completion, failure, cancellation and task
  stop clear every timer. After a restart nothing is replayed: interrupted jobs are stopped,
  and a continued job picks up its recorded remaining time.

Thresholds are the `pmWatchdog` settings in [configuration](configuration.md).

## Event coalescing

With fewer than two managed workers running, every worker result wakes the PM at once.
While two or more run, the harness holds results and starts one PM turn when either:

- the waiting results reach the smaller of the number of running workers and the
  threshold cap (default 3), or
- the oldest waiting result has waited the maximum delay (default 20 seconds). A delay of
  0 turns coalescing off.

The turn reads every waiting result, in arrival order, once. A worker failure or stop, and
a delivery after which fewer than two workers run, start it at once. A user message or a
watchdog alert wakes the PM immediately, and that turn also shows the held results.

The only timer is armed from the oldest waiting result's own timestamp and is cleared when
a PM turn takes the results and when the task stops. After a restart the first PM turn sees
the results it has not read. Settings: `pmCoalescing` in [configuration](configuration.md).

## Delegation and permissions

PM and workers choose whether to delegate based on dependencies, elapsed time, context
and token cost. Small tasks need no extra agents; tightly coupled edits should stay with
one agent. There is no fixed two-worker limit. Local Claude Code and Codex workers can
use the same managed delegation tools as the PM; Docker transports currently
remain leaf workers because they cannot reach this task-scoped MCP bridge. The `profiles`
tool reports delegation support. Native CLI subagents remain disabled.

Each delegated job records its parent. PM can inspect the whole tree; workers can manage
only their descendants, within their original scope and permitted profile/model pool.
Read-only workers cannot delegate write access or make PM specification decisions.
Workers use `ask_pm` for missing information or authorization; the PM answers with
`continue_work` or asks the user, who answers in the PM's terminal.

Dispatch returns immediately. For independent development, PMs and workers use
`workspace: "branch"` with explicit `writePaths`: repository-relative filenames or directory
prefixes ending in `/` (no globs). Each job must describe one bounded feature, its exclusions,
interface contracts and concrete acceptance tests. Sibling jobs cannot claim overlapping
paths; a branch child must stay within its parent's ownership. Assign shared API/schema
changes to one owner or complete that prerequisite before parallel implementation. Do not
edit a child's owned paths while it runs. Disjoint paths reduce Git conflicts but cannot
prove that interfaces or behavior are compatible: the parent still owns integration tests.

A branch job forks its parent's current clean committed HEAD into a private branch and
worktree and can write concurrently with other private workspaces. Dirty or busy sources
refuse branching. All transport execution, commit checks and delivery evidence use that
job's directory. Ownership violations fail delivery. `continue_work` preserves the branch,
worktree and model conversation. The Team panel shows branch, workspace, owned paths and
the last integrated commit.

Use `integrate_work` after a direct child delivers clean committed work. It merges into the
parent workspace (the task workspace for PM children), serializing integration into that
directory. Conflicts return paths and the target commit without changing target files or
index. Continue the same child to merge that target commit, resolve within its ownership,
commit and test, then retry integration. Inspect and test the combined result before
acceptance. Parents cannot deliver, and the PM cannot accept, unmerged completed branches.
Branch/worktree state survives cancellation and restart for explicit inspection and reuse;
it is retained with the delivery evidence rather than deleted automatically.

Omitting `workspace`, or selecting `"shared"`, preserves the shared-directory workflow for
coupled work and special build/install jobs. Shared writers queue per directory; a parent
using shared write children must call `wait` and end its turn before they can acquire the
directory. Independent read-only work can still run in parallel. Waiting is not completion
and does not require a final clean commit at a shared handoff boundary. `report_progress`
records meaningful milestones or blockers without model polling.

The PM retains all user-facing responsibilities: initial specification discussion and
approval, progress reports, necessary questions, scope changes, review and final acceptance.
Worker results return through their parent; the PM also receives compact status updates
for supervision. Cancelling a job cancels its descendants and retains files and evidence.
A parent cannot complete with unfinished children, and final acceptance checks the entire tree.

Explicit existing tool rules still apply. Routine shell commands are allowed without
asking anyone, and the history marks them as routine:

- **Reads**, such as `git status`, `ls`, `cat`, `grep` or `sed -n 1,40p`.
- **Builds and tests**, such as `cargo test`, `pnpm build` or `pytest`. They count as routine
  only when they run inside the task's worktree or a worker's worktree.

A command stops being routine when any of these is true:

- It reads a credential store, such as `~/.ssh` or `~/.config`.
- It writes outside those worktrees or the temporary folder.
- It uses shell syntax the harness cannot check, such as variables, command substitution or
  here-documents.

Other worker permission requests go to [Security](security.md), which allows them, denies
them with a reason the worker reads, or hands them to you. User and Security decisions are
separately attributed in history.
Platform and operating-system restrictions still apply; the harness never silently
enables unrestricted mode.

Stopping a task stops its children and invalidates pending permissions. After a restart,
interrupted children are marked stopped and shown to the PM rather than dispatched again.
The PM must inspect existing work before explicitly continuing it. Old permission IDs are
not replayed. Historical failed/stopped work remains visible even without new child events.
`wait` rejects empty waits. If the PM ends without a next step, the harness gives one
corrective turn; continued inaction becomes an explicit coordination failure, not a fake
request for user approval.

## Context and acceptance

The first turn of a PM conversation gets the full picture: an authoritative compact
work-tree snapshot, worker capacity and pending permissions.

Each later turn of that conversation gets:

- only the jobs whose snapshot changed;
- one "unchanged" line for capacity and permissions when they did not change;
- new progress and escalations, user messages, and changed specification or rule content.

After a compaction the full live state is sent again. Content hashes track the
specification, configured rule documents and worker pool per PM conversation. Worker continuations similarly avoid resending unchanged job
instructions and rules. Compaction restores required context. Original documents and
full evidence remain available when correctness requires inspection; the harness cannot
prevent a model from rereading repository files of its own accord.

Workers report exact test commands and outcomes, changes and remaining risks. Full worker
replies are stored as evidence outside the repository, with bounded summaries sent to the
PM. The PM inspects the real diff, relevant code, functionality and verification evidence,
and delegates any necessary fixes or missing tests. Acceptance requires all children to
be completed or explicitly cancelled, no pending permissions, a completed implementation
job and a clean current HEAD. It records architecture, functionality and verification
findings against that commit.

PM acceptance submits a completion report and moves the task to **Review**. The report
shows the summary, architecture, functionality and verification findings. The user checks
the result and chooses **Mark done** (or merges the changes) to complete it. Worktree changes are merged only when you choose
**Merge** or run `hb merge`; PM acceptance does not authorize publication. A merge conflict
returns to the PM for worker fixes and another acceptance pass.

## Agent team on desktop and phone

Open **Agent team** in a PM task to see robot nodes for the PM, workers and their subagents.
Reporting lines, current activity and status update from managed events. Select a node
for its goal, scope, acceptance criteria, blocker/result, observed/result commit, configured
and reported models, token breakdown, estimated API cost, execution time and event log.
Usage on a node covers only that agent; children are counted separately. Missing usage is
unknown, not zero. Activity is a reported milestone or tool event, not inferred progress.

Desktop shows a collapsible tree beside the inspector, with zoom, pan and fit controls.
Phones show connected hierarchy cards with bounded indentation; selecting a robot opens
full-width details. Back preserves the tree's branch state and scroll position. Selection
survives rotation. Controls support touch and keyboard; status also has text labels.
Selecting an agent opens its terminal: prompts to the PM go to the task conversation, and
prompts to a worker continue that worker's conversation after its current turn (the PM is told).

## Tasks from older versions and validation

Tasks of the retired kanban and Loop workflows no longer load or run, and cannot be
converted. A notice above the board, and `hb legacy`, list them; confirming deletes them
with their worktrees after the database is backed up to `backups/` in the data folder.

The PM secretary was retired in 0.3.20. The first start after updating deletes its events
(`pm_secretary*`), which nothing reads any more, and shrinks the database file; the
database is backed up to `backups/` first. Its sessions and their usage stay.

Automated tests cover the tool transport, approval, dispatch, worker reuse, permissions,
cancellation, concurrency, restart and migration using scripted agents. Live Claude Code
and Codex model turns, managed nested delegation on live providers and desktop/phone interaction remain separate
acceptance checks. No local installer is built by this change.

## Manual acceptance

Automated coverage uses managed scripted CLI processes and real desktop/mobile browser
viewports. It does not claim live-model quality, real-phone acceptance or an installed
Electron upgrade. Check these before release:

- With local Claude Code and Codex, approve a small task, delegate independent analysis,
  then delegate an edit from a worker. Expect one writer at a time, child results returned
  to the parent, and the PM to review the integrated current commit.
- On a real phone, open Agent team, expand a deep branch, inspect model/token details,
  return and rotate. Expect usable touch controls, retained selection/scroll and no page
  overflow; the PM terminal and approval actions must remain reachable.
- In the desktop app, inspect a larger tree with zoom/pan/fit, switch agents and stop the
  task. Expect the whole subtree to stop and old results to remain inspectable.
- Leave a real worker stuck (for example a command that hangs, or a missing tool it keeps
  retrying) and expect a `watchdog` alert in the PM turn and a pause for repeated failure.
- Compare the PM's `expectedMinutes` with the actual run time for several real jobs.
- With two or more workers, compare the PM turn count and tokens against one turn per
  worker result.
- Restart an interrupted task explicitly. Expect the PM to see stopped workers and inspect
  existing files before continuing, without requesting unchanged specification approval.

PM tasks also accept existing folders without Git or commits. These tasks run in the selected folder; Harnessboard creates an empty local bookkeeping commit without staging files. After specification approval, PM arranges project setup, ignore rules and project commits according to the configured coding standards. Remote repository creation still requires explicit authorization.

## 使用者溝通與授權

執行訊息固定由 Worker → PM → 使用者傳遞。PM 的 `ask_user` 會建立使用者待辦；worker 用
`ask_pm` 問 PM。PM 等待回答期間仍以事件喚醒處理其他已核准工作，不輪詢；新增問題會被拒絕，
原問題保持不變，PM 必須保留其餘決策直到原問題回答。

權限請求不經過 PM，而是交給全域的 [Security](security.md)：明確危險的直接拒絕並把原因回給
worker，沒把握的才交給使用者。使用者可在任務面板允許一次、允許並新增任務或全域規則，或拒絕並附
訊息；決策記為使用者。停止或重啟會使請求失效。一般文字回答只作 PM 背景資訊，不自動批准任何
CLI 請求。團隊面板分別呈現等待 Security、等待使用者授權、等待 PM 決策。重啟不恢復舊 CLI 授權，
舊 worker 標記中斷，由 PM 明確續派；歷史事件不改寫。

## Provider usage balance

Before new delegation, the PM and delegating workers inspect `profiles`: it includes
live subscription quota for both five-hour and seven-day windows, reset times,
blocking state, and provider-wide active and dispatched job counts within this task.
These counts include all worker profiles of the same provider; they are not token
measurements. The PM receives an updated snapshot on every turn.

For interchangeable work, prefer the permitted Claude Code or Codex provider with
more quota headroom, then the less occupied provider when usage is comparable or
unknown. Missing telemetry is unknown, not unused quota. Capability and explicit
user choices take priority. Continue an existing job with its original worker to
avoid paying for repeated context; do not create extra jobs to force equal counts.
This is guidance for model decisions, not a forced round-robin or automatic model
replacement. Only the task's permitted worker pool is eligible.

## Exact task approvals

When Security allows a request, the task keeps the full tool arguments, actual working
directory, reason and source request/session as an exact approval. Later identical
operations in that task reuse it, including across workers and restarts; queued requests
are checked again after an approval. Arguments, targets, edit contents and additional
privileges must match exactly. Denials and expired requests never create allow rules, and
storage failure leaves the worker waiting.

Requests Security hands to you appear in the task's Allow/Deny UI, including its needs-you
indicator and browser/phone notifications, with Security's reason. They do not consume the
PM's single unanswered `ask_user` slot. You can allow once, add task/global tool rules, or
deny with a message. The worker receives the decision and history attributes it to you; the
PM reads the result in its next turn as context only. Worker/task stop or server restart
removes the request and records an invalidation event; stale or mismatched
request/session/time identities cannot be approved.

Details → tool rules shows these records and lets you revoke them. Incomplete previews,
Codex directory/file grants without full edit evidence, and adb operations require fresh
review. Existing allowedTools rules remain supported. Full worker reports are available
from the team and usage panels; shortened summaries explicitly indicate truncation.

Codex read-only reviews use a dedicated scratch working directory for test/build/cache
output. The original source is outside the writable roots; review prompts identify both
paths. A resumed MCP thread receives the current task-scoped bridge configuration.
CI runs only when a release version tag is pushed. PATCH builds are verified locally
without creating a tag or triggering CI.

## Cost-first dispatch and PM integration

PM task settings accept `dispatchPolicy` (`strategy: "costFirst"`, `maxWorkers: 1..6`,
`maxExtraTokenRatio`, default `0.2`). Historical configuration remains readable.
The execution limit covers all descendants; waiting parents release their slot,
while directory ownership still serializes shared writers. Queued work makes no model call.
Dispatch admission is serialized so concurrent sibling requests cannot claim overlapping paths.

Dispatch plans may include `workType`, `reuseWorkId`, `sequentialTokens`,
`parallelTokens` and `estimateBasis`. A reuse candidate returns `outcome: "continue_work"`;
an estimate above the policy returns `outcome: "ineligible"`. Accepted work returns
`outcome: "queued"` with a work ID; consult work status for its actual execution state.
Unknown estimates remain unknown. Profiles expose available slots and per-model task-local
usage samples, including failed work and resumed conversation deltas. Less than five samples
is insufficient evidence; estimates are token comparisons, not monetary charges.

For a completed branch conflict, the PM may call `resolve_integration` with the work ID,
the exact configured task `verification` command and a `reason`. A model cannot introduce an arbitrary shell command through this tool. It locks the source directory, runs a PM
editing session there, checks committed delivery and path ownership, runs verification,
and retries integration into the direct parent. The task's repository and permission rules
still apply. Ownership is checked before integration; CLI filesystem isolation is at worktree
level, so this check does not prevent an editing process from touching an out-of-scope file.
Failures preserve files and merge state and emit `pm_integration` audit events.

Task 33 is not resumed by this change. Its historical base-workspace commits and dirty files
are untouched. Migration of legacy base-workspace tasks to isolated task branches,
a deterministic task 33 token replay, and grouped retry/integration accounting still need
implementation and acceptance. Per-role/type cost samples, enforced per-file edit boundaries, and automatic
recommendations for dependent assignments are also pending. Dependency admission currently
retains the existing rejection behavior. Repair sessions preserve an interrupted merge, but
recovery after verification fails on an already committed repair still needs a dedicated path.
These gaps mean this PATCH is not full acceptance of the collaboration plan.

## PM implementation sessions

The coordinator stays read-only and can research with web search/fetch tools. After
approval of the latest specification, `edit_work` starts a bounded PM implementation
using the configured PM profile/model, even when that model is absent from the worker
pool. Supply goal, acceptance, scope, explicit writePaths and a dispatch plan. It runs
asynchronously through the managed job scheduler in a private branch; use `wait` to
yield, `continue_work` for follow-ups, and `integrate_work` before acceptance.

PM implementation sessions have the same workspace ownership, verification, permission,
quota and interruption recovery rules as managed workers. The coordinator handles their
escalations without blocking on its own permission requests. Existing changes survive
interruptions. Review the actual integrated HEAD and tests before submitting acceptance;
PM-owned implementation counts as completed implementation work. Publishing still
requires user authorization.
