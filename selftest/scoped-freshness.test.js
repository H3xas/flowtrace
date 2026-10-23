/**
 * A fact set reads its freshness from the paths its repository configures, not from the
 * whole working tree. These checks hold the scoped rule, the rule of a fact set written
 * before the scope existed, the one observation each working tree gets in an invocation,
 * and the git states and failures a status read can meet.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { factSetIdentity, factState } from '../lib/facts.js';
import * as pinCases from './corpus/scoped-freshness/cases.mjs';
import { CLI, REPO_ROOT } from './helpers.js';

const CONFIG = 'scoped.config.json';
const AREA = 'area.txt';
const FIXTURE_ENV = {
  GIT_AUTHOR_NAME: 'flowtrace selftest',
  GIT_AUTHOR_EMAIL: 'selftest@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'flowtrace selftest',
  GIT_COMMITTER_EMAIL: 'selftest@example.invalid',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};
const CLEAN_DIGEST = createHash('sha1').update('').digest('hex');

function tempDir(t, prefix = 'flowtrace-scoped-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(dir, ...args) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=always', ...args], {
    cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...FIXTURE_ENV },
  });
}

function save(dir, message = 'change') {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
}

function write(dir, path, text) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

const SHOP_ROUTE = "export async function load() { return fetch('/api/shop/v1/items'); }\n";

/**
 * One working tree with two configured roots: `shop` names `../journeys` as its Cypress
 * folder, outside its root, and `admin` names nothing more. `notes/` belongs to no root.
 */
function monorepo(t, { config = {} } = {}) {
  const dir = tempDir(t);
  write(dir, '.gitignore', 'out/\n');
  write(dir, 'shop/src/app.ts', SHOP_ROUTE);
  write(dir, 'admin/src/app.ts', "export const admin = 1;\n");
  write(dir, 'journeys/visit.cy.ts', "cy.visit('/shop');\n");
  write(dir, 'notes/readme.md', 'notes\n');
  write(dir, AREA, 'GET shop/v1/items\n');
  writeFileSync(join(dir, CONFIG), JSON.stringify({
    out: 'out',
    repos: [
      { id: 'shop', kind: 'web', root: 'shop', cypressSubpath: '../journeys' },
      { id: 'admin', kind: 'web', root: 'admin' },
    ],
    ...config,
  }, null, 2));
  git(dir, 'init', '-q');
  save(dir, 'fixture');
  return dir;
}

function cli(dir, args, env = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args, '--config', CONFIG], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  return result;
}

function extract(dir, env = {}, extra = []) {
  const result = cli(dir, ['extract', ...extra], env);
  assert.equal(result.status, 0, result.stderr);
}

function header(dir, repo) {
  return JSON.parse(readFileSync(join(dir, 'out', 'facts', `${repo}.json`), 'utf8'));
}

function setsOf(dir) {
  return readdirSync(join(dir, 'out', 'facts')).filter((name) => name.endsWith('.json')).sort().map((name) => {
    const parsed = JSON.parse(readFileSync(join(dir, 'out', 'facts', name), 'utf8'));
    return { ...parsed, facts: parsed.facts || [] };
  });
}

function reposOf(dir) {
  const config = JSON.parse(readFileSync(join(dir, CONFIG), 'utf8'));
  return config.repos.map((repo) => ({ ...repo, root: join(dir, repo.root) }));
}

/** The freshness of each repository, read in a new invocation. */
function freshness(dir, sets = setsOf(dir)) {
  const state = factState(sets, reposOf(dir));
  return { ...Object.fromEntries(state.sets.map((entry) => [entry.repo, entry.freshness])), warnings: state.warnings.map((entry) => entry.message) };
}

/** Rewrites a fact file the way a flowtrace without the scoped rule wrote it. */
function asLegacy(dir, repo, { dirtyDigest } = {}) {
  const target = join(dir, 'out', 'facts', `${repo}.json`);
  const { dirtyScope, ...rest } = JSON.parse(readFileSync(target, 'utf8'));
  assert.ok(Array.isArray(dirtyScope), `${repo} was written with a scope`);
  writeFileSync(target, JSON.stringify(dirtyDigest === undefined ? rest : { ...rest, dirtyDigest }, null, 2));
}

/** The whole-worktree digest of the earlier rule: sorted trimmed porcelain lines, sha1. */
function wholeTreeDigest(dir) {
  const changed = git(dir, 'status', '--porcelain').trim().split('\n').filter((line) => line.length > 0);
  return createHash('sha1').update([...changed].sort().join('\n')).digest('hex');
}

/**
 * A `git` on PATH that logs each call's arguments and runs the real one. `fail` refuses every
 * call that has that word as an argument; `failArgv` is a shell pattern over the whole
 * argument line and refuses only the calls it matches. A refused call is logged first.
 */
function wrappedGit(t, { fail = null, failArgv = null } = {}) {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = tempDir(t, 'flowtrace-scoped-git-');
  const log = join(bin, 'calls.log');
  let refuse = '';
  if (failArgv) refuse = `case "$*" in\n  ${failArgv}) exit 128 ;;\nesac\n`;
  else if (fail) refuse = `for arg in "$@"; do if [ "$arg" = "${fail}" ]; then exit 128; fi; done\n`;
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n${refuse}exec "${realGit}" "$@"\n`);
  chmodSync(join(bin, 'git'), 0o755);
  return {
    env: { PATH: `${bin}:${process.env.PATH}` },
    calls: () => {
      try {
        return readFileSync(log, 'utf8').split('\n').filter(Boolean);
      } catch {
        return [];
      }
    },
    reset: () => rmSync(log, { force: true }),
  };
}

const DISCOVERY = 'rev-parse --show-toplevel --git-common-dir --show-prefix';

test('Scoped freshness AC-7: the header names the scope, a change inside it is worktree-stale and a change outside it is matching', (t) => {
  const dir = monorepo(t);
  extract(dir);
  const shop = header(dir, 'shop');
  assert.deepEqual(shop.dirtyScope, ['journeys', 'shop'], 'the Cypress folder outside the root joins the scope, sorted');
  assert.deepEqual(header(dir, 'admin').dirtyScope, ['admin']);
  assert.equal(shop.dirtyDigest, CLEAN_DIGEST);
  assert.equal(shop.dirty, false);
  const keys = Object.keys(shop);
  assert.equal(keys.indexOf('dirtyScope'), keys.indexOf('dirtyDigest') + 1, 'the scope follows the digest it qualifies');

  write(dir, 'notes/readme.md', 'notes, edited\n');
  assert.deepEqual(freshness(dir), { admin: 'matching', shop: 'matching', warnings: [] }, 'a change in no scope moves no set');

  write(dir, 'journeys/visit.cy.ts', "cy.visit('/shop/again');\n");
  const outside = freshness(dir);
  assert.equal(outside.shop, 'worktree-stale', 'the folder outside the root is in the scope');
  assert.equal(outside.admin, 'matching');
  assert.deepEqual(outside.warnings, [
    `flowtrace: facts for shop predate 1 uncommitted change in the working tree (extracted at ${shop.headSha.slice(0, 7)}, still HEAD) — not stale, gates nothing`,
  ]);

  write(dir, 'admin/src/app.ts', 'export const admin = 2;\n');
  assert.equal(freshness(dir).admin, 'worktree-stale');

  // A dirty tree at extraction stays matching until a path in its scope changes again.
  extract(dir);
  assert.equal(header(dir, 'shop').dirty, true);
  write(dir, 'notes/other.md', 'more\n');
  assert.deepEqual(freshness(dir), { admin: 'matching', shop: 'matching', warnings: [] });
});

test('Scoped freshness AC-8: a set without the scope keeps the whole-worktree rule, alone and next to a scoped set', (t) => {
  const dir = monorepo(t);
  extract(dir);
  const sha = header(dir, 'shop').headSha.slice(0, 7);

  // Extracted clean, so the digest of the earlier rule is the digest of nothing.
  asLegacy(dir, 'admin');
  write(dir, 'notes/readme.md', 'outside every scope\n');
  const mixed = freshness(dir);
  assert.equal(mixed.shop, 'matching', 'the scoped set ignores the change outside its scope');
  assert.equal(mixed.admin, 'worktree-stale', 'the set without a scope reads the whole working tree');
  assert.deepEqual(mixed.warnings, [
    `flowtrace: facts for admin predate 1 uncommitted change in the working tree (extracted at ${sha}, still HEAD) — not stale, gates nothing`,
  ]);

  // The mixed working tree takes one scoped read and one whole-worktree read.
  const counter = wrappedGit(t);
  const result = cli(dir, ['scope', '--area', AREA, '--json'], counter.env);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(counter.calls().filter((line) => line.includes('status')).sort(), [
    '--literal-pathspecs status --porcelain -z --no-renames --untracked-files=all -- journeys shop',
    'status --porcelain',
  ]);

  write(dir, 'shop/src/app.ts', `${SHOP_ROUTE}// edited\n`);
  const both = freshness(dir);
  assert.equal(both.shop, 'worktree-stale');
  assert.equal(both.admin, 'worktree-stale');
  assert.deepEqual(both.warnings, [
    `flowtrace: facts for admin predate 2 uncommitted changes in the working tree (extracted at ${sha}, still HEAD) — not stale, gates nothing`,
    `flowtrace: facts for shop predate 1 uncommitted change in the working tree (extracted at ${sha}, still HEAD) — not stale, gates nothing`,
  ]);

  // Stamped dirty under the earlier rule: matching while the whole tree has not moved.
  asLegacy(dir, 'shop', { dirtyDigest: wholeTreeDigest(dir) });
  assert.equal(freshness(dir).shop, 'matching');
  write(dir, 'notes/third.md', 'x\n');
  assert.equal(freshness(dir).shop, 'worktree-stale', 'a change anywhere moves a whole-worktree digest');

  // A set with no digest at all was dirty at extraction: the earlier rule reads it as behind HEAD.
  const target = join(dir, 'out', 'facts', 'admin.json');
  const { dirtyDigest, ...noDigest } = JSON.parse(readFileSync(target, 'utf8'));
  writeFileSync(target, JSON.stringify({ ...noDigest, dirty: true }));
  const oldest = freshness(dir);
  assert.equal(oldest.admin, 'head-stale');
  assert.ok(oldest.warnings.includes(`flowtrace: facts for admin are stale (extracted at ${sha}, HEAD ${sha}; 3 changed files) — run flowtrace extract --repo admin`));

});

test('Scoped freshness AC-9: one discovery for each root, one HEAD read and one status read for each working tree', async (t) => {
  await t.test('roots of one working tree, across extract and the query verbs', () => {
    const dir = monorepo(t);
    const stamping = wrappedGit(t);
    extract(dir, stamping.env);
    const stamped = stamping.calls();
    assert.equal(stamped.filter((line) => line === DISCOVERY).length, 2, `extract: one discovery for each root: ${stamped.join(' | ')}`);
    assert.equal(stamped.filter((line) => line === 'rev-parse HEAD').length, 1, `extract: one HEAD read: ${stamped.join(' | ')}`);
    assert.deepEqual(stamped.filter((line) => line.includes('status')), [
      '--literal-pathspecs status --porcelain -z --no-renames --untracked-files=all -- admin journeys shop',
    ], 'extract: one status read over both scopes');
    write(dir, 'shop/src/app.ts', `${SHOP_ROUTE}// dirty\n`);
    for (const args of [
      ['scope', '--area', AREA, '--json'],
      ['cover', '--area', AREA, '--json'],
      ['trace', 'GET shop/v1/items', '--json'],
      ['affected', '--area', AREA, '--json'],
    ]) {
      const counter = wrappedGit(t);
      const result = cli(dir, args, counter.env);
      assert.ok(result.status !== null, `${args[0]} ran`);
      const calls = counter.calls();
      assert.ok(calls.filter((line) => line === DISCOVERY).length <= 2, `${args[0]}: at most one discovery for each of the two roots`);
      assert.ok(calls.filter((line) => line === 'rev-parse HEAD').length <= 1, `${args[0]}: one HEAD read: ${calls.join(' | ')}`);
      assert.ok(calls.filter((line) => line.startsWith('--literal-pathspecs status')).length <= 1, `${args[0]}: one status read: ${calls.join(' | ')}`);
      assert.equal(calls.filter((line) => line === 'status --porcelain').length, 0, `${args[0]}: no whole-worktree read for scoped sets`);
      assert.equal(calls.filter((line) => line.startsWith('ls-files') && !line.includes('--others')).length, 0, `${args[0]}: no ls-files`);
    }
  });

  await t.test('independent, linked and nested working trees are each read once', () => {
    const top = tempDir(t);
    const first = join(top, 'first');
    const second = join(top, 'second');
    for (const dir of [first, second]) {
      write(dir, 'app/src/app.ts', 'export const a = 1;\n');
      git(dir, 'init', '-q');
      save(dir, 'fixture');
    }
    const linked = join(top, 'linked');
    git(first, 'worktree', 'add', '-q', '--detach', linked);
    const nested = join(first, 'inner');
    write(nested, 'src/app.ts', 'export const inner = 1;\n');
    git(nested, 'init', '-q');
    save(nested, 'inner');
    write(first, '.gitignore', 'inner/\nout/\n');
    save(first, 'ignore the nested repository');
    git(linked, 'checkout', '-q', '--detach', git(first, 'rev-parse', 'HEAD').trim());
    writeFileSync(join(top, CONFIG), JSON.stringify({
      out: 'out',
      repos: [
        { id: 'first', kind: 'web', root: 'first/app' },
        { id: 'firstb', kind: 'web', root: 'first/app/src' },
        { id: 'second', kind: 'web', root: 'second/app' },
        { id: 'linked', kind: 'web', root: 'linked/app' },
        { id: 'inner', kind: 'web', root: 'first/inner' },
      ],
    }));
    write(top, AREA, 'GET a/v1/b\n');
    extract(top);
    const scopes = Object.fromEntries(setsOf(top).map((set) => [set.repo, set.dirtyScope]));
    assert.deepEqual(scopes, { first: ['app'], firstb: ['app/src'], inner: ['.'], linked: ['app'], second: ['app'] });

    const counter = wrappedGit(t);
    const result = cli(top, ['scope', '--area', AREA, '--json'], counter.env);
    assert.equal(result.status, 0, result.stderr);
    const calls = counter.calls();
    assert.equal(calls.filter((line) => line === DISCOVERY).length, 5, 'one discovery for each root');
    assert.equal(calls.filter((line) => line === 'rev-parse HEAD').length, 4, 'one HEAD read for each of the four working trees');
    assert.equal(calls.filter((line) => line.startsWith('--literal-pathspecs status')).length, 4, 'one status read for each working tree');
    const report = JSON.parse(result.stdout);
    assert.ok(report.freshness.sets.every((entry) => entry.freshness === 'matching'), JSON.stringify(report.freshness));
  });

  await t.test('the digest of a root does not depend on the other roots read with it', () => {
    const dir = monorepo(t);
    write(dir, 'shop/src/new.ts', 'export const fresh = 1;\n');
    write(dir, 'admin/src/new.ts', 'export const fresh = 2;\n');
    extract(dir, {}, ['--repo', 'shop']);
    const alone = header(dir, 'shop').dirtyDigest;
    extract(dir);
    assert.equal(header(dir, 'shop').dirtyDigest, alone);
    assert.notEqual(alone, CLEAN_DIGEST);
    const shopOnly = setsOf(dir).filter((set) => set.repo === 'shop');
    assert.equal(freshness(dir, shopOnly).shop, 'matching');
    assert.equal(freshness(dir).shop, 'matching');
  });
});

const SCOPED_STATUS = '--literal-pathspecs status --porcelain -z --no-renames --untracked-files=all --';
const isScopedStatus = (line) => line.startsWith('--literal-pathspecs status ');
const isLegacyStatus = (line) => line === 'status --porcelain';
const FAIL_LEGACY = "'status --porcelain'";
const FAIL_SCOPED = "'--literal-pathspecs status '*";
const FIELD_SIZES = [2, 8];
// Which roots keep a fact set without `dirtyScope`: every root, none, or every other one.
const FIELD_MODES = { 'legacy only': () => true, 'scoped only': () => false, mixed: (index) => index % 2 === 1 };
const plural = (count, one, many) => (count === 1 ? one : many);

/**
 * One working tree with `count` roots. `r1` serves the area's route. `r1` and `r2` both name
 * `../shared` as their Cypress folder, so two scopes share a path; every other scope is its own root.
 */
function fieldTree(t, count) {
  const dir = tempDir(t);
  write(dir, '.gitignore', 'out/\n*.baseline.json\n');
  write(dir, 'r1/src/app.ts', SHOP_ROUTE);
  for (let index = 2; index <= count; index += 1) write(dir, `r${index}/src/app.ts`, `export const r${index} = ${index};\n`);
  write(dir, 'shared/visit.cy.ts', "cy.visit('/shared');\n");
  write(dir, 'notes/readme.md', 'notes\n');
  write(dir, AREA, 'GET shop/v1/items\n');
  const repos = [];
  for (let index = 1; index <= count; index += 1) {
    repos.push({
      id: `r${index}`, kind: 'web', root: `r${index}`,
      ...(index <= 2 ? { cypressSubpath: '../shared' } : {}),
      ...(index === 3 ? { srcSubpath: 'src' } : {}),
    });
  }
  writeFileSync(join(dir, CONFIG), JSON.stringify({ out: 'out', repos }, null, 2));
  git(dir, 'init', '-q');
  save(dir, 'fixture');
  return dir;
}

/** The fact files of `fieldTree`, with the roots `mode` names rewritten as sets without `dirtyScope`. */
function field(t, count, mode, { dirty = false } = {}) {
  const dir = fieldTree(t, count);
  if (dirty) {
    write(dir, 'r1/src/pre.ts', 'export const pre = 1;\n');
    write(dir, 'notes/pre.md', 'pre\n');
  }
  extract(dir);
  for (let index = 1; index <= count; index += 1) {
    if (FIELD_MODES[mode](index)) asLegacy(dir, `r${index}`, dirty ? { dirtyDigest: wholeTreeDigest(dir) } : {});
  }
  return dir;
}

function scopedEntriesOf(dir, scope) {
  return git(dir, '--literal-pathspecs', 'status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', '--', ...scope).split('\0').filter(Boolean);
}

/** The digest the scoped rule gives a scope, from a direct read of its paths. */
function scopedDigestOf(dir, scope) {
  return createHash('sha1').update(scopedEntriesOf(dir, scope).sort().join('\0')).digest('hex');
}

const wholeTreeLines = (dir) => git(dir, 'status', '--porcelain').trim().split('\n').filter((line) => line.length > 0).length;

function factFilesDigest(dir) {
  const folder = join(dir, 'out', 'facts');
  return createHash('sha256').update(Buffer.concat(readdirSync(folder).sort().map((name) => readFileSync(join(folder, name))))).digest('hex');
}

const statusWord = (line) => line.split(' ').includes('status');

/** Edits inside the scope of `r2`, inside the folder `r1` and `r2` share, and in no scope. */
function editField(dir) {
  write(dir, 'r2/src/new.ts', 'export const fresh = 1;\n');
  write(dir, 'shared/extra.cy.ts', "cy.visit('/shared/extra');\n");
  write(dir, 'notes/readme.md', 'edited\n');
}

test('Scoped freshness AC-9: read counts at 2 and 8 roots', async (t) => {
  const verbs = [
    ['scope', '--area', AREA, '--json'],
    ['cover', '--area', AREA, '--json'],
    ['trace', 'GET shop/v1/items', '--json'],
    ['check', '--area', AREA, '--json'],
    ['affected', '--area', AREA, '--json'],
  ];
  for (const count of FIELD_SIZES) {
    for (const mode of Object.keys(FIELD_MODES)) {
      await t.test(`${count} roots, ${mode} facts`, (st) => {
        const dir = field(st, count, mode, { dirty: true });
        const sets = setsOf(dir);
        const scoped = sets.filter((set) => set.dirtyScope);
        const legacyIds = sets.filter((set) => !set.dirtyScope).map((set) => set.repo);
        assert.equal(scoped.length + legacyIds.length, count);
        assert.equal(legacyIds.length, { 'legacy only': count, 'scoped only': 0, mixed: count / 2 }[mode]);
        const union = [...new Set(scoped.flatMap((set) => set.dirtyScope))].sort();
        for (const set of scoped) assert.equal(set.dirtyDigest, scopedDigestOf(dir, set.dirtyScope), `${set.repo}: the stored digest is the digest of a direct read of its scope`);
        for (const id of legacyIds) assert.equal(header(dir, id).dirtyDigest, wholeTreeDigest(dir), `${id}: the stored digest is the whole-worktree digest`);
        const expectedStatus = [
          ...(legacyIds.length > 0 ? ['status --porcelain'] : []),
          ...(scoped.length > 0 ? [`${SCOPED_STATUS} ${union.join(' ')}`] : []),
        ].sort();
        // The edits reach the scopes of r1 (through the shared folder) and r2; a set without a scope sees every edit.
        const edited = (id) => (legacyIds.includes(id) || id === 'r1' || id === 'r2' ? 'worktree-stale' : 'matching');
        const states = [
          ['as extracted', () => {}, () => 'matching'],
          ['edited inside and outside the scopes', () => editField(dir), edited],
        ];
        for (const [state, change, expectedFreshness] of states) {
          change();
          for (const args of verbs) {
            const label = `${count} roots, ${mode}, ${state}, ${args[0]}`;
            const counter = wrappedGit(st);
            const result = cli(dir, args, counter.env);
            const control = cli(dir, args);
            assert.deepEqual({ status: result.status, stdout: result.stdout, stderr: result.stderr }, { status: control.status, stdout: control.stdout, stderr: control.stderr }, `${label}: the wrapped run gives the output of an unwrapped run`);
            const calls = counter.calls();
            assert.equal(calls.filter((line) => line === 'rev-parse HEAD').length, 1, `${label}: one HEAD read: ${calls.join(' | ')}`);
            assert.ok(calls.filter((line) => line === DISCOVERY).length <= count, `${label}: at most one discovery for each root`);
            assert.deepEqual(calls.filter(statusWord).sort(), expectedStatus, `${label}: the status reads`);
            assert.equal(calls.filter((line) => line.startsWith('ls-files') && !line.includes('--others')).length, 0, `${label}: no ls-files for freshness`);
          }
          const read = JSON.parse(cli(dir, verbs[0]).stdout);
          assert.deepEqual(read.freshness.sets, sets.map((set) => ({ repo: set.repo, freshness: expectedFreshness(set.repo) })), `${count} roots, ${mode}, ${state}: the freshness of each set`);
        }
      });
    }
  }
});

test('Scoped freshness AC-9: separate status failures', async (t) => {
  for (const count of FIELD_SIZES) {
    await t.test(`${count} roots in one working tree, one status read refused at a time`, (st) => {
      const dir = field(st, count, 'mixed');
      assert.equal(cli(dir, ['check', '--area', AREA, '--write-baseline']).status, 0);
      const sets = setsOf(dir);
      const sha = sets[0].headSha.slice(0, 7);
      let edited = false;
      const stages = [
        { label: 'unchanged HEAD, tree as extracted', moved: false, edited: false },
        { label: 'unchanged HEAD, tree edited', moved: false, edited: true },
        { label: 'moved HEAD, tree edited', moved: true, edited: true },
      ];
      for (const stage of stages) {
        if (stage.edited && !edited) {
          editField(dir);
          edited = true;
        }
        if (stage.moved) git(dir, 'commit', '--allow-empty', '-q', '-m', 'move HEAD');
        const head = git(dir, 'rev-parse', 'HEAD').trim().slice(0, 7);
        const before = factFilesDigest(dir);
        for (const failing of ['legacy', 'scoped']) {
          const label = `${count} roots, ${stage.label}, ${failing} status refused`;
          const failsSet = (set) => (failing === 'legacy') === !set.dirtyScope;
          const freshnessOf = (set) => {
            if (stage.moved) return 'head-stale';
            if (failsSet(set)) return 'not-observed';
            if (!set.dirtyScope) return stage.edited ? 'worktree-stale' : 'matching';
            return scopedEntriesOf(dir, set.dirtyScope).length > 0 ? 'worktree-stale' : 'matching';
          };
          const messageOf = (set) => {
            const state = freshnessOf(set);
            if (state === 'worktree-stale') {
              const changed = set.dirtyScope ? scopedEntriesOf(dir, set.dirtyScope).length : wholeTreeLines(dir);
              return `flowtrace: facts for ${set.repo} predate ${changed} uncommitted ${plural(changed, 'change', 'changes')} in the working tree (extracted at ${sha}, still HEAD) — not stale, gates nothing`;
            }
            if (state === 'head-stale') {
              const changed = failsSet(set) ? 0 : set.dirtyScope ? scopedEntriesOf(dir, set.dirtyScope).length : wholeTreeLines(dir);
              return `flowtrace: facts for ${set.repo} are stale (extracted at ${sha}, HEAD ${head}; ${changed} changed ${plural(changed, 'file', 'files')}) — run flowtrace extract --repo ${set.repo}`;
            }
            return null;
          };
          const expectedFreshness = sets.map((set) => ({ repo: set.repo, freshness: freshnessOf(set) }));
          const expectedWarnings = sets.map(messageOf).filter(Boolean);
          const gated = stage.moved || expectedFreshness.some((entry) => entry.freshness === 'worktree-stale');
          const refused = () => wrappedGit(st, { failArgv: failing === 'legacy' ? FAIL_LEGACY : FAIL_SCOPED });
          const reads = (counter, verb) => {
            const calls = counter.calls();
            assert.equal(calls.filter(isLegacyStatus).length, 1, `${label}, ${verb}: one whole-worktree status read: ${calls.join(' | ')}`);
            assert.equal(calls.filter(isScopedStatus).length, 1, `${label}, ${verb}: one scoped status read: ${calls.join(' | ')}`);
            assert.equal(calls.filter((line) => line === 'rev-parse HEAD').length, 1, `${label}, ${verb}: one HEAD read`);
          };

          const scopeCounter = refused();
          const scope = cli(dir, ['scope', '--area', AREA, '--json'], scopeCounter.env);
          assert.equal(scope.status, 0, scope.stderr);
          assert.deepEqual(JSON.parse(scope.stdout).freshness.sets, expectedFreshness, `${label}: the freshness of each set`);
          assert.deepEqual(scope.stderr.split('\n').filter((line) => line.startsWith('flowtrace: facts for')), expectedWarnings, `${label}: the warnings`);
          reads(scopeCounter, 'scope');

          const checkCounter = refused();
          const checked = cli(dir, ['check', '--area', AREA, '--json'], checkCounter.env);
          assert.equal(checked.status, gated ? 4 : 0, `${label}: the check gate: ${checked.stdout}${checked.stderr}`);
          assert.deepEqual(JSON.parse(checked.stdout).stale, expectedWarnings, `${label}: the stale lines of check`);
          reads(checkCounter, 'check');

          const affectedCounter = refused();
          const affected = cli(dir, ['affected', '--area', AREA, '--json'], affectedCounter.env);
          const doc = JSON.parse(affected.stdout);
          assert.equal(affected.status, stage.moved ? 4 : 3, `${label}: affected exit: ${affected.stderr}`);
          assert.deepEqual(doc.stale.map((entry) => entry.message), expectedWarnings, `${label}: the stale entries of affected`);
          assert.deepEqual(doc.fallbacks.filter((entry) => entry.rung === 'stale-index').map((entry) => entry.reason), stage.moved ? expectedWarnings : [], `${label}: the stale-index fallbacks`);
          reads(affectedCounter, 'affected');
          assert.equal(factFilesDigest(dir), before, `${label}: the fact files are untouched`);
        }
      }
    });
  }
});

test('Scoped freshness AC-9: clean tracked sibling', (t) => {
  const dir = tempDir(t);
  write(dir, 'seed.txt', 'seed\n');
  git(dir, 'init', '-q');
  save(dir, 'seed');
  write(dir, 'd/u', 'untracked\n');
  const bytes = (...args) => execFileSync('git', args, { cwd: dir, env: { ...process.env, ...FIXTURE_ENV } });
  const detailed = () => bytes('status', '--porcelain=v2', '-z', '--untracked-files=all');
  const legacy = () => bytes('status', '--porcelain');
  const scoped = () => bytes('--literal-pathspecs', 'status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', '--', 'd');

  const aloneDetailed = detailed();
  const aloneLegacy = legacy();
  assert.deepEqual(aloneDetailed, Buffer.from('? d/u\0'));
  assert.deepEqual(aloneLegacy, Buffer.from('?? d/\n'), 'a wholly untracked directory is one line');

  write(dir, 'd/t', 'tracked\n');
  git(dir, 'add', 'd/t');
  git(dir, 'commit', '-q', '-m', 'track a sibling');
  assert.deepEqual(detailed(), aloneDetailed, 'the detailed stream does not see the tracked sibling');
  assert.deepEqual(legacy(), Buffer.from('?? d/u\n'), 'with a clean tracked sibling the line names the file');
  assert.notDeepEqual(legacy(), aloneLegacy);
  assert.deepEqual(scoped(), Buffer.from('?? d/u\0'));
  assert.equal(scopedDigestOf(dir, ['d']), createHash('sha1').update('?? d/u').digest('hex'));
});

test('Scoped freshness AC-10: the freshness reads start no ls-files, and extraction and HEAD checks keep their values', (t) => {
  const dir = monorepo(t);
  const counter = wrappedGit(t);
  extract(dir, counter.env);
  const extractCalls = counter.calls();
  assert.equal(header(dir, 'shop').fileCount, git(join(dir, 'shop'), 'ls-files').trim().split('\n').length, 'fileCount counts the tracked files under the root');
  assert.equal(header(dir, 'admin').fileCount, 1);
  assert.equal(extractCalls.filter((line) => line === 'ls-files').length, 2, 'extraction counts the files of each root');

  for (const args of [['scope', '--area', AREA, '--json'], ['cover', '--area', AREA, '--json'], ['trace', 'GET shop/v1/items', '--json']]) {
    counter.reset();
    cli(dir, args, counter.env);
    assert.deepEqual(counter.calls().filter((line) => line.startsWith('ls-files')), [], `${args[0]} starts no ls-files`);
  }

  // A new commit moves HEAD: head-stale, with the text of the earlier rule.
  const sha = header(dir, 'shop').headSha.slice(0, 7);
  write(dir, 'notes/readme.md', 'committed\n');
  save(dir, 'move HEAD');
  const head = git(dir, 'rev-parse', 'HEAD').trim().slice(0, 7);
  const moved = freshness(dir);
  assert.equal(moved.shop, 'head-stale');
  assert.equal(moved.admin, 'head-stale');
  assert.deepEqual(moved.warnings, [
    `flowtrace: facts for admin are stale (extracted at ${sha}, HEAD ${head}; 0 changed files) — run flowtrace extract --repo admin`,
    `flowtrace: facts for shop are stale (extracted at ${sha}, HEAD ${head}; 0 changed files) — run flowtrace extract --repo shop`,
  ]);

  // `affected` keeps its own diff and path reads, and its attribution.
  extract(dir);
  write(dir, 'shop/src/app.ts', `${SHOP_ROUTE}// touched\n`);
  write(dir, 'admin/src/extra.ts', 'export const extra = 1;\n');
  counter.reset();
  const result = cli(dir, ['affected', '--area', AREA, '--json'], counter.env);
  // No configured repository serves a route of the area, so affected selects nothing.
  assert.equal(result.status, 3, result.stderr);
  const doc = JSON.parse(result.stdout);
  assert.equal(doc.exit, 3);
  const changed = doc.changed.files.map((file) => `${file.repo}:${file.path}:${file.kind}`).sort();
  assert.deepEqual(changed, ['admin:src/extra.ts:source', 'shop:src/app.ts:source']);
  // Each set counts only the changes inside its own scope.
  assert.deepEqual(doc.stale.map((entry) => entry.message), [
    `flowtrace: facts for admin predate 1 uncommitted change in the working tree (extracted at ${head}, still HEAD) — not stale, gates nothing`,
    `flowtrace: facts for shop predate 1 uncommitted change in the working tree (extracted at ${head}, still HEAD) — not stale, gates nothing`,
  ]);
  const calls = counter.calls();
  assert.ok(calls.some((line) => line.startsWith('diff ')), calls.join(' | '));
  assert.ok(calls.some((line) => line.startsWith('ls-files --others')), 'the untracked path read stays');

  // Sets without the scope give the answer of the earlier rule: the whole working tree counts.
  write(dir, 'notes/readme.md', 'outside every scope\n');
  asLegacy(dir, 'admin');
  asLegacy(dir, 'shop');
  const legacy = cli(dir, ['affected', '--area', AREA, '--json']);
  assert.equal(legacy.status, 3, legacy.stderr);
  const legacyDoc = JSON.parse(legacy.stdout);
  const legacyChanged = legacyDoc.changed.files.map((file) => `${file.repo}:${file.path}:${file.kind}`).sort();
  assert.deepEqual(legacyChanged, ['admin:src/extra.ts:source', 'null:notes/readme.md:unmapped', 'shop:src/app.ts:source']);
  assert.deepEqual(legacyDoc.stale, [
    { message: `flowtrace: facts for admin predate 3 uncommitted changes in the working tree (extracted at ${head}, still HEAD) — not stale, gates nothing`, kind: 'worktree' },
    { message: `flowtrace: facts for shop predate 3 uncommitted changes in the working tree (extracted at ${head}, still HEAD) — not stale, gates nothing`, kind: 'worktree' },
  ]);
  assert.equal(legacy.stderr, legacyDoc.stale.map((entry) => `${entry.message}\n`).join(''));
});

test('Scoped freshness AC-11: each git state inside the scope moves the digest, and a read git cannot make is never a clean tree', async (t) => {
  await t.test('changed paths and file names', () => {
    const dir = monorepo(t);
    write(dir, 'shop/src/old name.ts', 'export const old = 1;\n');
    write(dir, 'shop/src/gone.ts', 'export const gone = 1;\n');
    save(dir, 'more files');
    extract(dir);
    const clean = header(dir, 'shop').dirtyDigest;
    assert.equal(clean, CLEAN_DIGEST);
    const digests = new Set([clean]);
    const step = (label, change) => {
      change();
      extract(dir);
      const digest = header(dir, 'shop').dirtyDigest;
      assert.ok(!digests.has(digest), `${label} moves the digest`);
      digests.add(digest);
    };
    step('an unstaged edit', () => write(dir, 'shop/src/app.ts', `${SHOP_ROUTE}// a\n`));
    step('a staged edit', () => git(dir, 'add', 'shop/src/app.ts'));
    step('an untracked file', () => write(dir, 'shop/src/new.ts', 'x\n'));
    step('a rename', () => git(dir, 'mv', 'shop/src/old name.ts', 'shop/src/new name.ts'));
    step('a deletion', () => unlinkSync(join(dir, 'shop/src/gone.ts')));
    step('a name with quotes', () => write(dir, 'shop/src/say "hi".ts', 'x\n'));
    step('a name with non-ASCII bytes', () => write(dir, 'shop/src/zażółć.ts', 'x\n'));
    step('a change in the folder outside the root', () => write(dir, 'journeys/more.cy.ts', 'x\n'));
    const before = header(dir, 'shop').dirtyDigest;
    write(dir, 'notes/elsewhere.md', 'x\n');
    extract(dir);
    assert.equal(header(dir, 'shop').dirtyDigest, before, 'a change outside the scope leaves the digest');
    assert.equal(freshness(dir).shop, 'matching');
  });

  await t.test('detached and unborn HEAD', () => {
    const dir = monorepo(t);
    git(dir, 'checkout', '-q', '--detach');
    extract(dir);
    assert.equal(header(dir, 'shop').headSha, git(dir, 'rev-parse', 'HEAD').trim());
    assert.equal(freshness(dir).shop, 'matching');

    const unborn = tempDir(t);
    write(unborn, 'shop/src/app.ts', SHOP_ROUTE);
    writeFileSync(join(unborn, CONFIG), JSON.stringify({ out: 'out', repos: [{ id: 'shop', kind: 'web', root: 'shop' }] }));
    git(unborn, 'init', '-q');
    extract(unborn);
    const stamp = header(unborn, 'shop');
    for (const field of ['headSha', 'dirty', 'dirtyDigest', 'dirtyScope', 'fileCount']) assert.equal(stamp[field], undefined, `an unborn HEAD stamps no ${field}`);
    assert.equal(freshness(unborn).shop, 'no-witness');
  });

  await t.test('a nested repository and a submodule inside the scope', () => {
    const dir = monorepo(t);
    const library = tempDir(t);
    write(library, 'lib.ts', 'export const lib = 1;\n');
    git(library, 'init', '-q');
    save(library, 'library');
    git(dir, 'submodule', 'add', '-q', library, 'shop/vendor');
    save(dir, 'add the submodule');
    write(dir, 'shop/nested/src/x.ts', 'export const x = 1;\n');
    git(join(dir, 'shop/nested'), 'init', '-q');
    save(join(dir, 'shop/nested'), 'nested');
    extract(dir);
    const first = header(dir, 'shop').dirtyDigest;
    write(dir, 'shop/vendor/lib.ts', 'export const lib = 2;\n');
    extract(dir);
    const second = header(dir, 'shop').dirtyDigest;
    assert.notEqual(second, first, 'a changed submodule moves the digest through its status line');
    write(dir, 'shop/nested/src/x.ts', 'export const x = 2;\n');
    save(join(dir, 'shop/nested'), 'nested again');
    extract(dir);
    assert.equal(freshness(dir).shop, 'matching');
  });

  await t.test('no repository, no git and a failed status read', () => {
    const plain = tempDir(t);
    write(plain, 'shop/src/app.ts', SHOP_ROUTE);
    writeFileSync(join(plain, CONFIG), JSON.stringify({ out: 'out', repos: [{ id: 'shop', kind: 'web', root: 'shop' }] }));
    extract(plain);
    assert.equal(header(plain, 'shop').headSha, undefined, 'no repository, no stamp');

    const dir = monorepo(t);
    extract(dir);
    const noGit = tempDir(t);
    const result = spawnSync(process.execPath, [CLI, 'scope', '--area', AREA, '--json', '--config', CONFIG], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: noGit },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(JSON.parse(result.stdout).freshness.sets.every((entry) => entry.freshness === 'not-observed'), 'no git on PATH observes nothing');

    const failing = wrappedGit(t, { fail: 'status' });
    const refused = cli(dir, ['scope', '--area', AREA, '--json'], failing.env);
    assert.equal(refused.status, 0, refused.stderr);
    assert.ok(JSON.parse(refused.stdout).freshness.sets.every((entry) => entry.freshness === 'not-observed'), 'a failed status read is not a clean tree');
    asLegacy(dir, 'shop');
    const legacy = cli(dir, ['scope', '--area', AREA, '--json'], failing.env);
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.ok(JSON.parse(legacy.stdout).freshness.sets.every((entry) => entry.freshness === 'not-observed'), 'nor for a set without the scope');
    extract(dir, failing.env);
    assert.equal(header(dir, 'shop').headSha, undefined, 'a failed status read stamps nothing');
  });

  await t.test('a moved HEAD is head-stale also when the status read fails', () => {
    const dir = monorepo(t);
    extract(dir);
    asLegacy(dir, 'admin');
    const sha = header(dir, 'shop').headSha.slice(0, 7);
    write(dir, 'notes/readme.md', 'committed\n');
    save(dir, 'move HEAD');
    const head = git(dir, 'rev-parse', 'HEAD').trim().slice(0, 7);
    const failing = wrappedGit(t, { fail: 'status' });
    const warnings = ['admin', 'shop'].map((repo) =>
      `flowtrace: facts for ${repo} are stale (extracted at ${sha}, HEAD ${head}; 0 changed files) — run flowtrace extract --repo ${repo}`);

    const scoped = cli(dir, ['scope', '--area', AREA, '--json'], failing.env);
    assert.equal(scoped.status, 0, scoped.stderr);
    assert.deepEqual(JSON.parse(scoped.stdout).freshness.sets, [
      { repo: 'admin', freshness: 'head-stale' },
      { repo: 'shop', freshness: 'head-stale' },
    ]);
    for (const warning of warnings) assert.ok(scoped.stderr.includes(warning), scoped.stderr);

    const checked = cli(dir, ['check', '--area', AREA, '--json'], failing.env);
    assert.equal(checked.status, 4, `check refuses facts behind HEAD: ${checked.stderr}`);
  });

  await t.test('a failed status read at the same HEAD observes nothing for a set stamped dirty without the scope', () => {
    const dir = monorepo(t);
    write(dir, 'notes/readme.md', 'changed before extract\n');
    extract(dir);
    for (const repo of ['admin', 'shop']) {
      asLegacy(dir, repo, { dirtyDigest: wholeTreeDigest(dir) });
      const target = join(dir, 'out', 'facts', `${repo}.json`);
      writeFileSync(target, JSON.stringify({ ...JSON.parse(readFileSync(target, 'utf8')), dirty: true }, null, 2));
    }

    // A readable status matches the stored whole-tree digest; the base compared a failed read
    // as an empty status, which differs from a nonempty digest, so it warned and check refused.
    const read = cli(dir, ['scope', '--area', AREA, '--json']);
    assert.ok(JSON.parse(read.stdout).freshness.sets.every((entry) => entry.freshness === 'matching'), read.stdout);
    const baseline = cli(dir, ['check', '--area', AREA, '--write-baseline']);
    assert.equal(baseline.status, 0, baseline.stderr);

    const failing = wrappedGit(t, { fail: 'status' });
    const refused = cli(dir, ['scope', '--area', AREA, '--json'], failing.env);
    assert.equal(refused.status, 0, refused.stderr);
    assert.deepEqual(JSON.parse(refused.stdout).freshness.sets, [
      { repo: 'admin', freshness: 'not-observed' },
      { repo: 'shop', freshness: 'not-observed' },
    ]);
    assert.doesNotMatch(refused.stderr, /are stale/);
    const checked = cli(dir, ['check', '--area', AREA, '--json'], failing.env);
    assert.equal(checked.status, 0, `nothing observed refuses no check: ${checked.stdout}${checked.stderr}`);
    assert.doesNotMatch(checked.stderr, /are stale/);
  });
});

test('Scoped freshness AC-12: the scope is part of the fact set identity, the snapshot and the edge export', (t) => {
  const dir = monorepo(t);
  extract(dir);
  const joined = cli(dir, ['join', '--snapshot', 'out/snapshot.json', '--export-edges', 'out/edges.json']);
  assert.equal(joined.status, 0, joined.stderr);
  const text = (name) => readFileSync(join(dir, 'out', name), 'utf8');
  for (const name of ['snapshot.json', 'edges.json']) {
    assert.ok(text(name).includes('"dirtyScope"'), `${name} carries the scope`);
  }
  const shop = setsOf(dir).find((set) => set.repo === 'shop');
  assert.deepEqual(factSetIdentity(shop).dirtyScope, ['journeys', 'shop']);

  // A set without the scope keeps the identity bytes of the earlier field list.
  const { dirtyScope, ...legacy } = shop;
  const identity = JSON.stringify(factSetIdentity(legacy));
  const digest = createHash('sha1').update(JSON.stringify(legacy.facts)).digest('hex');
  assert.equal(identity, JSON.stringify({
    repo: 'shop',
    kind: 'web',
    generatedFrom: legacy.generatedFrom,
    headSha: legacy.headSha,
    dirty: false,
    dirtyDigest: CLEAN_DIGEST,
    fileCount: legacy.fileCount,
    digest,
  }));
});

const PINS = join(REPO_ROOT, 'selftest', 'corpus', 'scoped-freshness', 'expected');
const pinned = (name) => JSON.parse(readFileSync(join(PINS, `${name}.json`), 'utf8'));
const atRoot = (dir, value) => JSON.parse(JSON.stringify(value).split('<ROOT>').join(dir));
const stampOf = (dir) => Object.fromEntries(Object.entries(pinCases.factFiles(dir)).map(([name, { facts, ...header }]) => [name, header]));

function pinnedFixture(t, options) {
  const dir = pinCases.fixture(options);
  t.after(() => pinCases.remove(dir));
  return dir;
}

test('Scoped freshness AC-8: fact files of the base commit give its answers in every tree state', async (t) => {
  const failing = pinCases.failingStatusGit();
  t.after(() => pinCases.remove(failing.bin));
  for (const [extraction, prepare] of Object.entries(pinCases.EXTRACTIONS)) {
    const { facts, states } = pinned(extraction);
    for (const [state, change] of Object.entries(pinCases.STATES)) {
      await t.test(`${extraction} extraction, ${state}`, (st) => {
        const dir = pinnedFixture(st);
        prepare(dir);
        pinCases.placeFacts(dir, atRoot(dir, facts));
        change(dir);
        for (const run of states[state].runs) {
          assert.deepEqual({ args: run.args, ...pinCases.runVerb(CLI, dir, run.args) }, run, run.args.join(' '));
        }
        // A moved HEAD is behind a commit whatever the status read gives.
        for (const run of states[state].unreadable || []) {
          assert.deepEqual({ args: run.args, ...pinCases.runVerb(CLI, dir, run.args, { PATH: failing.PATH }) }, run, `${run.args.join(' ')}, status unreadable`);
        }
      });
    }
  }
});

test('Scoped freshness AC-10: extract stamps the HEAD, the file count and a clean tree as the base commit did', (t) => {
  const { stamps } = pinned('extract');
  for (const extraction of ['clean', 'dirty']) {
    const dir = pinnedFixture(t);
    pinCases.EXTRACTIONS[extraction](dir);
    assert.equal(pinCases.runVerb(CLI, dir, ['extract']).status, 0);
    const stamp = stampOf(dir);
    for (const [name, base] of Object.entries(atRoot(dir, stamps[extraction]))) {
      assert.equal(stamp[name].headSha, base.headSha, `${extraction} ${name} headSha`);
      assert.equal(stamp[name].fileCount, base.fileCount, `${extraction} ${name} fileCount`);
      if (extraction === 'clean') {
        assert.equal(stamp[name].dirty, base.dirty, `${name} dirty`);
        assert.equal(stamp[name].dirtyDigest, base.dirtyDigest, `${name} dirtyDigest`);
      }
    }
  }
});

test('Scoped freshness AC-11: an unborn HEAD and a folder outside git stamp what the base commit stamped', (t) => {
  const { stamps } = pinned('extract');
  for (const [label, options] of [['unborn', { unborn: true }], ['not a repository', { repository: false }]]) {
    const dir = pinnedFixture(t, options);
    assert.equal(pinCases.runVerb(CLI, dir, ['extract']).status, 0);
    assert.deepEqual(stampOf(dir), atRoot(dir, stamps[label]), label);
  }
});

test('Scoped freshness AC-12: fact files of the base commit keep the identities the base commit gave them', (t) => {
  const { identities } = pinned('extract');
  const { facts } = pinned('clean');
  const dir = pinnedFixture(t);
  pinCases.placeFacts(dir, atRoot(dir, facts));
  const result = pinCases.runVerb(CLI, dir, ['join', '--snapshot', 'out/snapshot.json']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'out', 'snapshot.json'), 'utf8')).factSets, identities);
});
