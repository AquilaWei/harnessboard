# Architecture

This page is for contributors. It covers how Harnessboard is put together, how agents and
roles fit in, and what adding another agent CLI involves.

## Packages

```
web (React) ──REST/SSE── server (Hono, `hb` CLI)
                           └─ core
                               ├─ Harness     task lifecycle, public API, event fan-out
                               ├─ scheduler   concurrency limit, per-provider quota pause
                               ├─ PmWorkflow  the PM's turns, worker dispatch and acceptance
                               ├─ pm-tools    the MCP tools the PM and its workers call
                               ├─ runner      one agent session: spawn, parse, context budget
                               ├─ providers   agent profile → AgentAdapter
                               ├─ worktree    git worktrees and diffs
                               └─ Store       SQLite (node:sqlite): tasks, sessions, events
```

`shared` holds the types that cross package boundaries: the API views, events, and
profiles.

`desktop` is the Electron app. Its main process (`src/main.ts`) does four things:

- It reads the PATH from a login shell (`shell-path.ts`), so agent CLIs are found when the
  app starts from a launcher.
- It asks the configured port whether Harnessboard already runs there (`probePort`). If
  nothing is there, it starts the server in Electron's own Node, through
  `utilityProcess.fork`.
- It shows the board in a window.
- It stays in the tray when the window is closed.

The server it starts is `server/src/desktop.ts`, bundled with all its dependencies into
`dist/server.mjs`. That entry takes no arguments, because Commander misreads argv in a
utility process. Quit sends it a `shutdown` message over the parent port
(`runServer` in `server/src/run.ts`). Windows has no SIGTERM for that process, so the
message is how it stops cleanly; after 10 s the app kills it.

The installers come from `electron-builder`. They take their version from
`packages/server/package.json`, through `scripts/dist.mjs`.

## PM orchestration

Every task is run by `PmWorkflow` (`core/src/pm.ts`). Child snapshots and decisions are
durable events. Tasks of the retired kanban and Loop workflows (`workflow = 'legacy'` in the
store) are not loaded; `Harness.legacyTasks()` lists them and `deleteLegacyTasks()` backs the
database up with `VACUUM INTO` before deleting them. `Harness` still owns
worktrees, session execution, quotas, cancellation and token protection.

`pm-tools.ts` serves a short-lived, loopback MCP dispatcher through a generated stdio
bridge. Each PM run receives an independent capability with no task selector. Local Claude Code and Codex workers receive their own caller-bound bridge capability.
Workers can manage only descendants and cannot approve specifications or permissions.
Docker profiles currently remain leaf workers without this bridge. Closing the bridge revokes access.
The bridge uses Electron's Node mode when launched by the desktop utility process.

Dispatch is asynchronous. The PM yields its turn while workers run, and child events wake
it. Workers can delegate and yield to their own children through the same managed tools.
Parent IDs are persisted in child snapshots; absent IDs represent historical top-level jobs.
Independent readers run concurrently without a fixed agent-count cap. Writer access is held
only while a CLI process and its integrity checks run. A yielding parent releases it after
its process exits, then queued child edits can start; the parent resumes for integration.
Cancelled parents cancel descendants, and task stop/restart preserves the entire tree.
Native CLI delegation remains disabled so all children share managed permissions,
cancellation and usage accounting. Empty waits fail; a PM ending without a next step gets
one corrective turn before an explicit coordination failure.
Task totals contain managed sessions once; PM/child views filter those same usage records.
TaskView projects parent links, reported models, real tool/progress activity and pending
permissions for the Agent team panel. Desktop uses a zoomable tree with an inspector;
phones use bounded-indentation hierarchy cards and full-width details with shared selection.

See [PM-led tasks](pm-workflow.md) for interfaces, permissions, context behavior and
acceptance.

## Agents, profiles and roles

- **Provider:** an agent CLI Harnessboard knows how to drive. Today there are two,
  `claude-code` and `codex`. Each provider has one `AgentAdapter`.
- **Profile:** a named way to run a provider, set in the user config. It holds a command,
  a model, and optionally a default reasoning effort and a context window. `claude` always exists. Adding a second profile
  (for example the same CLI with another model) needs no code.
- **Role:** what a session is asked to do: `pm` coordinates the task and talks to the user,
  and `worker` does what the PM dispatched. Sessions of tasks from older versions may carry
  retired roles, such as the PM's `secretary`.
- **Security:** one agent for the whole harness, outside every task. It decides the
  permission requests the fixed rules leave open (`core/src/security.ts`, see
  [Security](security.md)). The requests themselves wait in `core/src/permission-desk.ts`,
  which applies the fixed rules and passes on what is left to Security, then to the user.
- **Admin:** a second global agent for upkeep: price tables, branch names, integration
  commit drafts and the user's questions (`core/src/admin.ts`, see
  [configuration](configuration.md#config-files-agents-and-permissions)). Its jobs run one at a
  time in one conversation that is compacted after each job. Both global agents run through
  `Harness.runGlobalAgent` in read-only sessions whose only tools are their own.

## Adding an agent CLI

1. Add the provider id to `AGENT_PROVIDERS` in `shared/src/agents.ts`.
2. Implement `AgentAdapter` (`core/src/agent.ts`) in a new file, and register it in
   `core/src/providers.ts`. List the CLI's login and settings in `configPaths`, so the
   Docker sandbox can mount them.
3. Parse the CLI's output into `AgentEvent`s. The harness depends on these:
   - `init` with the CLI's session id
   - `context`: tokens currently in the context window, after each model call
   - `result`: the final reply, whether it is an error, and the context window if the CLI
     reports one
   - `quota`, if the CLI reports usage limits
4. Declare `capabilities` honestly. The runner adapts to them:

   | Capability          | `true` / `harness`                                                                             | `false` / `agent`                                                                                            |
   | ------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
   | `midTurnInput`      | Prompt and wrap-up request are written to stdin during the turn                                | Prompt goes in the arguments, or on stdin with `encodePrompt`; the wrap-up is sent by resuming the session   |
   | `sessionIds`        | The harness picks the id and passes it                                                         | The id comes from `init` and is stored as `agent_session_id`; resume and `hb open` use it                    |
   | `permissionPrompts` | A tool outside the rules emits `permission_request`; the CLI waits for `encodePermissionReply` | Such tools are refused; the user widens the rules with `hb tools` and runs the task again                    |
   | `effort`            | The adapter passes `SessionSpec.effort` to the CLI; models list their `efforts`                | `SessionSpec.effort` is ignored, and `Harness.models` drops every model's `efforts`, so no effort is offered |

   **Reasoning effort:** `SessionSpec.effort` is a level id from the model's `efforts`
   (`ModelInfo.efforts`, parsed from the CLI's model catalog), or `null` to leave it to the
   CLI: the effort set for the PM or the worker, else the profile's `effort`, else `null`.
   Each adapter passes it this way:

   | Adapter       | `effort` | How it is passed                                                                            |
   | ------------- | -------- | ------------------------------------------------------------------------------------------- |
   | `claude-code` | `true`   | `--effort <level>` on every run, new or resumed                                             |
   | `codex`       | `true`   | `effort` on `turn/start`; `thread/start` and `thread/resume` have no such field             |
   | Docker        | inner    | `DockerSandbox` reports and forwards the inner adapter's capability and arguments unchanged |

5. Map `SessionSpec.access: 'readOnly'` to the CLI's most restrictive mode. Read-only
   workers rely on it.
6. Add tests that drive a scripted fake CLI (see `core/test/fixtures/fake-claude.mjs`,
   `PromptArgAdapter` in `core/test/helpers.ts`, which already acts like a prompt-as-argument
   CLI).

## The Codex adapter

`core/src/codex.ts` drives `codex app-server --listen stdio://`, checked against CLI 0.162.0:

- Capabilities: `midTurnInput: false`, `sessionIds: 'agent'`, `permissionPrompts: true`,
  `effort: true` (sent as `turn/start.effort`, so a resumed thread gets the current level).
- The optional `createConnection(spec, write)` adapter hook creates a process-scoped RPC
  handshake and parser. It keeps stdin open for requests and replies; adapters without
  the hook retain their existing transport, including Claude's stream-json interface.
  Docker forwards the hook to its inner adapter. There is no global RPC/session state.
- Initialize, acknowledge initialization, start/resume a thread, then start a turn. Both
  thread and turn calls override the working directory, model and permission policy, so
  resuming an old exec thread does not preserve its `never` approval policy. Turn completion
  closes stdin and the server exits. Stopping a task kills its process tree as before.
- Editing uses `workspace-write` with `on-request` approvals routed to `user`, which is
  Harnessboard. Shell, file-change, extra-permission and confirmation-only MCP requests
  become existing permission events. Replies preserve the original RPC id and grant only
  the current request (extra permission profiles are scoped to the current turn).
- The git preset can approve a plain `git add`/`git commit` sandbox escalation, including
  a shell-wrapped command, so commits land in the managed task branch. Compound shell
  syntax cannot match a prefix allowance. Broad grants and MCP confirmations require a
  manual answer. Unsupported interactive forms are declined rather than left waiting.
- Read-only sessions use `read-only`/`never` and refuse incoming approval requests. No
  session runs without the sandbox. Unknown RPC requests receive an error response.
- The final completed agent message is the result. Token-usage notifications provide
  cumulative usage and the model window, but not a reliable current context size; no
  `context` events are emitted. Failed turns and startup RPC errors produce error outcomes;
  usage-limit failures become 429 for the quota retry flow.
- Successful turns at the configured context warning request `thread/compact/start` on the
  same loaded thread when current-context telemetry is available.
  Its acknowledgement is not completion: the connection waits for the compaction item and
  completed turn, preserves the original reply and keeps the thread ID for the next stage.
- Legacy exec parsing remains for stored-output fixtures. App-server transport and
  approvals are tested with a protocol fixture and real Git worktrees; a live model turn
  still needs an acceptance run against the user's installed CLI.

## The Docker sandbox

A profile with `sandbox: 'docker'` and a `sandboxImage` gets its adapter wrapped in
`DockerSandbox` (`core/src/sandbox.ts`) by `createAdapter`. The wrapper is itself an
`AgentAdapter`: its `command` is `docker`, and its `buildArgs` is `docker run --rm -i`, the
mounts, the image, then the inner adapter's command and arguments. Parsing, stdin
encoding, capabilities, model lists and quota readings are the inner adapter's, so the
runner and the workflow do not know a session is sandboxed.

- **Mounts** are bind mounts at the same path as on the host, so every path in the CLI's
  arguments still works: the session's `cwd` (read-write), the git common directory when it lies outside `cwd`, as a
  worktree's does (`git rev-parse --git-common-dir`; read-only for `readOnly` sessions),
  the existing paths from the inner adapter's `configPaths(access)`, and `readableDirs`
  (read-only). Missing config paths are skipped, because docker would create them as
  root-owned folders.
- **User:** `--user <uid>:<gid>` and `HOME` from the host, so the mounted login works and
  files stay the user's. `HOME` is an empty tmpfs owned by that uid
  (`--tmpfs <home>:uid=…,gid=…,mode=0700,exec`), so tools can write caches such as `~/.npm`;
  the config mounts land inside it, and it is gone with the container. Without it docker
  would create the home path, absent from most images, as root. It is left out when a bind
  mount already covers the home (a task folder that is the home itself). `~/.gitconfig` is not mounted; the `user.name` and `user.email`
  that `git config --get` returns in `cwd` on the host go in as `GIT_AUTHOR_*` and
  `GIT_COMMITTER_*`, so commits in the container carry the user's identity. `--init` forwards the stop signal the runner sends to the docker
  client (which proxies it) on to the agent. `--security-opt label=disable` makes the
  mounts usable on SELinux hosts without relabelling them.
- **Refusal:** `ensureReady()` (an optional adapter method) runs before a task's or chat's
  session is recorded. The sandbox rejects on Windows and when `docker version` can not
  reach a daemon, so the task fails with that reason and the agent never starts outside the
  container. `hb open` checks the same before it opens the session with `docker run -it`.
- `versionArgs` run the CLI's version command inside the image, so `hb agents` reports an
  image without the CLI.
- **Not covered:** other environment variables (API keys, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`)
  are not passed in; the network is not restricted; the git directory
  holds every branch; the rest of the user's git config (signing, hooks) stays outside.
- Tests: `core/test/sandbox.test.ts` checks the exact command line and the refusal with an
  empty PATH, and runs containers when a docker daemon answers on Linux: a few on
  `alpine:3`, and one on an image it builds with git to check that a worktree commits with
  an identity set only in the host's global config, and that a uid whose home the image lacks can create `~/.npm` there.
  `core/test/harness-sandbox.test.ts` checks that a task fails without docker.

## Workspaces

A task's `workspace` says where its agents work. It is chosen when the task is created
(`CreateTaskInput.workspace`, `hb add --on-base`, the New task dialog) and never changes.

- **`worktree` (default):** the first start adds a worktree under the data directory, on a
  new branch from `baseRef`. The diff and commits are measured from `baseRef`. The branch is
  merged after review (`hb merge`), or left for the user with Mark done.
- **`base`:** `worktreePath` is set to the repository folder, `branch` stays null, and its
  commits land on `baseRef`, which must be checked out there. Everything that runs in
  `worktreePath` (sessions, the verify command) needs no special case. Delete, merge
  and `hb open` do: they check `workspace` first, because that path is not theirs to remove.
- **One `base` task per folder:** a `base` task holds its folder while it is in one of
  `HOLDS_FOLDER` (`core/src/harness.ts`), review included, and while its session is still
  winding up. Queueing or chatting with another `base` task there, or merging into that
  branch, is refused while it does.
- **History of a `base` task:** with no branch of its own, its work is the stretches between
  the commit at the start of a session and the one at its end (`startCommit`, `endCommit`,
  `priorSpans`). Commits made by others while it let go of the folder fall between stretches
  and are left out of its diff, commits and review requests.

## Data and state

- **Where data lives:** everything durable is in the SQLite store. Tasks and sessions are
  tables. Everything else is in the `events` table: the agent's output, notices, handoff
  notes, the PM's decisions, worker snapshots and permission requests. When a task is done,
  its live readings (`usage_update`, `context`) are deleted; its usage totals and transcript
  stay. SQLite reuses the freed space, so the file does not shrink by itself.
- **In-memory state:** `Harness` keeps only the running sessions, the latest quota per
  provider, and each running task's current phase. After a restart, the quota is restored
  from events, and tasks that were running are queued again.
- **Schema changes:** migrations live in `core/src/store.ts`. Never edit a shipped entry.
  Add a new one, plus a test that upgrades a database in the previous format.

## Plans

- [Phone access](plans/phone-access.md): using the board from a phone over Tailscale, with
  device pairing and a passkey. M0 spike done, M1 not started.

Writing workers must pass a local Git handoff check (`core/src/commit-check.ts`): a clean
worktree and single-line English commits in the `<type>: <description>` convention.
