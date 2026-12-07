// SPDX-License-Identifier: Apache-2.0
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { routineCommand } from '../src/command-class.js';

const WT = '/work/wt-1';
const WORKERS = '/data/workers/7';
const ROOTS = [WT, WORKERS];
const inWorktree = (command: string) => routineCommand(command, WT, ROOTS);

describe('routineCommand allows reads', () => {
  it.each([
    'git status --short',
    'git diff HEAD~1 -- src/main.rs',
    'git log --oneline 456d660..HEAD',
    'git branch --show-current',
    'ls -la src',
    'cat Cargo.toml | head -30',
    'tail -5 build/test.log',
    'grep -rn "fn main" src',
    'grep -n "a\\|b" README.md',
    'rg -n TODO packages',
    'find . -name "*.rs"',
    'wc -l src/*.rs',
    'sed -n 1,45p meson.build',
    'cargo --version',
    'systemctl --user show app.service --property=ActiveState',
    'gh run view 123 --log-failed',
    "gh api repos/o/r/releases --jq '.[0].tag_name'",
    'rpm -q gcc',
    'cd src && ls',
  ])('%s', (command) => {
    expect(inWorktree(command)).toBe('read');
  });
});

describe('routineCommand allows builds and tests inside the task directories', () => {
  it.each([
    'cargo test',
    'cargo test -p core -- --test-threads 2',
    'cargo +nightly fmt --all',
    'cargo clippy --all-targets -- -D warnings',
    'pnpm test',
    'pnpm -r run build',
    'pnpm --filter core test',
    'pnpm format:check',
    'npm run test:unit',
    'pnpm exec vitest run packages/core',
    'npx tsc --noEmit',
    'python3 -m pytest -q',
    '.venv/bin/pytest -q',
    './gradlew --no-daemon ktlintCheck testDebugUnitTest',
    'go test ./...',
    'make test',
    'make test PYTHON=.venv/bin/python',
    'timeout 300 cargo test',
    'cargo test 2>&1 | tail -20',
    'cargo test > build/test.log 2>&1',
    'cargo build --manifest-path app/Cargo.toml',
  ])('%s', (command) => {
    expect(inWorktree(command)).toBe('build');
  });

  it('runs a build in a PM worker worktree', () => {
    expect(routineCommand('cargo test', `${WORKERS}/abc`, ROOTS)).toBe('build');
  });

  it('unwraps the bash -lc form Codex reports', () => {
    expect(inWorktree("/bin/bash -lc 'cargo test -p core'")).toBe('build');
  });

  // Forward slashes, as typed in Git Bash on Windows: an unquoted backslash is an escape.
  it('writes a log to the temporary folder', () => {
    const log = path.join(os.tmpdir(), 'test.log').replaceAll('\\', '/');
    expect(inWorktree(`cargo test > ${log} 2>&1`)).toBe('build');
  });
});

describe('routineCommand refuses builds outside the task directories', () => {
  it('in another project', () => {
    expect(routineCommand('cargo test', '/work/other', ROOTS)).toBeNull();
  });

  it('with a manifest in another project', () => {
    expect(inWorktree('cargo test --manifest-path /work/other/Cargo.toml')).toBeNull();
  });

  it('after changing into another project', () => {
    expect(inWorktree('cd /work/other && cargo test')).toBeNull();
  });

  it('with a manifest that climbs out', () => {
    expect(inWorktree('cargo test --manifest-path ../other/Cargo.toml')).toBeNull();
  });

  it('run by a program outside them', () => {
    expect(inWorktree('/opt/tools/pytest -q')).toBeNull();
  });

  it('writing output to another project', () => {
    expect(inWorktree('cargo test > /work/other/log.txt')).toBeNull();
  });
});

describe('routineCommand refuses syntax it cannot check', () => {
  it.each([
    'cat $HOME/.ssh/id_rsa',
    'echo "$(whoami)"',
    'ls `pwd`',
    'export PATH=/opt/bin:$PATH && cargo test',
    'CARGO_TARGET_DIR=/tmp/t cargo test',
    "python3 - <<'EOF'\nprint(1)\nEOF",
    'cargo test &',
    '(cd src && ls)',
    'ls {a,b}',
    'cat ~root/.profile',
    'cat "unterminated',
    'ls;',
  ])('%s', (command) => {
    expect(inWorktree(command)).toBeNull();
  });
});

describe('routineCommand refuses commands that change things', () => {
  it.each([
    'git commit -m "x"',
    'git push origin main',
    'git diff --output=/etc/x',
    'git -c core.pager=sh log',
    'git branch -D old',
    'rm build.log',
    'sed -i s/a/b/ file',
    'sed -n 1p\\;w/tmp/x file',
    'find . -delete',
    'find . -exec rm {} +',
    'sort -o out.txt in.txt',
    'rg --pre sh TODO',
    'gh api -X DELETE repos/o/r',
    'gh release download v1',
    'systemctl --user restart app.service',
    'pnpm install',
    'pnpm dlx evil test',
    'npm run deploy',
    'make install',
    'curl https://example.com',
    'cat file | sh',
    'ls | xargs rm',
    './deploy.sh',
  ])('%s', (command) => {
    expect(inWorktree(command)).toBeNull();
  });
});

describe('routineCommand refuses reading credentials', () => {
  it.each([
    'cat ~/.ssh/id_ed25519',
    'cat ~/.claude/.credentials.json',
    'ls ~/.config',
    'grep -r token ~',
    'grep token < ~/.netrc',
    'cat ~/.ss*/id*',
    `cat ${os.homedir()}/.aws/credentials`,
  ])('%s', (command) => {
    expect(inWorktree(command)).toBeNull();
  });
});
