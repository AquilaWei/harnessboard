// SPDX-License-Identifier: Apache-2.0
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { commandSegments, expandHome, insideAny, isInside } from '../src/shell.js';

it('splits a command at its shell operators', () => {
  expect(commandSegments('a && b || c; d | e')).toEqual(['a ', ' b ', ' c', ' d ', ' e']);
});

it('expands ~/ to the home directory', () => {
  expect(expandHome('~/notes')).toBe(path.join(os.homedir(), 'notes'));
});

it('leaves another user’s home alone', () => {
  expect(expandHome('~root/notes')).toBe('~root/notes');
});

it('does not count a sibling with the same prefix as inside', () => {
  expect(isInside(path.resolve('/work/task-10'), path.resolve('/work/task-1'))).toBe(false);
});

it('counts a folder as inside itself', () => {
  expect(isInside(path.resolve('/work/task-1'), path.resolve('/work/task-1'))).toBe(true);
});

it('finds a path inside the second of several roots', () => {
  expect(insideAny(path.resolve('/b/src/x.ts'), ['/a', '/b'])).toBe(true);
});
