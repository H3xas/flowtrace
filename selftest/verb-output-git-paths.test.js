/**
 * `affected` and `split` read changed paths from git's NUL-separated output, so a path that
 * git would quote or split across lines is named byte for byte and attributes to its file.
 * The checkout sits one folder below the git top level, in a folder whose name starts with a
 * space, so every path git prints starts with a space as well.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { changedStats } from '../lib/split.js';
import { CORPUS, runCli } from './helpers.js';

const CONFIG = 'gizmo.config.json';
const CHECKOUT = ' spaced cfg';
const CONTROLLERS = 'src/Controllers';

const TRACKED = [
  { file: 'Zähler ünï.cs', action: 'umlaut' },
  { file: 'Say "hi".cs', action: 'quote' },
  { file: ' Lead.cs', action: 'lead' },
  { file: 'Tab\there.cs', action: 'tab' },
  { file: 'New\nline.cs', action: 'newline' },
];
const UNTRACKED = { file: 'Fresh ünï\t"new".cs', action: 'fresh' };
const MOVED = { from: 'Mover.cs', file: 'Moved "now" ü.cs', action: 'moved' };
const NOTES = 'notes.txt ';
// A fact `file` never holds a backslash, so a backslash path is a file no fact names.
const BACKSLASH = 'docs\\back\\slash.md';
const BACKSLASH_CONTROLLER = 'Back\\slash.cs';

let top;
let checkout;

function controller(action) {
  const name = `${action[0].toUpperCase()}${action.slice(1)}Controller`;
  return [
    'using Microsoft.AspNetCore.Mvc;',
    '',
    'namespace GizmoShop.Api.Controllers',
    '{',
    '    [ApiController]',
    '    [Route("odd/v1")]',
    `    public class ${name} : ControllerBase`,
    '    {',
    `        [HttpGet("${action}")]`,
    `        public IActionResult Get${name}()`,
    '        {',
    '            return Ok();',
    '        }',
    '    }',
    '}',
    '',
  ].join('\n');
}

function git(...args) {
  const run = spawnSync('git', args, { cwd: top, encoding: 'utf8' });
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout;
}

function backend(...parts) {
  return join(checkout, 'backend', ...parts);
}

function cli(args) {
  return runCli([...args, '--config', CONFIG], { cwd: checkout });
}

function extract() {
  const run = cli(['extract']);
  assert.equal(run.status, 0, run.stderr);
}

function affected(extra) {
  const run = cli(['affected', '--all-routes', '--json', ...extra]);
  const report = JSON.parse(run.stdout);
  // The corpus ships no code index, so some walks stop, and a stopped walk ends the run at
  // exit 4 with its own rung. Any other rung or reason would be a real widening.
  const stoppedOnly = report.incompleteWalk !== undefined && report.fallbacks.length === 0 && report.reasons.length === 0;
  assert.ok(
    run.status === 0 || (run.status === 4 && stoppedOnly),
    `affected ${extra.join(' ')}: exit ${run.status}, ${JSON.stringify(report.fallbacks)} ${JSON.stringify(report.reasons)}`,
  );
  return report;
}

const ODD_FILES = [...TRACKED.map((entry) => entry.file), UNTRACKED.file, MOVED.file];
const ODD_ROUTES = [...TRACKED, UNTRACKED, MOVED].map((entry) => `GET odd/v1/${entry.action}`);

function assertAttributed(report, label) {
  const files = report.changed.files.filter((file) => file.repo === 'api');
  const paths = files.map((file) => file.path);
  for (const file of ODD_FILES) {
    assert.ok(paths.includes(`${CONTROLLERS}/${file}`), `${label}: ${JSON.stringify(file)} attributes to the api root`);
  }
  assert.ok(paths.includes(NOTES), `${label}: a path that ends in a space keeps that space`);
  assert.ok(paths.includes(BACKSLASH), `${label}: a backslash stays in its path`);
  assert.ok(!paths.includes(`${CONTROLLERS}/${MOVED.from}`), `${label}: a rename names its new path`);
  assert.equal(report.changed.files.filter((file) => file.kind === 'unmapped').length, 0, `${label}: no path is unmapped`);
  const routes = report.routes.map((route) => route.key);
  for (const route of ODD_ROUTES) assert.ok(routes.includes(route), `${label}: ${route} is selected`);
}

before(() => {
  top = mkdtempSync(join(tmpdir(), 'flowtrace-git-paths-'));
  checkout = join(top, CHECKOUT);
  cpSync(CORPUS, checkout, { recursive: true, filter: (source) => !source.split(/[\\/]/).includes('out') });
  writeFileSync(join(top, '.gitignore'), 'out/\n');
  for (const entry of TRACKED) writeFileSync(backend(CONTROLLERS, entry.file), controller(entry.action));
  writeFileSync(backend(CONTROLLERS, MOVED.from), controller(MOVED.action));
  writeFileSync(backend(NOTES), 'first line\n');
  mkdirSync(backend('docs'));
  writeFileSync(backend(BACKSLASH), 'first line\n');
  git('init', '-q');
  git('config', 'user.email', 'selftest@example.invalid');
  git('config', 'user.name', 'flowtrace selftest');
  git('config', 'core.quotePath', 'true');
  git('add', '-A');
  git('commit', '-q', '-m', 'initial');

  for (const entry of TRACKED) {
    const path = backend(CONTROLLERS, entry.file);
    writeFileSync(path, `${readFileSync(path, 'utf8')}// touched\n`);
  }
  writeFileSync(backend(NOTES), 'first line\nsecond line\n');
  writeFileSync(backend(BACKSLASH), 'first line\nsecond line\n');
  writeFileSync(backend(CONTROLLERS, UNTRACKED.file), controller(UNTRACKED.action));
  renameSync(backend(CONTROLLERS, MOVED.from), backend(CONTROLLERS, MOVED.file));
  git('add', '--', `${CHECKOUT}/backend/${CONTROLLERS}/${MOVED.from}`, `${CHECKOUT}/backend/${CONTROLLERS}/${MOVED.file}`);
  extract();
});

after(() => {
  if (top) rmSync(top, { recursive: true, force: true });
});

test('Verb output AC-14: affected names every working-tree and untracked path byte for byte', () => {
  assertAttributed(affected([]), 'working tree');
});

test('Verb output AC-15: split rows key each path on its new name with counts and status', () => {
  const rows = changedStats(checkout, {});
  const byPath = new Map(rows.map((row) => [row.path, row]));
  const prefix = `${CHECKOUT}/backend/`;
  for (const entry of TRACKED) {
    const row = byPath.get(`${prefix}${CONTROLLERS}/${entry.file}`);
    assert.ok(row, `${JSON.stringify(entry.file)} has a row`);
    assert.deepEqual(row, { path: `${prefix}${CONTROLLERS}/${entry.file}`, added: 1, removed: 0, binary: false, status: 'M' });
  }
  for (const file of [NOTES, BACKSLASH]) {
    assert.deepEqual(byPath.get(`${prefix}${file}`), { path: `${prefix}${file}`, added: 1, removed: 0, binary: false, status: 'M' });
  }
  assert.deepEqual(byPath.get(`${prefix}${CONTROLLERS}/${MOVED.file}`), {
    path: `${prefix}${CONTROLLERS}/${MOVED.file}`,
    oldPath: `${prefix}${CONTROLLERS}/${MOVED.from}`,
    added: 0,
    removed: 0,
    binary: false,
    status: 'R',
  });
  assert.ok(!byPath.has(`${prefix}${CONTROLLERS}/${MOVED.from}`), 'the old name of a rename has no row of its own');
  const fresh = controller(UNTRACKED.action).split('\n').length - 1;
  assert.deepEqual(byPath.get(`${prefix}${CONTROLLERS}/${UNTRACKED.file}`), {
    path: `${prefix}${CONTROLLERS}/${UNTRACKED.file}`,
    added: fresh,
    removed: 0,
    binary: false,
    status: 'A',
  });
  assert.equal(rows.length, TRACKED.length + 4, 'one row for each changed path and nothing else');
});

test('Verb output AC-14: affected --staged and a --diff range name the same paths', () => {
  git('add', '-A');
  assertAttributed(affected(['--staged']), '--staged');
  git('commit', '-q', '-m', 'odd names');
  extract();
  assertAttributed(affected(['--diff', 'HEAD~1..HEAD']), '--diff HEAD~1..HEAD');

  const rows = changedStats(checkout, { diff: 'HEAD~1..HEAD' });
  const moved = rows.find((row) => row.status === 'R');
  assert.equal(moved.path, `${CHECKOUT}/backend/${CONTROLLERS}/${MOVED.file}`);
  assert.equal(moved.oldPath, `${CHECKOUT}/backend/${CONTROLLERS}/${MOVED.from}`);
  assert.equal(rows.find((row) => row.path.endsWith(UNTRACKED.file)).status, 'A');
});

test('Verb output AC-14: a changed controller whose name holds a backslash widens the answer under its own path', () => {
  writeFileSync(backend(CONTROLLERS, BACKSLASH_CONTROLLER), controller('backslash'));
  extract();
  const run = cli(['affected', '--all-routes', '--json']);
  assert.equal(run.status, 4, run.stderr);
  const reasons = JSON.parse(run.stdout).fallbacks.map((rung) => rung.reason);
  assert.ok(
    reasons.includes(`unindexed: ${CONTROLLERS}/${BACKSLASH_CONTROLLER} — a controller declaring no route fact`),
    JSON.stringify(reasons),
  );
});
