// SPDX-License-Identifier: Apache-2.0
// Synthetic stream-json lines shaped like real Claude Code output (docs/stream-json-notes.md).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentAdapter, AgentCapabilities, SessionSpec } from '../src/agent.js';
import { COMMIT_RULE } from '../src/commit-check.js';
import { ClaudeCodeAdapter } from '../src/claude-code.js';

export const FAKE_CLAUDE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));

/** Minimal ready assignment used by lifecycle fixtures; no live model planning is mocked. */
export const DISPATCH_PLAN = {
  benefit: 'One bounded implementation or independent verification assignment',
  contextCost: 'Only the greeting fixture and its acceptance criteria are needed',
  reuse: 'No existing conversation owns this fixture assignment',
  dependencies: [] as string[],
};

export const init = (sessionId = 'sess') => ({
  type: 'system',
  subtype: 'init',
  session_id: sessionId,
  model: 'test-model',
});

export const assistantText = (text: string, contextTokens: number) => ({
  type: 'assistant',
  parent_tool_use_id: null,
  message: {
    content: [{ type: 'text', text }],
    usage: {
      input_tokens: 2,
      cache_read_input_tokens: contextTokens - 2,
      cache_creation_input_tokens: 0,
    },
  },
});

export const rateLimit = (status: string, fiveHour: number, resetsAtSec: number) => ({
  type: 'rate_limit_event',
  rate_limit_info: {
    status,
    resetsAt: resetsAtSec,
    unifiedWindows: { five_hour: { utilization: fiveHour, resetsAt: resetsAtSec } },
  },
});

export const result = (text: string, contextWindow = 100_000) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: text,
  api_error_status: null,
  modelUsage: { 'test-model': { contextWindow } },
});

/** A result reporting the conversation's totals so far, as Claude Code does. */
export const usageResult = (text: string, input: number, output: number, costUsd: number) => ({
  ...result(text),
  total_cost_usd: costUsd,
  modelUsage: {
    'test-model': {
      inputTokens: input,
      outputTokens: output,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      costUSD: costUsd,
      contextWindow: 100_000,
    },
  },
});

export const errorResult = (status: number) => ({
  type: 'result',
  subtype: 'error_during_execution',
  is_error: true,
  result: 'usage limit reached',
  api_error_status: status,
  modelUsage: {},
});

export const compactBoundary = (preTokens: number, postTokens: number) => ({
  type: 'system',
  subtype: 'compact_boundary',
  compact_metadata: { trigger: 'manual', pre_tokens: preTokens, post_tokens: postTokens },
});

export const hang = { __hang: true };

export const exitWith = (code: number, stderr?: string) => ({ __exit: code, __stderr: stderr });

export const writeFile = (filePath: string, content: string) => ({
  __write: { path: filePath, content },
});

/** Commits every change in the fake CLI's working directory. */
export const commitAll = (message: string) => ({ __commit: message });

/** A `feature_list.json` write with one entry per `passes` flag, ids F1, F2, ... */
export const featureList = (...passes: boolean[]) =>
  writeFile(
    'feature_list.json',
    JSON.stringify({
      features: passes.map((p, i) => ({
        id: `F${i + 1}`,
        description: `feature ${i + 1}`,
        passes: p,
      })),
    }),
  );

/** What the harness adds to every workflow prompt while the task has no notes yet. */
export const ASK_FOR_NOTES =
  '\n\n' +
  COMMIT_RULE +
  '\n\nEnd your reply with a `## Notes` section for the roles after you: what you did,\n' +
  'the decisions you made and why, what you are unsure of, and what the next role should check.';

export function tempDir(prefix: string): string {
  return mkdtempSync(path.join(realpathSync.native(tmpdir()), `hb-${prefix}-`));
}

/** A git repository with one commit on `main`. */
export function makeRepo(): string {
  const repo = tempDir('repo');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  // Windows runners default to autocrlf=true, which would turn the files' \n into \r\n.
  git('config', 'core.autocrlf', 'false');
  writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  return repo;
}

/**
 * A Claude Code `can_use_tool` request for a shell command. The fake CLI waits for the
 * harness's answer before emitting the next line.
 */
export function askBash(requestId: string, command: string, ruleContent: string) {
  return {
    type: 'control_request',
    request_id: requestId,
    request: {
      subtype: 'can_use_tool',
      tool_name: 'Bash',
      input: { command },
      permission_suggestions: [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash', ruleContent }],
          behavior: 'allow',
          destination: 'localSettings',
        },
      ],
      tool_use_id: `toolu_${requestId}`,
    },
  };
}

/** Writes a fake-claude scenario (one entry of turns per session run) and returns its path. */
export function writeScenario(dir: string, sessions: unknown[][][]): string {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'scenario.json');
  writeFileSync(file, JSON.stringify({ sessions: sessions.map((turns) => ({ turns })) }));
  return file;
}

/**
 * Stands in for CLIs like `codex exec`: the prompt is an argument, stdin is
 * not read, and the CLI picks the session id. Output is parsed as Claude stream-json.
 */
export class PromptArgAdapter implements AgentAdapter {
  readonly provider = 'claude-code';
  readonly versionArgs = ['--version'];
  readonly capabilities: AgentCapabilities = {
    midTurnInput: false,
    sessionIds: 'agent',
    permissionPrompts: false,
    effort: false,
  };
  private readonly parser = new ClaudeCodeAdapter(FAKE_CLAUDE);

  constructor(readonly command: string) {}

  buildArgs(spec: SessionSpec): string[] {
    const resume = spec.resume && spec.sessionId ? ['--resume', spec.sessionId] : [];
    return [...resume, '--prompt', spec.prompt];
  }

  encodeMessage(): string {
    throw new Error('this CLI takes no stdin input');
  }

  encodePermissionReply(): string {
    throw new Error('this CLI cannot ask for permission');
  }

  parseLine(line: string) {
    return this.parser.parseLine(line);
  }

  interactiveResumeArgs(id: string): string[] {
    return ['--resume', id];
  }
}

/** A call of the PM's managed tool `name`; `dispatch` gets a ready plan and a shared workspace. */
export const pmTool = (name: string, args: Record<string, unknown> = {}) => ({
  __pm: {
    name,
    arguments: name === 'dispatch' ? { plan: DISPATCH_PLAN, workspace: 'shared', ...args } : args,
  },
});

/** The PM sends one editing worker to implement the greeting, then waits for it. */
export const pmDispatchAndWait = () => [
  pmTool('dispatch', {
    agentId: 'claude',
    goal: 'Implement greeting',
    acceptance: 'Greeting works',
    scope: 'greeting.txt',
    access: 'edit',
  }),
  pmTool('wait'),
];

/** The PM accepts the delivered work at the current HEAD, which moves the task to review. */
export const pmAccept = () =>
  pmTool('accept', {
    head: '$head',
    architecture: 'Inspected the committed diff and surrounding code.',
    functionality: 'Greeting matches the approved criterion.',
    verification: 'Inspected worker test evidence.',
    summary: 'Greeting complete.',
  });

/** One session of one turn: `init`, the given lines, then a successful result. */
export const oneTurn = (sessionId: string, ...lines: unknown[]): unknown[][] => [
  [init(sessionId), ...lines, assistantText('Step complete', 100), result('Step complete')],
];

/** The secretary passes a worker's delivery on to the PM. */
export const secretaryEscalation = () =>
  oneTurn('secretary-thread', pmTool('escalate_pm', { message: 'Worker needs direct PM review.' }));

/**
 * The sessions that take an approved task to review: the PM dispatches a worker, the worker
 * runs `workerLines` (its own `init` first), the secretary escalates its delivery and the PM
 * accepts. `workerLines` must leave the worktree clean.
 */
export const toReview = (...workerLines: unknown[]): unknown[][][] => [
  oneTurn('pm-thread', ...pmDispatchAndWait()),
  [workerLines],
  secretaryEscalation(),
  oneTurn('pm-thread', pmAccept()),
];

/** Creates a draft the PM has not planned yet, as the board does before "Plan the spec". */
export async function createDraft(
  harness: import('../src/harness.js').Harness,
  input: import('@harnessboard/shared').CreateTaskInput,
): Promise<import('@harnessboard/shared').Task> {
  const factory = harness as unknown as {
    createDraft(
      input: import('@harnessboard/shared').CreateTaskInput,
    ): Promise<import('@harnessboard/shared').Task>;
  };
  return factory.createDraft(input);
}

/** The PM's spec turn: it proposes acceptance criteria and waits for the user to approve them. */
export const pmSpec = (...before: unknown[]) =>
  oneTurn(
    'pm-thread',
    ...before,
    pmTool('propose_spec', { criteria: '- prints hi', message: 'Build the greeting.' }),
  );

/**
 * Creates a task whose acceptance criteria are already approved, as if the user had agreed
 * them with the PM, so the next session is the PM's first working turn. With `queue` the
 * task is queued and the scheduler ticked; otherwise it is left stopped.
 */
export async function createApprovedTask(
  harness: import('../src/harness.js').Harness,
  input: import('@harnessboard/shared').CreateTaskInput & { queue?: boolean },
): Promise<import('@harnessboard/shared').Task> {
  const task = await createDraft(harness, input);
  const criteria = input.acceptance ?? '- the greeting works';
  harness.store.appendEvent(task.id, null, 'criteria_approved', { criteria });
  harness.store.appendEvent(task.id, null, 'pm_answered', { approved: criteria });
  harness.store.updateTask(task.id, { acceptance: criteria, confirmPlan: false });
  if (!input.queue) return harness.store.updateTask(task.id, { status: 'stopped' });
  const queued = harness.store.updateTask(task.id, { status: 'queued' });
  harness.tick();
  return queued;
}
