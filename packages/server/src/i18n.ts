// SPDX-License-Identifier: Apache-2.0
import { ENV_PREFIX } from '@harnessboard/shared';

const en = {
  serverStarted: 'Harnessboard {version} is running at {url} (Ctrl+C to stop)',
  serverUnavailable: 'No Harnessboard server at {url}. Start one with `hb serve`.',
  taskCreated: 'Created task {id} ({status}).',
  noTasks: 'No tasks yet. Add one with `hb add "<prompt>"`.',
  taskNotFound: 'Task {id} not found.',
  taskStatus: 'Task {id} is now {status}.',
  stopRequested: 'Stop requested for task {id}.',
  taskDeleted: 'Deleted task {id}.',
  noTools: 'No allowed tools; the agent asks before every command.',
  noCommits: 'Task {id} has no commits yet.',
  noPermissionRequest: 'Task {id} is not waiting for permission.',
  severalPermissionRequests:
    'Task {id} waits on several requests; choose one with --request (see hb show {id}).',
  permissionWaiting: 'waiting for permission: {tool} {summary} (request {request})',
  taskDeletedBranch:
    'Deleted task {id}. Its branch {branch} is kept; remove it with git branch -D {branch}.',
  openWhileRunning: 'Task {id} is running; stop it before opening its session.',
  noSession: 'Task {id} has not started a session yet.',
  openBaseTask:
    'Task {id} works directly on {base} in the repository folder, which hb open cannot reserve ' +
    'for it. Use hb chat {id} instead.',
  onBase: 'works directly on {base} in the repository folder (no worktree or branch)',
  opening: 'Opening session {session} in {dir}',
  emptyDiff: 'No changes yet.',
  untracked: 'Untracked files:',
  contextLine: 'context {pct}% of {window} (compact {compact}%, soft {soft}%, hard {hard}%)',
  usageTokens:
    'usage: {total} tokens (in {input}, out {output}, cache read {cacheRead}, cache write {cacheWrite})',
  usageCost: '~{cost} at API prices (Codex: standard short-context rates)',
  usageTime: 'agent {agent}, elapsed {elapsed}, runs: {runs}',
  usageNone: 'usage: not recorded',
  workLine: 'work {id} {status}: expected {expected}, ran {actual} — {goal}',
  workNone: 'none',
  agentFound: 'Agent {id}: {command} {version}',
  agentMissing:
    'Warning: agent {id} cannot run {command} ({error}). Its tasks will fail until it works; fix agents.{id}.command in {file} (or HARNESSBOARD_CLAUDE_PATH for claude).',
  unknownAgent: 'Agent profile "{agent}" is not in your config.',
  agentDetected:
    'Found {command} {version} with no profile. Add it with `hb agents --add {provider}`.',
  agentNotDetected: 'No {provider} CLI ({command}) found on PATH.',
  agentAdded: 'Added agent profile {id} ({provider}, {command}) to {file}.',
  defaultModel: '(default)',
  defaultEffort: '(default effort)',
  effortList: 'efforts: {efforts}',
  effortDefault: '(default {effort})',
  noModelList: 'The CLI of {id} does not list its models; pass any model id it accepts.',
  moreModel: '[more]',
  criteriaNext:
    'Reply with `hb feedback {id} "..."`, or start with `hb approve {id}` (`--criteria "..."` to approve your own).',
  noCriteria: 'Task {id} has no acceptance criteria.',
  specRevisionRequested:
    'Task {id} is {status}; its PM will propose a revised spec for you to approve (see `hb plan {id}`).',
  noLegacyTasks: 'There are no tasks from the retired kanban or Loop workflows.',
  legacyNext:
    'These tasks no longer run. Delete them with `hb legacy --delete`; the database is backed up first.',
  legacyDeleted: 'Deleted {count} old tasks. The database before the deletion is in {backup}.',
  chatEnded: '(the reply ended: {reason})',
  merged: 'Task {id} merged into {base} ({commit}); its worktree and branch were removed.',
  mergeConflicts:
    'Task {id} conflicts with {base}. Its agent is resolving these files; review and merge again afterwards:',
  criteriaHeading: 'acceptance criteria:',
};

type Messages = typeof en;

const zhTW: Messages = {
  serverStarted: 'Harnessboard {version} 已啟動：{url}（按 Ctrl+C 停止）',
  serverUnavailable: '{url} 沒有正在執行的 Harnessboard。請先執行 `hb serve`。',
  taskCreated: '已建立任務 {id}（{status}）。',
  noTasks: '還沒有任務。用 `hb add "<提示>"` 新增。',
  taskNotFound: '找不到任務 {id}。',
  taskStatus: '任務 {id} 目前狀態：{status}。',
  stopRequested: '已要求停止任務 {id}。',
  taskDeleted: '已刪除任務 {id}。',
  noTools: '沒有允許的工具；agent 每個指令都會先問你。',
  noCommits: '任務 {id} 還沒有任何 commit。',
  noPermissionRequest: '任務 {id} 沒有在等你允許。',
  severalPermissionRequests: '任務 {id} 有好幾個請求在等，請用 --request 指定（見 hb show {id}）。',
  permissionWaiting: '等你允許：{tool} {summary}（請求 {request}）',
  taskDeletedBranch:
    '已刪除任務 {id}。分支 {branch} 仍保留，不需要的話可以用 git branch -D {branch} 刪除。',
  openWhileRunning: '任務 {id} 正在執行，請先停止再開啟它的 session。',
  noSession: '任務 {id} 還沒有開始任何 session。',
  openBaseTask:
    '任務 {id} 直接在儲存庫資料夾的 {base} 上工作，hb open 無法替它保留這個資料夾。請改用 hb chat {id}。',
  onBase: '直接在 repository 資料夾的 {base} 上工作（沒有 worktree 或分支）',
  opening: '在 {dir} 開啟 session {session}',
  emptyDiff: '目前沒有變更。',
  untracked: '未追蹤的檔案：',
  contextLine: '上下文 {pct}%／{window}（壓縮 {compact}%，收尾 {soft}%，強制 {hard}%）',
  usageTokens:
    '用量：{total} tokens（輸入 {input}、輸出 {output}、快取讀 {cacheRead}、快取寫 {cacheWrite}）',
  usageCost: '約 {cost}（API 價格估算；Codex 採標準短上下文單價）',
  usageTime: 'agent {agent}，總歷時 {elapsed}，執行 {runs} 次',
  usageNone: '用量：未記錄',
  workLine: '工作 {id} {status}：預估 {expected}，實際執行 {actual} — {goal}',
  workNone: '無',
  agentFound: 'Agent {id}：{command} {version}',
  agentMissing:
    '警告：agent {id} 無法執行 {command}（{error}）。修好之前它的任務都會失敗；請修改 {file} 裡的 agents.{id}.command（claude 也可以設定 HARNESSBOARD_CLAUDE_PATH）。',
  unknownAgent: '設定檔裡沒有名為「{agent}」的 agent。',
  agentDetected:
    '找到 {command} {version}，但還沒有 profile。用 `hb agents --add {provider}` 加入。',
  agentNotDetected: 'PATH 上找不到 {provider} 的 CLI（{command}）。',
  agentAdded: '已將 agent profile {id}（{provider}，{command}）加入 {file}。',
  defaultModel: '（預設）',
  defaultEffort: '（預設推理深度）',
  effortList: '推理深度：{efforts}',
  effortDefault: '（預設 {effort}）',
  noModelList: '{id} 的 CLI 沒有提供模型清單；可以直接指定它接受的任何模型 ID。',
  moreModel: '［更多］',
  criteriaNext:
    '用 `hb feedback {id} "..."` 回覆意見，或用 `hb approve {id}` 確認開工（加 `--criteria "..."` 改用你自己寫的標準）。',
  noCriteria: '任務 {id} 沒有驗收標準。',
  specRevisionRequested:
    '任務 {id} 現在是 {status}；它的 PM 會提出修改後的規格，等你確認（用 `hb plan {id}` 查看）。',
  noLegacyTasks: '沒有舊版看板或 Loop 流程的任務。',
  legacyNext: '這些任務已經不會再執行。用 `hb legacy --delete` 刪除；刪除前會先備份資料庫。',
  legacyDeleted: '已刪除 {count} 個舊任務。刪除前的資料庫備份在 {backup}。',
  chatEnded: '（回覆中斷：{reason}）',
  merged: '任務 {id} 已合併到 {base}（{commit}），它的 worktree 和分支已移除。',
  mergeConflicts: '任務 {id} 和 {base} 有衝突。agent 正在解決以下檔案，完成並審核後再合併一次：',
  criteriaHeading: '驗收標準：',
};

function detectLocale(env: NodeJS.ProcessEnv): Messages {
  const lang = env[`${ENV_PREFIX}LANG`] ?? env.LC_ALL ?? env.LC_MESSAGES ?? env.LANG ?? '';
  return /^zh[-_](TW|Hant|HK)/i.test(lang) ? zhTW : en;
}

const messages = detectLocale(process.env);

/** Localised message; `{name}` placeholders are replaced from `vars`. */
export function t(key: keyof Messages, vars: Record<string, string | number> = {}): string {
  return messages[key].replace(/\{(\w+)\}/g, (_, name: string) =>
    String(vars[name] ?? `{${name}}`),
  );
}
