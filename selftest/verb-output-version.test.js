/**
 * `flowtrace --version` prints the package version from any folder, with no configuration
 * file, and the single-file bundle prints the same version with no `package.json` near it.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { bundle } from '../scripts/build-sea.mjs';
import { CORPUS, REPO_ROOT, runCli } from './helpers.js';

const VERSION = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version;

function scratch(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), `flowtrace-version-${prefix}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function manifestAtOrAbove(dir) {
  for (let current = dir; ; current = dirname(current)) {
    if (existsSync(join(current, 'package.json'))) return join(current, 'package.json');
    if (dirname(current) === current) return null;
  }
}

test('Verb output AC-16: --version prints the package version from a folder with no configuration', (t) => {
  const dir = scratch(t, 'bare');
  assert.equal(manifestAtOrAbove(dir), null, 'the scratch folder has no package.json in it or above it');
  const run = runCli(['--version'], { cwd: dir });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, `${VERSION}\n`);
  assert.equal(run.stderr, '');
});

test('Verb output AC-16: --version wins over a command and over --help, and a parse error before it exits 2', (t) => {
  const dir = scratch(t, 'order');
  for (const args of [['trace', '--version'], ['--help', '--version'], ['--version', '--help'], ['cover', '--version', '--no-such-flag']]) {
    const run = runCli(args, { cwd: dir });
    assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}`);
    assert.equal(run.stdout, `${VERSION}\n`, args.join(' '));
  }
  const early = runCli(['--no-such-flag', '--version'], { cwd: dir });
  assert.equal(early.status, 2);
  assert.equal(early.stdout, '');
  assert.match(early.stderr, /unknown option "--no-such-flag"/);
});

test('Verb output AC-16: --help lists --version', (t) => {
  const run = runCli(['--help'], { cwd: scratch(t, 'help') });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^ {2}--version {2,}\S/m);
});

test('Verb output AC-17: the single-file bundle prints the source version and writes it in generatedFrom', (t) => {
  const dir = scratch(t, 'bundle');
  assert.equal(manifestAtOrAbove(dir), null, 'the scratch folder has no package.json in it or above it');
  const out = join(dir, 'flowtrace.cjs');
  bundle(join(REPO_ROOT, 'bin', 'flowtrace.js'), out);

  const printed = spawnSync(process.execPath, [out, '--version'], { cwd: dir, encoding: 'utf8' });
  assert.equal(printed.status, 0, printed.stderr);
  assert.equal(printed.stdout, runCli(['--version'], { cwd: dir }).stdout);
  assert.equal(printed.stdout, `${VERSION}\n`);

  const checkout = join(dir, 'gizmo');
  cpSync(CORPUS, checkout, { recursive: true, filter: (source) => !source.split(/[\\/]/).includes('out') });
  const extracted = spawnSync(process.execPath, [out, 'extract', '--config', 'gizmo.config.json'], { cwd: checkout, encoding: 'utf8' });
  assert.equal(extracted.status, 0, extracted.stderr);
  const factsDir = join(checkout, 'out', 'facts');
  const sets = readdirSync(factsDir).map((name) => JSON.parse(readFileSync(join(factsDir, name), 'utf8')));
  assert.ok(sets.length > 0);
  for (const set of sets) assert.equal(set.generatedFrom, `flowtrace ${VERSION}`, set.repo);
});
