// SPDX-License-Identifier: Apache-2.0
import os from 'node:os';
import path from 'node:path';

/**
 * What a routine shell command does: `read` only looks at files and the repository, `build`
 * builds, checks or tests the project in its own directory.
 */
export type RoutineKind = 'read' | 'build';

/**
 * Home-directory entries holding credentials, tokens or harness state. A read command naming
 * one of them, or a folder that contains one, is not routine.
 */
const SENSITIVE_HOME = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.password-store',
  '.claude',
  '.codex',
  '.gemini',
  '.config',
  '.local/share/keyrings',
  '.local/share/harnessboard',
];

/** Commands that only print what they read. Options that write or run something are refused. */
const READ_COMMANDS: Record<string, RegExp | null> = {
  ls: null,
  cat: null,
  head: null,
  tail: null,
  wc: null,
  grep: null,
  egrep: null,
  rg: /^--pre(=|$)/,
  pwd: null,
  echo: null,
  printf: null,
  which: null,
  sort: /^(-o|--output)/,
  uniq: null,
  cut: null,
  tr: null,
  nl: null,
  file: null,
  stat: null,
  du: null,
  diff: null,
  cmp: null,
  tree: /^-o$/,
  basename: null,
  dirname: null,
  realpath: null,
  sha256sum: null,
  md5sum: null,
  jq: null,
  true: null,
  exit: null,
  df: null,
  find: /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/,
};

/** Git subcommands that never change the repository or write files. */
const GIT_READ = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'ls-files',
  'blame',
  'describe',
  'shortlog',
]);

/** Package-manager scripts and subcommands that build, check or test, such as `test:unit`. */
const PACKAGE_SCRIPT = /^(build|test|lint|typecheck|check|format:check)(:[\w-]+)?$/;

/** `make` targets that build, check or test. */
const MAKE_TARGETS = new Set(['all', 'build', 'check', 'test', 'lint']);

/** `gh <group> <action>` pairs that only show what is on GitHub. */
const GH_READ = /^(run|pr|issue|release|workflow|repo) (view|list|status|diff|checks)$/;

/** `systemctl` actions that only report unit state. */
const SYSTEMCTL_READ = new Set([
  'show',
  'status',
  'is-active',
  'is-failed',
  'list-units',
  'list-timers',
]);

/** Package-manager options that take the next word as their value. */
const PACKAGE_VALUE_FLAGS = new Set([
  '--filter',
  '-F',
  '-C',
  '--dir',
  '--prefix',
  '-w',
  '--workspace',
]);

/** Tools run through `npx`/`pnpm exec`, or directly, that only check, format or test. */
const NODE_TOOLS = new Set(['vitest', 'tsc', 'eslint', 'prettier']);

const CARGO_COMMANDS = new Set([
  'build',
  'test',
  'check',
  'clippy',
  'fmt',
  'nextest',
  'doc',
  'tree',
  'metadata',
]);

/** Gradle tasks a build or test run consists of. */
const GRADLE_TASK = /^(:[\w-]+)*:?(test|build|check|lint|assemble|ktlint|compile|detekt)\w*$/;

interface Word {
  value: string;
  /** An unquoted `*`, `?` or `[` the shell would expand. */
  glob: boolean;
}

type Token =
  | { kind: 'word'; word: Word }
  | { kind: 'op' }
  | { kind: 'redirect'; target: 'next' | 'fd'; input: boolean };

/**
 * Whether `command` is a routine read or build/test command that may run without asking,
 * or `null` when someone has to decide. `cwd` is where it runs; build commands and every
 * file they write must stay inside one of `roots` (the task's working directories).
 *
 * Fails closed: anything the parser does not fully understand (variables, command
 * substitution, subshells, here-documents, background jobs, environment assignments, unknown
 * commands) makes the whole command non-routine. Call it only after `riskOf` found no risk.
 */
export function routineCommand(
  command: string,
  cwd: string,
  roots: readonly string[],
): RoutineKind | null {
  const tokens = tokenize(unwrapShell(command.trim()));
  if (!tokens) return null;
  let dir = path.resolve(cwd);
  let kind: RoutineKind = 'read';
  for (const segment of segments(tokens)) {
    const words = segment.words;
    if (words.length === 0) return null;
    for (const target of segment.writes) {
      if (!writable(path.resolve(dir, expand(target)), roots)) return null;
    }
    for (const target of segment.reads) {
      if (isSensitive(path.resolve(dir, expand(target)))) return null;
    }
    if (words[0]!.value === 'cd') {
      if (words.length !== 2 || words[1]!.glob) return null;
      const next = path.resolve(dir, expand(words[1]!.value));
      if (!insideAny(next, roots)) return null;
      dir = next;
      continue;
    }
    const segmentKind = classify(stripTimeout(words), dir, roots);
    if (!segmentKind) return null;
    if (segmentKind === 'build') kind = 'build';
  }
  return kind;
}

/** The script of `bash -lc '<script>'`, as Codex reports its commands; otherwise `command`. */
function unwrapShell(command: string): string {
  const match = command.match(/^(?:\/(?:usr\/)?bin\/)?(?:ba)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/);
  if (!match) return command;
  const [, quote, script] = match;
  // A script that itself contains its quote character was quoted in pieces; leave it whole.
  return script!.includes(quote!) ? command : script!;
}

/** Shell words and operators, or `null` for any syntax this module refuses to reason about. */
function tokenize(command: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  while (i < command.length) {
    const char = command[i]!;
    if (char === ' ' || char === '\t') {
      i++;
    } else if (char === '\n' || char === ';' || char === '|') {
      if (command.startsWith('||', i)) i++;
      tokens.push({ kind: 'op' });
      i++;
    } else if (char === '&') {
      if (command.startsWith('&&', i)) {
        tokens.push({ kind: 'op' });
        i += 2;
      } else if (command.startsWith('&>', i)) {
        tokens.push({ kind: 'redirect', target: 'next', input: false });
        i += command.startsWith('&>>', i) ? 3 : 2;
      } else return null;
    } else if (
      char === '>' ||
      char === '<' ||
      (/\d/.test(char) && /[<>]/.test(command[i + 1] ?? ''))
    ) {
      const redirect = command.slice(i).match(/^\d?(<<|<|>>|>)(&\d)?/)!;
      if (redirect[1] === '<<') return null;
      tokens.push({
        kind: 'redirect',
        target: redirect[2] ? 'fd' : 'next',
        input: redirect[1] === '<',
      });
      i += redirect[0].length;
    } else {
      const read = readWord(command, i);
      if (!read) return null;
      tokens.push({ kind: 'word', word: read.word });
      i = read.end;
    }
  }
  return tokens;
}

/** One word starting at `start`, with quotes removed; `null` for expansions and subshells. */
function readWord(command: string, start: number): { word: Word; end: number } | null {
  let value = '';
  let glob = false;
  let i = start;
  while (i < command.length && !/[\s;&|<>]/.test(command[i]!)) {
    const char = command[i]!;
    if (char === "'") {
      const close = command.indexOf("'", i + 1);
      if (close < 0) return null;
      value += command.slice(i + 1, close);
      i = close + 1;
    } else if (char === '"') {
      const close = command.indexOf('"', i + 1);
      if (close < 0) return null;
      const quoted = command.slice(i + 1, close);
      // A backslash cannot hide an expansion once `$` and backticks are refused; ending the
      // quote at an escaped `"` only treats less text as quoted than the shell does.
      if (/[$`]/.test(quoted)) return null;
      value += quoted;
      i = close + 1;
    } else if (/[$`\\(){}]/.test(char)) {
      return null;
    } else {
      if (/[*?[]/.test(char)) glob = true;
      value += char;
      i++;
    }
  }
  return { word: { value, glob }, end: i };
}

interface Segment {
  words: Word[];
  /** Files written by `>`/`>>` redirects. */
  writes: string[];
  /** Files read by `<` redirects. */
  reads: string[];
}

/** Splits tokens into simple commands; a redirect without a target makes it unparseable. */
function* segments(tokens: Token[]): Generator<Segment> {
  let current: Segment = { words: [], writes: [], reads: [] };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind === 'op') {
      yield current;
      current = { words: [], writes: [], reads: [] };
    } else if (token.kind === 'word') {
      current.words.push(token.word);
    } else if (token.target === 'next') {
      const next = tokens[++i];
      // A missing or globbed target cannot be checked; a segment without words is refused.
      if (next?.kind !== 'word' || next.word.glob) {
        yield { words: [], writes: [], reads: [] };
        return;
      }
      (token.input ? current.reads : current.writes).push(next.word.value);
    }
  }
  yield current;
}

/** Drops a leading `timeout [options] <duration>`. */
function stripTimeout(words: Word[]): Word[] {
  if (words[0]?.value !== 'timeout') return words;
  let i = 1;
  while (words[i]?.value.startsWith('-')) i++;
  return /^\d+(\.\d+)?[smhd]?$/.test(words[i]?.value ?? '') ? words.slice(i + 1) : [];
}

function classify(words: Word[], dir: string, roots: readonly string[]): RoutineKind | null {
  const [first, ...rest] = words;
  if (!first || first.glob || /^[A-Za-z_]\w*=/.test(first.value)) return null;
  const name = programName(first.value, dir, roots);
  if (!name) return null;
  const args = rest.map((word) => word.value);
  if (!name.includes('/') && args.length === 1 && /^(--version|-V|--help|version)$/.test(args[0]!))
    return 'read';
  if (name === 'git') return gitRead(rest, dir, roots) ? 'read' : null;
  if (name === 'sed') return sedRead(rest, dir) ? 'read' : null;
  if (name === 'gh') return ghRead(args) ? 'read' : null;
  if (name === 'rpm') return /^-q\w*$/.test(args[0] ?? '') ? 'read' : null;
  if (name === 'systemctl') {
    const action = args.find((arg) => !arg.startsWith('-'));
    return action !== undefined && SYSTEMCTL_READ.has(action) ? 'read' : null;
  }
  if (Object.hasOwn(READ_COMMANDS, name)) {
    const refused = READ_COMMANDS[name];
    if (refused && rest.some((word) => refused.test(word.value))) return null;
    return rest.every((word) => readableArgument(word, dir)) ? 'read' : null;
  }
  if (!insideAny(dir, roots) || !rest.every((word) => buildArgument(word, dir, roots))) return null;
  return buildCommand(name, args) ? 'build' : null;
}

/**
 * The name to classify a program by: a bare name as given, or the file name of a program
 * inside the task's directories (`./gradlew`, `.venv/bin/pytest`). A program anywhere else
 * given by path is `null`, since nothing is known about it.
 */
function programName(program: string, dir: string, roots: readonly string[]): string | null {
  if (!program.includes('/')) return program;
  if (program.startsWith('~') && !program.startsWith('~/')) return null;
  return insideAny(path.resolve(dir, expand(program)), roots) ? path.basename(program) : null;
}

/** `sed -n '<line range>p' <files>`: prints lines and nothing else. */
function sedRead(words: Word[], dir: string): boolean {
  const flags = words.filter((word) => word.value.startsWith('-')).map((word) => word.value);
  const [script, ...files] = words.filter((word) => !word.value.startsWith('-'));
  return (
    flags.includes('-n') &&
    flags.every((flag) => /^-[nEr]$/.test(flag)) &&
    /^(\d+|\$)(,(\d+|\$))?p$/.test(script?.value ?? '') &&
    files.every((word) => readableArgument(word, dir))
  );
}

/** `gh` commands that only read from GitHub: listing and viewing, and `gh api` GET requests. */
function ghRead(args: string[]): boolean {
  if (args[0] === 'api') {
    return !args.some((arg) => /^(-X|--method|-f|-F|--field|--raw-field|--input)(=|$)/.test(arg));
  }
  return GH_READ.test(`${args[0]} ${args[1]}`);
}

/** `git [-C <dir>] <read-only subcommand> ...`, refusing options that write a file. */
function gitRead(words: Word[], dir: string, roots: readonly string[]): boolean {
  let rest = words;
  if (rest[0]?.value === '-C') {
    if (!rest[1] || !insideAny(path.resolve(dir, expand(rest[1].value)), roots)) return false;
    rest = rest.slice(2);
  }
  const [sub, ...args] = rest;
  if (!sub) return false;
  if (sub.value === 'branch') {
    return args.every((word) => /^(--show-current|-a|-v|-vv|--list|-r)$/.test(word.value));
  }
  return (
    GIT_READ.has(sub.value) &&
    !args.some((word) => /^(--output|-o$|--ext-diff|--textconv)/.test(word.value)) &&
    args.every((word) => readableArgument(word, dir))
  );
}

function buildCommand(name: string, args: string[]): boolean {
  if (name === 'cargo') return cargoBuild(args);
  if (name === 'pnpm' || name === 'npm' || name === 'yarn') return packageBuild(args);
  if (name === 'npx') return NODE_TOOLS.has(args.find((arg) => !arg.startsWith('-')) ?? '');
  if (NODE_TOOLS.has(name) || name === 'pytest' || name === 'mypy') return true;
  if (name === 'python' || name === 'python3') {
    return args[0] === '-m' && /^(pytest|unittest|mypy)$/.test(args[1] ?? '');
  }
  if (name === 'ruff') return args[0] === 'check' || args[0] === 'format';
  if (name === 'go') return /^(build|test|vet)$/.test(args[0] ?? '');
  if (name === 'flutter' || name === 'dart') return /^(test|analyze)$/.test(args[0] ?? '');
  if (name === 'make') {
    const targets = args.filter((arg) => !arg.startsWith('-') && !arg.includes('='));
    return (
      args.every((arg) => !arg.startsWith('-') || /^-(j\d*|k|s)$/.test(arg)) &&
      targets.every((target) => MAKE_TARGETS.has(target))
    );
  }
  if (name === 'gradlew' || name === 'gradle') {
    const tasks = args.filter((arg) => !arg.startsWith('-'));
    return tasks.length > 0 && tasks.every((task) => GRADLE_TASK.test(task));
  }
  return false;
}

/** `cargo [+toolchain] [options] <build/test/check subcommand> ...`. */
function cargoBuild(args: string[]): boolean {
  const sub = args.find((arg) => !arg.startsWith('-') && !arg.startsWith('+'));
  return sub !== undefined && CARGO_COMMANDS.has(sub);
}

/** `pnpm|npm|yarn [options] (test|build|...|run <script>|exec <tool>)`. */
function packageBuild(args: string[]): boolean {
  let i = 0;
  while (args[i]?.startsWith('-')) i += PACKAGE_VALUE_FLAGS.has(args[i]!) ? 2 : 1;
  const sub = args[i];
  if (sub === 'run') return PACKAGE_SCRIPT.test(args[i + 1] ?? '');
  if (sub === 'exec') return NODE_TOOLS.has(args[i + 1] ?? '');
  return sub !== undefined && PACKAGE_SCRIPT.test(sub);
}

/** A read argument may name any file but a credential store, and no glob it cannot check. */
function readableArgument(word: Word, dir: string): boolean {
  const value = optionValue(word.value);
  if (word.glob && (/^[/~]/.test(value) || value.includes('..'))) return false;
  if (value.startsWith('~') && !/^~(\/|$)/.test(value)) return false;
  return !isSensitive(path.resolve(dir, expand(value)));
}

/** A build argument that names a path must stay inside the task's directories. */
function buildArgument(word: Word, dir: string, roots: readonly string[]): boolean {
  const value = optionValue(word.value);
  if (!/^[/~]/.test(value) && !value.split(/[/\\]/).includes('..')) return true;
  if (word.glob || (value.startsWith('~') && !/^~(\/|$)/.test(value))) return false;
  return insideAny(path.resolve(dir, expand(value)), roots);
}

/** The value of `--name=value` or `NAME=value`, or the word itself. */
function optionValue(word: string): string {
  const match = word.match(/^(--?[\w-]+|[A-Za-z_]\w*)=(.*)$/);
  return match ? match[2]! : word;
}

/** Redirected output may go to `/dev/null`, the task's directories or the temporary folder. */
function writable(resolved: string, roots: readonly string[]): boolean {
  return (
    resolved === '/dev/null' ||
    insideAny(resolved, roots) ||
    (resolved !== path.resolve(os.tmpdir()) && isInside(resolved, path.resolve(os.tmpdir())))
  );
}

/** True for a credential store, a file inside one, or a folder that contains one. */
function isSensitive(resolved: string): boolean {
  const home = os.homedir();
  return SENSITIVE_HOME.some((entry) => {
    const sensitive = path.join(home, entry);
    return isInside(resolved, sensitive) || isInside(sensitive, resolved);
  });
}

function insideAny(resolved: string, roots: readonly string[]): boolean {
  return roots.some((root) => isInside(resolved, path.resolve(root)));
}

function isInside(file: string, dir: string): boolean {
  if (file === dir) return true;
  const relative = path.relative(dir, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function expand(file: string): string {
  if (file === '~') return os.homedir();
  return file.startsWith('~/') ? path.join(os.homedir(), file.slice(2)) : file;
}
