/**
 * The changed paths of one checkout, read from git's NUL-separated output.
 *
 * Without `-z`, git quotes a path that holds a non-ASCII byte, a double quote, a backslash,
 * a tab or a newline, and a newline inside a path splits it into two lines. A reader that
 * splits on newlines and trims each line then names a file that does not exist, and the
 * diff selects nothing for it. With `-z` every path is its own field, written byte for
 * byte, so no field is unquoted and none is trimmed.
 *
 * Each reader returns `null` when the directory is not a git checkout or git is not on
 * PATH, so the caller can tell "no answer" from "no change".
 */

import { execFileSync } from 'node:child_process';

function runGit(root, args) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

/** The fields of one `-z` output. The record terminator leaves one empty field at the end. */
export function splitNul(text) {
  const fields = String(text || '').split('\0');
  if (fields.length > 0 && fields[fields.length - 1] === '') fields.pop();
  return fields;
}

/** `git diff --name-only -z` fields: one path each. */
export function parseNameOnlyZ(text) {
  return splitNul(text).filter((path) => path !== '');
}

/**
 * `git diff --numstat -z` records. A plain record is one field, `added<TAB>removed<TAB>path`.
 * A rename or copy record ends its first field after the second tab and puts the old path and
 * the new path in the next two fields. `-` counts mark a binary file.
 */
export function parseNumstatZ(text) {
  const fields = splitNul(text);
  const rows = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    const first = field.indexOf('\t');
    const second = first < 0 ? -1 : field.indexOf('\t', first + 1);
    if (second < 0) continue;
    const added = field.slice(0, first);
    const removed = field.slice(first + 1, second);
    let path = field.slice(second + 1);
    let oldPath;
    if (path === '') {
      oldPath = fields[index + 1];
      path = fields[index + 2];
      index += 2;
      if (oldPath === undefined || path === undefined) break;
    }
    rows.push({
      path,
      ...(oldPath !== undefined ? { oldPath } : {}),
      added: added === '-' ? 0 : Number(added) || 0,
      removed: removed === '-' ? 0 : Number(removed) || 0,
      binary: added === '-' || removed === '-',
    });
  }
  return rows;
}

/**
 * `git diff --name-status -z` records: a status field, then one path, or two for a rename
 * (`R`) or copy (`C`). Keyed on the path the change leaves, with the old path kept.
 */
export function parseNameStatusZ(text) {
  const fields = splitNul(text);
  const status = new Map();
  for (let index = 0; index < fields.length; ) {
    const letter = fields[index].slice(0, 1).toUpperCase();
    if (letter === 'R' || letter === 'C') {
      const oldPath = fields[index + 1];
      const path = fields[index + 2];
      index += 3;
      if (oldPath === undefined || path === undefined) break;
      status.set(path, { status: letter, oldPath });
    } else {
      const path = fields[index + 1];
      index += 2;
      if (path === undefined) break;
      status.set(path, { status: letter });
    }
  }
  return status;
}

/** The `git diff` arguments of one diff source: a range, the index, or the working tree. */
export function diffArgs({ diff, staged } = {}) {
  if (diff) return [diff];
  if (staged) return ['--cached'];
  return ['HEAD'];
}

export function nameOnly(root, source = {}) {
  const output = runGit(root, ['diff', '--name-only', '-z', ...diffArgs(source)]);
  return output === null ? null : parseNameOnlyZ(output);
}

export function numstat(root, source = {}) {
  const output = runGit(root, ['diff', '--numstat', '-z', ...diffArgs(source)]);
  return output === null ? null : parseNumstatZ(output);
}

export function nameStatus(root, source = {}) {
  const output = runGit(root, ['diff', '--name-status', '-z', ...diffArgs(source)]);
  return output === null ? null : parseNameStatusZ(output);
}

/**
 * Untracked paths under `root` that `.gitignore` does not exclude. `--full-name` names them
 * from the top level, as `git diff` names every other changed path; without it they are
 * relative to `root`, and the two lists would mix two bases.
 */
export function untracked(root) {
  const output = runGit(root, ['ls-files', '--others', '--exclude-standard', '--full-name', '-z']);
  return output === null ? null : parseNameOnlyZ(output);
}

/** The top level of the working tree `root` sits in, which every path above is relative to. */
export function topLevel(root) {
  const output = runGit(root, ['rev-parse', '--show-toplevel']);
  return output === null ? null : output.replace(/\r?\n$/, '');
}
