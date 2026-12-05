// SPDX-License-Identifier: Apache-2.0
import type { Session } from '@harnessboard/shared';
import { describe, expect, it } from 'vitest';
import { openTarget } from '../src/open.js';

const pm: Session = {
  id: 's1',
  taskId: 1,
  role: 'pm',
  agentId: 'claude',
  agentSessionId: 'agent-s1',
  startedAt: 0,
  endedAt: 1,
  endReason: 'completed',
  contextTokens: 10_000,
  contextWindow: null,
};
const worker: Session = { ...pm, id: 's2', role: 'worker', agentSessionId: 'agent-s2' };

describe('opening a worktree task', () => {
  it("continues its PM's session in its worktree", () => {
    const target = openTarget({
      id: 1,
      status: 'review',
      workspace: 'worktree',
      baseRef: 'main',
      worktreePath: '/data/wt/abc-1',
      sessions: [worker, pm],
      implementerSessionId: 's1',
    });
    expect([target.agentSessionId, target.dir]).toEqual(['agent-s1', '/data/wt/abc-1']);
  });
});

describe('opening a base task', () => {
  // Done, so the harness lets another base task (task 2) hold the same folder meanwhile.
  it('is refused while another task may hold the repository folder', () => {
    const open = () =>
      openTarget({
        id: 1,
        status: 'done',
        workspace: 'base',
        baseRef: 'main',
        worktreePath: '/repo',
        sessions: [pm],
      });
    expect(open).toThrow('hb chat 1'); // the message is localised; the command is not
  });

  // Stopped, so nothing checked which branch the user has checked out in the folder since.
  it('is refused even when the folder may have another branch checked out', () => {
    const open = () =>
      openTarget({
        id: 1,
        status: 'stopped',
        workspace: 'base',
        baseRef: 'main',
        worktreePath: '/repo',
        sessions: [pm],
      });
    expect(open).toThrow('hb chat 1'); // the message is localised; the command is not
  });
});
