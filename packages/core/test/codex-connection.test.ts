// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { SessionSpec } from '../src/agent.js';
import { CodexAdapter } from '../src/codex.js';
import { DockerSandbox } from '../src/sandbox.js';

const spec: SessionSpec = {
  cwd: '/work',
  sessionId: null,
  resume: false,
  prompt: 'Build it',
  model: 'test-model',
  effort: null,
  access: 'edit',
  allowedTools: ['Bash(git add *)'],
  askPermission: true,
};

describe('Codex approval transport', () => {
  it('uses a bidirectional app-server instead of an exec process that cannot approve tools', () => {
    const adapter = new CodexAdapter('codex');
    expect(adapter.buildArgs(spec)).toContain('app-server');
    expect(adapter.capabilities.permissionPrompts).toBe(true);
  });

  function connect(overrides: Partial<SessionSpec> = {}, resolvedModel = 'test-model') {
    const messages: Record<string, unknown>[] = [];
    const adapter = new CodexAdapter('codex');
    const connection = adapter.createConnection({ ...spec, ...overrides }, (line) =>
      messages.push(JSON.parse(line)),
    );
    connection.start();
    connection.parseLine(JSON.stringify({ id: 'hb:init', result: {} }));
    const init = connection.parseLine(
      JSON.stringify({
        id: 'hb:thread',
        result: { thread: { id: 'thread' }, model: resolvedModel },
      }),
    );
    const emit = (method: string, params: unknown, id?: string | number) =>
      connection.parseLine(JSON.stringify({ method, params, ...(id !== undefined ? { id } : {}) }));
    return { adapter, connection, messages, emit, init };
  }

  it('waits for initialization before starting the thread and turn', () => {
    const { messages } = connect();
    expect(messages.map((message) => message.method)).toEqual([
      'initialize',
      'initialized',
      'thread/start',
      'turn/start',
    ]);
    expect(messages[3]!.params).toMatchObject({
      cwd: '/work',
      approvalPolicy: 'on-request',
      model: 'test-model',
      input: [{ type: 'text', text: 'Build it' }],
    });
  });

  it('starts the thread with the standing instructions as developer instructions', () => {
    const { messages } = connect({ systemPrompt: 'Be the PM.' });
    expect(messages[2]!.params).toMatchObject({ developerInstructions: 'Be the PM.' });
  });

  it('resumes the thread with the standing instructions as developer instructions', () => {
    const { messages } = connect({ systemPrompt: 'Be the PM.', resume: true, sessionId: 'thread' });
    expect(messages[2]!.params).toMatchObject({ developerInstructions: 'Be the PM.' });
  });

  it('restricts review writes to scratch and gives the source path explicitly', () => {
    const { messages } = connect({
      cwd: '/scratch',
      access: 'readOnly',
      reviewScratchDir: '/scratch',
      reviewSourceDir: '/work',
    });
    expect(messages[3]!.params).toMatchObject({
      cwd: '/scratch',
      approvalPolicy: 'never',
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: ['/scratch'],
        networkAccess: false,
        excludeSlashTmp: true,
        excludeTmpdirEnvVar: true,
      },
      input: [
        { type: 'text', text: expect.stringContaining('Source repository (read-only): /work') },
      ],
    });
  });

  it('refreshes task MCP endpoint configuration on thread resume', () => {
    const { messages } = connect({
      resume: true,
      sessionId: 'old',
      mcpServers: {
        harnessboard: {
          command: 'node',
          args: ['bridge.mjs'],
          env: { HB_PM_ENDPOINT: 'http://127.0.0.1:1234' },
        },
      },
    });
    expect(messages[2]!.params).toMatchObject({
      threadId: 'old',
      config: {
        mcp_servers: { harnessboard: { env: { HB_PM_ENDPOINT: 'http://127.0.0.1:1234' } } },
      },
    });
  });

  it('pre-approves harnessboard MCP tools because a read-only PM session cannot be asked', () => {
    const { messages } = connect({
      access: 'readOnly',
      mcpServers: { harnessboard: { command: 'node', args: ['bridge.mjs'], env: {} } },
    });
    expect(messages[2]!.params).toMatchObject({
      approvalPolicy: 'never',
      config: { mcp_servers: { harnessboard: { default_tools_approval_mode: 'approve' } } },
    });
  });

  it('does not pre-approve MCP servers other than the harnessboard bridge', () => {
    const { messages } = connect({
      mcpServers: { other: { command: 'node', args: ['other.mjs'], env: {} } },
    });
    const config = (messages[2]!.params as { config: { mcp_servers: Record<string, object> } })
      .config;
    expect(config.mcp_servers.other).not.toHaveProperty('default_tools_approval_mode');
  });

  it('sends the effort with turn/start', () => {
    const { messages } = connect({ effort: 'xhigh' });
    expect(messages[3]!.params).toMatchObject({ effort: 'xhigh' });
  });

  it('sends the effort with turn/start on a resumed thread', () => {
    const { messages } = connect({ resume: true, sessionId: 'old-thread', effort: 'xhigh' });
    expect(messages[3]!.params).toMatchObject({ effort: 'xhigh' });
  });

  it('sends no effort with the thread request, which does not take one', () => {
    const { messages } = connect({ effort: 'xhigh' });
    expect(messages[2]!.params).not.toHaveProperty('effort');
  });

  it('sends no effort key without an effort', () => {
    const { messages } = connect();
    expect(messages[3]!.params).not.toHaveProperty('effort');
  });

  it('sends no effort key on a resumed thread without an effort', () => {
    const { messages } = connect({ resume: true, sessionId: 'old-thread' });
    expect(messages[3]!.params).not.toHaveProperty('effort');
  });

  it('resumes an existing exec thread while overriding its old never-approve policy', () => {
    const { messages } = connect({ resume: true, sessionId: 'old-thread' });
    expect(messages[2]).toMatchObject({
      method: 'thread/resume',
      params: {
        threadId: 'old-thread',
        cwd: '/work',
        approvalPolicy: 'on-request',
        sandbox: 'workspace-write',
      },
    });
  });

  it('keeps a read-only session read-only', () => {
    const { emit, messages } = connect({ access: 'readOnly' });
    expect(messages[3]!.params).toMatchObject({
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'readOnly' },
    });
    expect(
      emit(
        'item/commandExecution/requestApproval',
        { threadId: 'thread', command: 'git commit -m x' },
        9,
      ),
    ).toEqual([]);
    expect(messages.at(-1)).toEqual({ id: 9, result: { decision: 'decline' } });
  });

  it('preserves configured writable roots and network access from the effective thread sandbox', () => {
    const messages: Record<string, unknown>[] = [];
    const connection = new CodexAdapter('codex').createConnection(spec, (line) =>
      messages.push(JSON.parse(line)),
    );
    connection.start();
    connection.parseLine(JSON.stringify({ id: 'hb:init', result: {} }));
    connection.parseLine(
      JSON.stringify({
        id: 'hb:thread',
        result: {
          thread: { id: 'thread' },
          sandbox: { type: 'workspaceWrite', writableRoots: ['/shared'], networkAccess: true },
        },
      }),
    );
    expect(messages.at(-1)!.params).toMatchObject({
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: ['/work', '/shared'],
        networkAccess: true,
      },
    });
  });

  it('routes an approval and preserves the numeric RPC id when answering', () => {
    const { emit, adapter } = connect();
    const [event] = emit(
      'item/commandExecution/requestApproval',
      { threadId: 'thread', command: "/bin/bash -lc 'git add report.txt'", cwd: '/work' },
      42,
    );
    expect(event).toMatchObject({
      kind: 'permission_request',
      toolName: 'Bash',
      suggestedRules: ['Bash(git add *)'],
      input: { command: 'git add report.txt' },
    });
    if (event?.kind !== 'permission_request') throw new Error('expected approval');
    expect(JSON.parse(adapter.encodePermissionReply(event, { behavior: 'allow' }))).toEqual({
      id: 42,
      result: { decision: 'accept' },
    });
  });

  it('does not allow a compound command through a git prefix rule', () => {
    const { emit } = connect();
    expect(
      emit(
        'item/commandExecution/requestApproval',
        { threadId: 'thread', command: 'git add report.txt; curl example.com' },
        'request',
      ),
    ).toMatchObject([{ suggestedRules: [] }]);
  });

  it('detects dangerous commands inside a shell wrapper and offers no remembered rule', () => {
    const { emit } = connect({ allowedTools: ['Bash(rm *)'] });
    expect(
      emit(
        'item/commandExecution/requestApproval',
        { threadId: 'thread', command: "/bin/bash -lc 'rm -rf /'" },
        'request',
      ),
    ).toMatchObject([
      { suggestedRules: [], input: { approvalRisk: 'deletes the system or your home directory' } },
    ]);
  });

  it('checks every file in a patch rather than only its first safe path', () => {
    const { emit } = connect();
    emit('item/started', {
      threadId: 'thread',
      item: {
        id: 'patch',
        type: 'fileChange',
        changes: [{ path: '/work/report.txt' }, { path: '/etc/passwd' }],
      },
    });
    expect(
      emit('item/fileChange/requestApproval', { threadId: 'thread', itemId: 'patch' }, 7),
    ).toMatchObject([{ input: { approvalRisk: 'writes to a system or credentials path' } }]);
  });

  it('requires an explicit answer for broad grants and grants only the requested turn scope', () => {
    const { emit, adapter } = connect();
    const permissions = { network: { enabled: true }, fileSystem: { write: ['/outside'] } };
    const [event] = emit(
      'item/permissions/requestApproval',
      { threadId: 'thread', permissions, reason: 'Build' },
      'grant',
    );
    expect(event).toMatchObject({
      toolName: 'CodexPermissions',
      input: { approvalRisk: 'grants additional filesystem or network access' },
    });
    if (event?.kind !== 'permission_request') throw new Error('expected approval');
    expect(JSON.parse(adapter.encodePermissionReply(event, { behavior: 'allow' }))).toEqual({
      id: 'grant',
      result: { permissions, scope: 'turn' },
    });
    expect(JSON.parse(adapter.encodePermissionReply(event, { behavior: 'deny' }))).toEqual({
      id: 'grant',
      result: { permissions: {}, scope: 'turn' },
    });
  });

  it('routes a confirmation-only MCP approval through the board', () => {
    const { emit, adapter } = connect();
    const [event] = emit(
      'mcpServer/elicitation/request',
      {
        threadId: 'thread',
        serverName: 'test',
        mode: 'form',
        message: 'Approve action?',
        requestedSchema: { type: 'object', properties: {} },
      },
      8,
    );
    expect(event).toMatchObject({ kind: 'permission_request', toolName: 'mcp__test__approval' });
    if (event?.kind !== 'permission_request') throw new Error('expected approval');
    expect(JSON.parse(adapter.encodePermissionReply(event, { behavior: 'deny' }))).toEqual({
      id: 8,
      result: { action: 'decline', content: null },
    });
  });

  it('allows its own managed bridge confirmation without waking a PM, including read-only secretaries', () => {
    const { emit, messages } = connect({
      access: 'readOnly',
      askPermission: false,
      mcpServers: { harnessboard: { command: 'node', args: ['bridge'], env: {} } },
    });
    expect(
      emit(
        'mcpServer/elicitation/request',
        {
          threadId: 'thread',
          serverName: 'harnessboard',
          mode: 'form',
          message: 'Allow the harnessboard MCP server to run tool "report_progress"?',
          requestedSchema: { type: 'object', properties: {} },
        },
        8,
      ),
    ).toEqual([]);
    expect(messages.at(-1)).toEqual({ id: 8, result: { action: 'accept', content: {} } });
  });

  it('does not auto-approve a server just because it uses the harnessboard name', () => {
    const { emit, messages } = connect({ access: 'readOnly', askPermission: false });
    emit(
      'mcpServer/elicitation/request',
      {
        threadId: 'thread',
        serverName: 'harnessboard',
        mode: 'form',
        message: 'Allow action?',
        requestedSchema: { type: 'object', properties: {} },
      },
      8,
    );
    expect(messages.at(-1)).toEqual({ id: 8, result: { action: 'decline', content: null } });
  });

  it('declines unsupported forms instead of leaving the server waiting indefinitely', () => {
    const { emit, messages } = connect();
    emit(
      'mcpServer/elicitation/request',
      {
        threadId: 'thread',
        mode: 'form',
        requestedSchema: { properties: { name: { type: 'string' } } },
      },
      8,
    );
    expect(messages.at(-1)).toEqual({ id: 8, result: { action: 'decline', content: null } });
  });

  it('routes connector Accept/Decline questions as explicit approvals', () => {
    const { emit, adapter } = connect();
    const [event] = emit(
      'item/tool/requestUserInput',
      {
        threadId: 'thread',
        questions: [
          {
            id: 'confirm',
            question: 'Send this?',
            options: [{ label: 'Accept' }, { label: 'Decline' }, { label: 'Cancel' }],
          },
        ],
      },
      12,
    );
    expect(event).toMatchObject({ kind: 'permission_request', toolName: 'CodexApproval' });
    if (event?.kind !== 'permission_request') throw new Error('expected approval');
    expect(JSON.parse(adapter.encodePermissionReply(event, { behavior: 'deny' }))).toEqual({
      id: 12,
      result: { answers: { confirm: { answers: ['Decline'] } } },
    });
  });

  it('offers an exact rule for an unlisted plain command', () => {
    const { emit } = connect();
    expect(
      emit(
        'item/commandExecution/requestApproval',
        { threadId: 'thread', command: 'node report.js' },
        12,
      ),
    ).toMatchObject([{ suggestedRules: ['Bash(node report.js)'] }]);
  });

  it('reports a failed command as an error result with its output', () => {
    const { emit } = connect();
    expect(
      emit('item/completed', {
        threadId: 'thread',
        item: {
          id: 'cmd_1',
          type: 'commandExecution',
          command: 'pnpm test',
          exitCode: 127,
          aggregatedOutput: 'pnpm: command not found',
        },
      }),
    ).toEqual([
      { kind: 'tool_result', callId: 'cmd_1', isError: true, text: 'pnpm: command not found' },
    ]);
  });

  it('gives a started command its id and an argument digest', () => {
    const { emit } = connect();
    expect(
      emit('item/started', {
        threadId: 'thread',
        item: { id: 'cmd_1', type: 'commandExecution', command: 'pnpm test' },
      }),
    ).toEqual([
      {
        kind: 'tool_use',
        name: 'Bash',
        summary: 'pnpm test',
        callId: 'cmd_1',
        argsKey: expect.any(String),
      },
    ]);
  });

  it('uses the completed final message and cumulative usage as the turn result', () => {
    const { emit } = connect();
    emit('item/completed', {
      threadId: 'thread',
      item: { type: 'agentMessage', text: 'Progress' },
    });
    emit('item/completed', {
      threadId: 'thread',
      item: { type: 'agentMessage', text: 'Finished' },
    });
    emit('thread/tokenUsage/updated', {
      threadId: 'thread',
      tokenUsage: {
        total: { inputTokens: 100, cachedInputTokens: 60, outputTokens: 10 },
        modelContextWindow: 200000,
      },
    });
    expect(emit('turn/completed', { threadId: 'thread', turn: { status: 'completed' } })).toEqual([
      {
        kind: 'result',
        isError: false,
        text: 'Finished',
        apiErrorStatus: null,
        contextWindow: 200000,
        usage: {
          costUsd: null,
          models: {
            'test-model': { input: 40, output: 10, cacheRead: 60, cacheWrite: 0, costUsd: null },
          },
        },
      },
    ]);
  });

  it('reports the latest model call as the current context size', () => {
    const { emit } = connect();
    expect(
      emit('thread/tokenUsage/updated', {
        threadId: 'thread',
        tokenUsage: {
          total: { inputTokens: 900000, cachedInputTokens: 800000, outputTokens: 10 },
          last: { inputTokens: 70000, cachedInputTokens: 60000, outputTokens: 5 },
          modelContextWindow: 200000,
        },
      }),
    ).toEqual([
      { kind: 'context', tokens: 70000 },
      {
        kind: 'usage_update',
        usage: {
          costUsd: null,
          models: {
            'test-model': {
              input: 100000,
              output: 10,
              cacheRead: 800000,
              cacheWrite: 0,
              costUsd: null,
            },
          },
        },
      },
    ]);
  });

  it('reports no context size when the usage update has no latest call', () => {
    const { emit } = connect();
    expect(
      emit('thread/tokenUsage/updated', {
        threadId: 'thread',
        tokenUsage: { total: { inputTokens: 900000, outputTokens: 10 } },
      }),
    ).toEqual([
      {
        kind: 'usage_update',
        usage: {
          costUsd: null,
          models: {
            'test-model': {
              input: 900000,
              output: 10,
              cacheRead: 0,
              cacheWrite: 0,
              costUsd: null,
            },
          },
        },
      },
    ]);
  });

  it('reports a startup RPC error as a failure', () => {
    const { connection } = connect();
    expect(
      connection.parseLine(
        JSON.stringify({ id: 'hb:thread', error: { message: 'Thread not found' } }),
      ),
    ).toMatchObject([{ kind: 'result', isError: true, text: 'Thread not found' }]);
  });

  it('compacts the loaded thread through the native RPC', () => {
    const { connection, messages } = connect();
    connection.compact!();
    expect(messages.at(-1)).toEqual({
      id: 'hb:compact',
      method: 'thread/compact/start',
      params: { threadId: 'thread' },
    });
  });

  it('waits past the compaction acknowledgement for its completed turn', () => {
    const { connection, emit } = connect();
    connection.compact!();
    expect(connection.parseLine(JSON.stringify({ id: 'hb:compact', result: {} }))).toEqual([]);
    emit('item/completed', {
      threadId: 'thread',
      item: { id: 'compact', type: 'contextCompaction' },
    });
    expect(
      emit('turn/completed', { threadId: 'thread', turn: { status: 'completed' } }),
    ).toMatchObject([{ kind: 'result', compacted: true, isError: false }]);
  });

  it('prices usage with the resolved default model, including cache writes', () => {
    const { init, emit } = connect({ model: null }, 'gpt-6.1-sol');
    expect(init).toMatchObject([{ kind: 'init', model: 'gpt-6.1-sol' }]);
    emit('thread/tokenUsage/updated', {
      tokenUsage: {
        total: {
          inputTokens: 1000000,
          cachedInputTokens: 200000,
          cacheWriteInputTokens: 100000,
          outputTokens: 100000,
          reasoningOutputTokens: 50000,
        },
      },
    });
    expect(emit('turn/completed', { turn: { status: 'completed' } })).toMatchObject([
      {
        usage: {
          costUsd: 2.67,
          models: {
            'gpt-6.1-sol': {
              input: 700000,
              cacheRead: 200000,
              cacheWrite: 100000,
              output: 100000,
              costUsd: 2.67,
            },
          },
        },
      },
    ]);
  });

  it('uses the requested model when a resumed thread omits its model', () => {
    const { emit } = connect({ model: 'gpt-6-sol', resume: true, sessionId: 'thread' }, '');
    emit('thread/tokenUsage/updated', { tokenUsage: { total: { outputTokens: 100000 } } });
    expect(emit('turn/completed', { turn: { status: 'completed' } })).toMatchObject([
      { usage: { costUsd: 1, models: { 'gpt-6-sol': { costUsd: 1 } } } },
    ]);
  });

  it('reports a usage-limit failure so the scheduler can retry it', () => {
    const { emit } = connect();
    expect(
      emit('turn/completed', {
        threadId: 'thread',
        turn: {
          status: 'failed',
          error: { message: 'Limit reached', codexErrorInfo: 'UsageLimitExceeded' },
        },
      }),
    ).toMatchObject([{ isError: true, apiErrorStatus: 429 }]);
  });

  it('keeps RPC handshakes when wrapped in a Docker sandbox', () => {
    const messages: string[] = [];
    const sandbox = new DockerSandbox(new CodexAdapter('codex'), 'test-image');
    sandbox.createConnection!(spec, (message) => messages.push(message)).start();
    expect(JSON.parse(messages[0]!)).toMatchObject({ method: 'initialize' });
  });
});
