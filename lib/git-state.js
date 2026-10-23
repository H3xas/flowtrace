/**
 * The git reads that tell whether a fact set still describes its repository.
 *
 * A root is discovered once: one `git rev-parse` gives the top of the working tree that holds
 * it, its git common directory and its path below that top. Roots that share a working tree
 * then share one HEAD read and one status read for each digest rule in use, and each root
 * keeps its own part of that status. A scoped status read names each changed path on its own
 * line (`--no-renames`, every untracked file listed), so the part of one root never depends
 * on which other roots were read with it. A fact set without a scope still gets the
 * whole-worktree read of the earlier rule, because that digest collapses a wholly untracked
 * folder to one line and the scoped read cannot reproduce it; a working tree that holds both
 * kinds of fact set therefore costs two status reads.
 *
 * Every read answers `null` when git cannot give it — the root is not a repository, git is
 * not on PATH, or the command failed — and a caller treats `null` as "nothing to compare",
 * never as a clean tree.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { posix, resolve } from 'node:path';

function git(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

// One process is one invocation of the CLI, so where a root sits cannot change under it.
const discoveries = new Map();

/**
 * `{ top, commonDir, prefix }` of the working tree that holds `root`, or `null`. `prefix` is
 * the root's path below `top` with no trailing slash, `''` for the top itself. The output is
 * read by lines without a trim, because the prefix line of a root at the top is empty.
 */
export function discoverRoot(root) {
  if (typeof root !== 'string' || root.trim() === '') return null;
  const key = resolve(root);
  if (discoveries.has(key)) return discoveries.get(key);
  const output = git(key, ['rev-parse', '--show-toplevel', '--git-common-dir', '--show-prefix']);
  let found = null;
  if (output !== null) {
    const [top, commonDir, prefix = ''] = output.split('\n');
    if (top) found = { top, commonDir: resolve(key, commonDir), prefix: prefix.replace(/\/$/, '') };
  }
  discoveries.set(key, found);
  return found;
}

/** The SHA-1 of a scope's status entries in sorted order: a clean scope gives the digest of nothing. */
export function scopedDigest(entries) {
  return createHash('sha1').update([...entries].sort().join('\0')).digest('hex');
}

function toPosix(path) {
  return String(path).split('\\').join('/');
}

/**
 * The worktree-relative pathspecs of a repository entry: its root plus each configured
 * `srcSubpath`, `cypressSubpath` and `featureRoots` folder, inside or outside the root.
 * Duplicates and paths inside another one go, and the list is sorted. `null` when a folder
 * resolves outside the working tree, so that set keeps the whole-worktree rule.
 */
export function scopeOf(repo, discovery) {
  if (!discovery) return null;
  const base = discovery.prefix === '' ? '.' : discovery.prefix;
  const folders = [repo.srcSubpath, repo.cypressSubpath, ...(Array.isArray(repo.featureRoots) ? repo.featureRoots : [])]
    .filter((value) => typeof value === 'string' && value.trim() !== '');
  const paths = [base];
  for (const folder of folders) {
    // Joined, not resolved, as the extractors join each folder onto the root.
    let path = posix.join(base, toPosix(folder.trim())).replace(/\/+$/, '');
    if (path === '') path = '.';
    if (path === '..' || path.startsWith('../')) return null;
    paths.push(path);
  }
  const unique = [...new Set(paths)].sort();
  return unique.filter((path) => !unique.some((other) => other !== path && holds(other, path)));
}

/** True when the pathspec `scope` holds the worktree-relative `path`. */
function holds(scope, path) {
  return scope === '.' || path === scope || path.startsWith(`${scope}/`);
}

/** True for a recorded `dirtyScope`: a list of worktree-relative paths inside the tree. */
export function isScope(value) {
  return Array.isArray(value) && value.length > 0 && value.every((path) => typeof path === 'string'
    && path !== '' && !path.startsWith('/') && path !== '..' && !path.startsWith('../') && !/^[A-Za-z]:/.test(path));
}

/** The entries of a status read that a scope holds. */
export function entriesIn(entries, scope) {
  return entries.filter((entry) => {
    // An entry is `XY path`; an untracked nested repository is named with a trailing slash.
    const path = entry.slice(3).replace(/\/$/, '');
    return scope.some((spec) => holds(spec, path));
  });
}

function parseScoped(output) {
  return output.split('\0').filter((entry) => entry.length > 0);
}

/**
 * One invocation's reads. Each read runs once for each key, so the passes of a verb and its
 * several freshness checks read git once.
 */
export function createObservation() {
  const heads = new Map();
  const scoped = new Map();
  const whole = new Map();
  const counts = new Map();
  const unions = new Map();
  const once = (map, key, read) => {
    if (!map.has(key)) map.set(key, read());
    return map.get(key);
  };
  return {
    discover: discoverRoot,
    /** The HEAD sha of a working tree, or `null` (an unborn HEAD included). */
    head: (top) => once(heads, top, () => {
      const output = git(top, ['rev-parse', 'HEAD']);
      const sha = output === null ? '' : output.trim();
      return sha === '' ? null : sha;
    }),
    /**
     * Adds a scope to the one status read of its working tree. Every scope planned before the
     * first `scopedEntries` of that tree is read by that one command.
     */
    plan: (top, scope) => {
      if (!unions.has(top)) unions.set(top, new Set());
      for (const path of scope) unions.get(top).add(path);
    },
    /** The status entries of a scope, from the one read of all scopes planned for its working tree. */
    scopedEntries(top, scope) {
      this.plan(top, scope);
      const entries = this.scopedStatus(top, [...unions.get(top)].sort());
      return entries === null ? null : entriesIn(entries, scope);
    },
    /** The status entries under `pathspecs`, read with literal pathspecs from the top. */
    scopedStatus: (top, pathspecs) => once(scoped, `${top}\0${pathspecs.join('\0')}`, () => {
      const output = git(top, ['--literal-pathspecs', 'status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', '--', ...pathspecs]);
      return output === null ? null : parseScoped(output);
    }),
    /**
     * The whole-worktree status of a fact set without `dirtyScope`, read and digested exactly
     * as before the scoped rule, so such a set keeps its freshness value and warning text.
     */
    worktreeStatus: (top) => once(whole, top, () => {
      const output = git(top, ['status', '--porcelain']);
      if (output === null) return null;
      const trimmed = output.trim();
      const changedFiles = trimmed ? trimmed.split('\n').filter((line) => line.length > 0) : [];
      return {
        dirty: changedFiles.length > 0,
        changed: changedFiles.length,
        dirtyDigest: createHash('sha1').update([...changedFiles].sort().join('\n')).digest('hex'),
      };
    }),
    /** How many files git tracks under a root, as extraction records it. */
    fileCount: (root) => once(counts, resolve(root), () => {
      const output = git(resolve(root), ['ls-files']);
      const trimmed = output === null ? null : output.trim();
      return trimmed ? trimmed.split('\n').filter((line) => line.length > 0).length : null;
    }),
  };
}

const observations = new WeakMap();

/**
 * The observation of one invocation, keyed by its configured `repos` array: every call site of
 * a verb passes the same array, and an in-process caller with a new configuration reads again.
 */
export function observationFor(repos) {
  if (!repos || typeof repos !== 'object') return createObservation();
  if (!observations.has(repos)) observations.set(repos, createObservation());
  return observations.get(repos);
}

/**
 * Plans the scope of each repository before the first read, so a run that stamps several roots
 * of one working tree reads its status once.
 */
export function planScopes(observation, repos) {
  for (const repo of repos || []) {
    const found = observation.discover(repo.root);
    const scope = scopeOf(repo, found);
    if (scope) observation.plan(found.top, scope);
  }
}
