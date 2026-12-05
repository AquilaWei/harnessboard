// SPDX-License-Identifier: Apache-2.0
// Path and command-splitting helpers shared by the permission checks: the safety floor
// (`risk.ts`), routine commands (`command-class.ts`) and Security's list (`security.ts`).
import os from 'node:os';
import path from 'node:path';

/**
 * Splits a shell command at `&&`, `||`, `;`, `|` and newlines. Quotes are not understood, so
 * an operator inside quotes also splits; callers that must be exact use a real tokenizer.
 */
export function commandSegments(command: string): string[] {
  return command.split(/&&|\|\||[;|\n]/);
}

/** The whitespace-separated words of `text`. */
export function words(text: string): string[] {
  return text.trim().split(/\s+/).filter(Boolean);
}

/** `~` and `~/…` as paths in the home directory; other `~user` forms are left alone. */
export function expandHome(file: string): string {
  if (file === '~') return os.homedir();
  return file.startsWith('~/') ? path.join(os.homedir(), file.slice(2)) : file;
}

/** True when the resolved path `file` is `dir` or lies inside it (case rules of this OS). */
export function isInside(file: string, dir: string): boolean {
  if (file === dir) return true;
  const relative = path.relative(dir, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** True when the resolved path `file` lies inside one of `roots`. */
export function insideAny(file: string, roots: readonly string[]): boolean {
  return roots.some((root) => isInside(file, path.resolve(root)));
}
