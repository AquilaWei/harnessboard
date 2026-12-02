# PM-led tasks

New tasks use one PM conversation as the user-facing entry point. The PM agrees the
scope and acceptance criteria with you, then delegates implementation and verification,
judges permission requests, and reviews the architecture and functionality. Existing
tasks keep their fixed-role workflow.

PM tasks do not show the legacy Handoffs tab: delegation summaries and PM acceptance
carry the results forward. Inspect individual worker results under Details. Historical
role notes remain available on legacy tasks.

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
    W -->|permission or execution question| P
```

## Create and configure

Choose a PM profile/model and the worker model pool in **New task**. The PM currently
requires a local Claude Code or Codex profile. Workers can use any configured provider,
including Gemini and Docker profiles. No additional model API credentials are introduced.
Under **Available workers**, enable a profile, choose a model from its platform menu,
and click **Add model**. Repeat to allow multiple models; remove individual entries to
narrow the pool. The profile default is initially included. Custom model IDs remain
available when the platform does not list a model. These controls are also available
when editing a stopped task's PM configuration.
Only configured, explicitly permitted worker models can be dispatched.

## PM-appointed secretary

After specification approval, the PM directly dispatches workers and may use
`appoint_secretary` to select a permitted local Claude Code or Codex model. Dispatch
ensures an appointment even when the PM omits it. Automatic selection prefers permitted
model names containing haiku/mini/nano/small/flash, otherwise the first available local
profile/model; names do not guarantee price. Include a lightweight model in the permitted
pool, or let the PM explicitly select one. Appointment does not start a CLI.

During execution, all worker progress, questions, delivery and failures pass through the
secretary first. It summarizes routine progress and handles clearly authorized routine
permissions. For a simple question completely answered by approved instructions, it can
use `reply_worker` with a verbatim quote from the specification, assignment or applicable
rules. The harness validates the quote and the original pending worker identity before
resuming that worker. A repeat question after a secretary answer must go to the PM.

If uncertain for any reason, the secretary immediately uses `escalate_pm`. Technical
decisions, scope changes, failures and delivery review require escalation; it cannot finish
a batch while questions or deliveries remain unresolved. Escalation preserves the original
worker IDs, questions and evidence. The PM personally answers or directs the original
worker with `continue_work`; subsequent execution messages return to the secretary.
The secretary cannot dispatch, edit files, contact the user or accept delivery.

Each batch also includes the initial goal, scope and acceptance of only the workers
referenced by its permissions, progress or results, plus their recorded PM
`continue_work` instructions in chronological order. This includes permission-only
batches and historical worker session IDs. Explicit later PM instructions can revise
earlier task details; unclear conflicts still go to the PM. Routine work does not
require every filename or command to appear in the top-level specification.
These instructions survive restarts; old follow-ups that were never recorded are
not reconstructed. Worker reports cannot create new authorization.

The harness handles its own MCP tool confirmations directly. Higher-risk permissions are
deterministically escalated by the secretary router without an extra model call. User
messages still wake the PM directly and preempt an active secretary batch.

Each batch starts a fresh conversation with approved instructions and pending events,
without the PM/worker transcript. Concurrent events remain pending for a later batch.
A batch ends after handling its supplied messages and permissions, even while workers
are still running. If the model completes its turn without `finish_batch` or
`escalate_pm`, the router hands that batch to the PM and keeps the secretary available;
unanswered permissions remain pending.
Failure, 60-second timeout or quota exhaustion escalates once and suspends secretary
processing. After 10 minutes the next batch tries the same secretary again if its model is
still permitted and its provider has quota; the PM can also reappoint one sooner. If no permitted local profile is available, a visible
notice records that the PM handles events directly. Restart preserves appointment and
cursor; expired permissions and worker questions cannot be answered again. Existing PM
tasks adopt the router when their workflow next starts; running processes need a restart.

The Team panel shows the secretary below the PM, with its model, status, batch history,
tokens and cost. Its usage is included in task totals and excluded from PM/worker totals;
permission history identifies decisions made by the secretary. Lightweight models still
use tokens: compare total task cost and PM run count when evaluating savings.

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
through Chat; answering a question does not approve a specification.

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
dispatches again. Alerts are recorded as `watchdog` events and wake the PM directly, so the
secretary and event coalescing never delay them. There is no polling: each running worker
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

## Secretary event coalescing

With fewer than two managed workers running, every worker event starts a secretary batch at
once, as before. While two or more run and the secretary is idle, the harness holds events
(worker results and low-risk permission requests) and starts one batch when either:

- the waiting events reach the smaller of the number of running workers and the threshold
  cap (default 3), or
- the oldest waiting event has waited the maximum delay (default 20 seconds). A delay of 0
  turns coalescing off.

A batch always takes every waiting event, in arrival order, once. These start it at once:
a worker failure or stop, a delivery after which fewer than two workers run, and
high-risk permissions (which go straight to the PM). A user message or a watchdog alert wakes
the PM turn immediately; that turn lists the worker results the secretary has not reviewed
yet, so none is hidden, and the PM turn then moves the secretary's cursor past them.
Waiting costs a worker blocked on a permission up to the maximum delay.

The only timer is armed from the oldest waiting event's own timestamp and is cleared when a
batch or PM turn takes the events, when the secretary fails, and when the task stops. After a
restart the first PM turn sees the unreviewed results. Without a secretary behaviour is
unchanged. Settings: `pmCoalescing` in [configuration](configuration.md).

## Delegation and permissions

PM and workers choose whether to delegate based on dependencies, elapsed time, context
and token cost. Small tasks need no extra agents; tightly coupled edits should stay with
one agent. There is no fixed two-worker limit. Local Claude Code and Codex workers can
use the same managed delegation tools as the PM; Gemini and Docker transports currently
remain leaf workers because they cannot reach this task-scoped MCP bridge. The `profiles`
tool reports delegation support. Native CLI subagents remain disabled.

Each delegated job records its parent. PM can inspect the whole tree; workers can manage
only their descendants, within their original scope and permitted profile/model pool.
Read-only workers cannot delegate write access or make PM permission/specification decisions.
Workers use `ask_pm` for missing information or authorization; the PM answers with
`continue_work` or asks the user through the existing Chat flow.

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

Other worker permission requests go to the PM,
which can approve and persist the exact task operation, deny it with a reason, or use `forward_permission` when the
impact or authorization is unclear. It cannot add permanent global rules through its
permission tool. User decisions and PM decisions are separately attributed in history.
Platform and operating-system restrictions still apply. Gemini currently cannot pause for
interactive approvals, so refused operations must be resolved by an alternative worker
or a user decision; the harness never silently enables unrestricted mode.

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
Agent details are read-only: send instructions and opinions through the PM Chat.

## Legacy tasks and validation

Existing records migrate to `workflow: legacy` without changing their role assignments,
files or events. `hb add --legacy` and `hb loop` retain the old workflow. To convert an
idle legacy task, use Details or:

```bash
hb pm 1 --convert --config '{"agentId":"claude","model":null,"effort":null,"workers":[{"agentId":"claude","models":[null]}]}'
```

Stop active sessions and resolve pending permissions first. Conversion preserves history
and approved criteria; draft criteria are not automatically approved. Legacy Loop tasks
become PM tasks without replaying their feature-by-feature workflow.

Automated tests cover the tool transport, approval, dispatch, worker reuse, permissions,
cancellation, concurrency, restart and migration using scripted agents. Live Claude Code
and Codex model turns, managed nested delegation on live providers and desktop/phone interaction remain separate
acceptance checks. No local installer is built by this change.

To compare consumption, run identical tasks with the same models and criteria using
`hb add --legacy` and `hb add`, then compare `hb show` usage, cache reads/writes, run count,
elapsed time and correctness. Prompt-size regression tests demonstrate omitted repeated
context; they are not a measurement of real token savings. No saving percentage is assumed.

## Manual acceptance

Automated coverage uses managed scripted CLI processes and real desktop/mobile browser
viewports. It does not claim live-model quality, real-phone acceptance or an installed
Electron upgrade. Check these before release:

- With local Claude Code and Codex, approve a small task, delegate independent analysis,
  then delegate an edit from a worker. Expect one writer at a time, child results returned
  to the parent, and the PM to review the integrated current commit.
- On a real phone, open Agent team, expand a deep branch, inspect model/token details,
  return and rotate. Expect usable touch controls, retained selection/scroll and no page
  overflow; PM Chat and approval actions must remain reachable.
- In the desktop app, inspect a larger tree with zoom/pan/fit, switch agents and stop the
  task. Expect the whole subtree to stop and old results to remain inspectable.
- Leave a real worker stuck (for example a command that hangs, or a missing tool it keeps
  retrying) and expect a `watchdog` alert in the PM turn and a pause for repeated failure.
- Compare the PM's `expectedMinutes` with the actual run time for several real jobs.
- With two or more workers, compare secretary batch count and tokens against the earlier
  one-batch-per-event behaviour.
- Restart an interrupted task explicitly. Expect the PM to see stopped workers and inspect
  existing files before continuing, without requesting unchanged specification approval.

PM tasks also accept existing folders without Git or commits. These tasks run in the selected folder; Harnessboard creates an empty local bookkeeping commit without staging files. After specification approval, PM arranges project setup, ignore rules and project commits according to the configured coding standards. Remote repository creation still requires explicit authorization.

## 使用者溝通與授權

執行訊息固定由 Worker → 秘書 → PM → 使用者傳遞。PM 的 `ask_user` 與 `forward_permission`
會建立使用者待辦；worker 用 `ask_pm`，秘書只能引用已核准指示回覆或升級給 PM。
秘書失敗或不可用時由 PM 接手。PM 等待回答期間仍以事件喚醒處理其他已核准工作，
不輪詢；新增問題會被拒絕，原問題保持不變，PM 必須保留其餘決策直到原問題回答。

PM 任務未轉交的底層 CLI 請求只供內部審查。PM 不確定權限決策時應使用
`forward_permission`，附上原因、影響與建議，不用 `ask_user`。轉交後使用者可在
任務面板直接允許一次、允許並新增任務或全域規則，或拒絕並附訊息；決策記為使用者，
PM 和秘書都不能再代答。轉交不占用一般問題的未回答名額；停止或重啟會使請求失效。
一般文字回答仍只作 PM 背景資訊，不自動批准任何 CLI 請求。
團隊面板分別呈現等待秘書審查、等待 PM 決策及 PM 等待使用者回答，其他工作可同時執行。
重啟不恢復舊 CLI 授權，舊 worker 標記中斷，由 PM 明確續派；歷史事件不改寫。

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

Permission routing is task rules → secretary → PM. A secretary or PM allowance first
persists the full tool arguments, actual working directory, reviewer, reason and source
request/session in the task. Later identical operations in that task reuse the approval,
including across workers and restarts; queued requests are checked again after approval.
Arguments, targets, edit contents and additional privileges must match exactly. Historical
allow-once decisions are not converted into reusable rules. Denials and expired requests
never create allow rules, and storage failure leaves the worker waiting.

When authorization is uncertain, the PM uses `forward_permission` with the current
`requestId`, `sessionId`, `ts`, and a `message` explaining reason, impact and recommendation.
Only these forwarded requests appear in the PM task's Allow/Deny UI, including its needs-you
indicator and browser/phone notifications. They do not consume the single unanswered
`ask_user` slot. Neither the PM nor the secretary may answer them or automatically release
them using a new exact approval rule. The user can allow once, add task/global tool rules,
or deny with a message, just as in a normal task. Global rules remain unavailable to PM tools.
The worker receives the decision, history attributes it to the user, and the PM wakes with
its result (request ID, allow/deny and denial message) as context only. Worker/task stop or
server restart removes the request and records an invalidation event for the PM; stale or
mismatched request/session/time identities cannot be forwarded or approved.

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
requires user authorization. The secretary remains limited to its management tools.
