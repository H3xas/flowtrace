/**
 * `affected` and `split` read changed paths from git's NUL-separated output, so a path that
 * git would quote or split across lines is named byte for byte and attributes to its file.
 * The checkout sits one folder below the git top level, in a folder whose name starts with a
 * space, so every path git prints starts with a space as well.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';

import { classifyPath } from '../lib/affected.js';
import { changedStats, findTsconfig } from '../lib/split.js';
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
let outDir;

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

/** One `split --json` run of the real command line, with its script written outside every checkout. */
function splitRun(extra, { check = false } = {}) {
  const scriptPath = join(outDir, 'commit-slices.sh');
  const run = cli(['split', '--json', ...(check ? [] : ['--no-check']), '--out', scriptPath, ...extra]);
  assert.equal(run.status, 0, `split ${extra.join(' ')}: exit ${run.status}\n${run.stderr}`);
  const report = JSON.parse(run.stdout);
  return { report, rows: report.slices.flatMap((slice) => slice.files), scriptPath };
}

/** The rename keeps its source path in the row, and every changed path has a row of its own. */
function assertSplitRows(rows, label) {
  const prefix = `${CHECKOUT}/backend/${CONTROLLERS}/`;
  const moved = rows.find((row) => row.path === `${prefix}${MOVED.file}`);
  assert.ok(moved, `${label}: the renamed file has a row`);
  assert.equal(moved.status, 'R', `${label}: the rename keeps status R`);
  assert.equal(moved.oldPath, `${prefix}${MOVED.from}`, `${label}: the row names the file it was renamed from`);
  assert.deepEqual(rows.filter((row) => row.oldPath !== undefined).map((row) => row.path), [moved.path], `${label}: only the rename has an old path`);
  assert.ok(!rows.some((row) => row.path === `${prefix}${MOVED.from}`), `${label}: the old name has no row of its own`);
  for (const entry of TRACKED) {
    assert.ok(rows.some((row) => row.path === `${prefix}${entry.file}` && row.status === 'M'), `${label}: ${JSON.stringify(entry.file)} has a modified row`);
  }
  assert.ok(rows.some((row) => row.path === `${prefix}${UNTRACKED.file}` && row.status === 'A'), `${label}: the new file has an added row`);
  assert.ok(rows.some((row) => row.path === `${CHECKOUT}/backend/${BACKSLASH}`), `${label}: a backslash stays in its path`);
}

/**
 * The script runs from the top level of the checkout, where git names every path, and each of
 * its `git add` lines names one row. A dry run of those lines stages nothing and fails with
 * exit 128 for a path that does not resolve from the directory the script moved to.
 */
function assertStagesFromTop({ rows, scriptPath }, label) {
  const script = readFileSync(scriptPath, 'utf8');
  const move = script.split('\n').find((entry) => entry.startsWith('cd '));
  const where = spawnSync('bash', ['-c', `${move} && git rev-parse --show-prefix`], { encoding: 'utf8' });
  assert.equal(where.status, 0, `${label}: ${where.stderr}`);
  assert.equal(where.stdout, '\n', `${label}: the script moves to the top level of the checkout`);
  assert.equal(script.match(/^git add -- /gm).length, rows.length, `${label}: one git add line for each row`);
  const dryRun = join(outDir, 'dry-run.sh');
  writeFileSync(
    dryRun,
    script
      .split('\n')
      .filter((entry) => !entry.startsWith('git commit'))
      .join('\n')
      .replace(/^git add -- /gm, 'git add --dry-run -- '),
  );
  const run = spawnSync('bash', [dryRun], { encoding: 'utf8' });
  assert.equal(run.status, 0, `${label}: the staging lines run from the script directory\n${run.stderr}`);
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
  outDir = mkdtempSync(join(tmpdir(), 'flowtrace-git-paths-out-'));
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
  if (outDir) rmSync(outDir, { recursive: true, force: true });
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

test('Verb output AC-15: split --json keeps the old path of a rename and its script stages from the git top level', () => {
  const run = splitRun([]);
  assertSplitRows(run.rows, 'working tree');
  assertStagesFromTop(run, 'working tree');
  const checked = splitRun([], { check: true });
  assertSplitRows(checked.rows, 'working tree with checks');
  assertStagesFromTop(checked, 'working tree with checks');
  const specs = checked.report.slices.map((slice) => slice.check.specs.status);
  assert.ok(specs.includes('pass'), `the slice check attributes the nested paths: ${JSON.stringify(checked.report.slices.map((slice) => slice.check))}`);
});

// The staged and committed splits run here because this test is the one that stages and commits.
test('Verb output AC-14: affected --staged and a --diff range name the same paths', () => {
  git('add', '-A');
  assertAttributed(affected(['--staged']), '--staged');
  const staged = splitRun(['--staged']);
  assertSplitRows(staged.rows, '--staged');
  assertStagesFromTop(staged, '--staged');
  git('commit', '-q', '-m', 'odd names');
  extract();
  assertAttributed(affected(['--diff', 'HEAD~1..HEAD']), '--diff HEAD~1..HEAD');
  const range = splitRun(['--diff', 'HEAD~1..HEAD']);
  assertSplitRows(range.rows, '--diff HEAD~1..HEAD');
  assertStagesFromTop(range, '--diff HEAD~1..HEAD');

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
  const report = JSON.parse(run.stdout);
  assert.equal(run.status, 4, run.stderr);
  const own = report.fallbacks.filter((rung) => rung.reason.includes(`${CONTROLLERS}/${BACKSLASH_CONTROLLER}`));
  assert.deepEqual(own.map((rung) => rung.rung), ['source-path'], JSON.stringify(report.fallbacks));
  assert.equal(own[0].scope, 'api');
  assert.doesNotMatch(own[0].reason, /declaring no route fact/);
});

const SANDBOX_CONFIG = 'flowtrace.config.json';
const SANDBOX_TOUCHED = ['backend/src/Services/FiringService.cs', 'backend/src/Controllers/KilnController.cs'];
const SANDBOX_ROUTE = 'GET kiln/v1/kilns/*/firings';
const KILN = join(CORPUS, '..', 'kiln-yard');

/**
 * A scratch checkout with the routed controller and the service of the kiln-yard corpus
 * and a test project whose class references the service, so `--dotnet-filter` has a real
 * answer. The walk of its route completes, so a stopped-walk rung cannot end a run at
 * exit 4 for another reason.
 */
function sandbox(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'flowtrace-backslash-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const vcs = (...args) => {
    const run = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  };
  const run = (args) => runCli([...args, '--config', SANDBOX_CONFIG], { cwd: root });
  const extractAll = () => {
    const done = run(['extract']);
    assert.equal(done.status, 0, done.stderr);
  };
  put('.gitignore', 'out/\n');
  put(SANDBOX_CONFIG, JSON.stringify({ out: 'out', repos: [{ id: 'api', kind: 'backend', root: 'backend', role: ['api'] }] }));
  put('backend/src/App.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web">\n  <PropertyGroup>\n    <TargetFramework>net8.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n');
  for (const file of ['Startup.cs', 'Controllers/KilnController.cs', 'Services/FiringService.cs']) {
    put(`backend/src/${file}`, readFileSync(join(KILN, 'backend', 'src', file), 'utf8'));
  }
  put(
    'backend/tests/App.Tests/App.Tests.csproj',
    '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net8.0</TargetFramework>\n  </PropertyGroup>\n' +
      '  <ItemGroup>\n    <ProjectReference Include="../../src/App.csproj" />\n  </ItemGroup>\n</Project>\n',
  );
  put(
    'backend/tests/App.Tests/FiringServiceTests.cs',
    'using Xunit;\n\nnamespace KilnYard.Tests\n{\n    public class FiringServiceTests\n    {\n        [Fact]\n        public void Lists()\n        {\n            var firing = new KilnYard.Api.Services.FiringService();\n        }\n    }\n}\n',
  );
  vcs('init', '-q');
  vcs('config', 'user.email', 'selftest@example.invalid');
  vcs('config', 'user.name', 'flowtrace selftest');
  vcs('add', '-A');
  vcs('commit', '-q', '-m', 'initial');
  extractAll();
  return { root, put, vcs, run, extractAll };
}

// A changed production-source path with a literal backslash. `path` is repository-relative,
// as a report names it, and `file` is where the scratch checkout holds it.
const BACKSLASH_SOURCES = [
  { name: 'controller', file: 'backend/src/Controllers/Back\\slash.cs', path: 'src/Controllers/Back\\slash.cs', repo: 'api', text: controller('slash') },
  { name: 'service', file: 'backend/src/Services/Order\\Helper.cs', path: 'src/Services/Order\\Helper.cs', repo: 'api', text: 'namespace Odd.Services\n{\n    public class Helper2\n    {\n    }\n}\n' },
  { name: 'typescript', file: 'backend/src/Clients/Api\\client.ts', path: 'src/Clients/Api\\client.ts', repo: 'api', text: 'export const client = 1;\n' },
  { name: 'outside every root', file: 'Misc\\tool.ts', path: 'Misc\\tool.ts', repo: 'api', text: 'export const tool = 1;\n' },
];

function assertBackslashAnswer(sandboxed, source, label, extra, { mixed }) {
  const { run } = sandboxed;
  const where = `${source.name} ${mixed ? 'with an ordinary change' : 'alone'}, ${label}`;
  const json = run(['affected', '--all-routes', '--json', ...extra]);
  const report = JSON.parse(json.stdout);
  assert.equal(json.status, 4, `${where}: exit ${json.status}`);
  assert.equal(report.exit, 4, where);
  const rungs = report.fallbacks.filter((rung) => rung.rung === 'source-path' && rung.reason.includes(source.path));
  assert.equal(rungs.length, 1, `${where}: one source-path rung for the path ${JSON.stringify(report.fallbacks)}`);
  assert.equal(rungs[0].scope, source.repo, where);
  assert.equal(rungs[0].action, 'full-suite', where);
  assert.match(rungs[0].reason, /backslash/, where);
  assert.match(rungs[0].reason, /fact format/, where);
  assert.ok(report.fullSuite.includes(source.repo), `${where}: the full suite of ${source.repo}`);
  assert.ok(
    report.fallbacks.every((rung) => !rung.reason.includes(source.path) || !/declaring no route fact/.test(rung.reason)),
    `${where}: no controller claim for a backslash path`,
  );
  if (mixed) {
    assert.ok(report.routes.some((route) => route.key === SANDBOX_ROUTE), `${where}: the ordinary change still selects its route`);
  }
}

// The output modes and the exit gate read the same report, so one input mode is enough for them.
function assertBackslashModes(sandboxed, source, extra, { mixed }) {
  const { run } = sandboxed;
  const where = `${source.name} ${mixed ? 'with an ordinary change' : 'alone'}`;
  const gated = run(['affected', '--all-routes', '--json', '--require-complete', ...extra]);
  assert.equal(gated.status, 4, `${where}: --require-complete keeps exit 4`);

  const text = run(['affected', '--all-routes', ...extra]);
  assert.equal(text.status, 4, `${where}: text exit`);
  assert.ok(text.stdout.includes(source.path) && /backslash/.test(text.stdout), `${where}: the text names the path and the limit`);

  const dotnet = run(['affected', '--all-routes', '--dotnet-filter', ...extra]);
  assert.equal(dotnet.status, 4, `${where}: --dotnet-filter exit ${dotnet.status}`);
  assert.equal(dotnet.stdout, '', `${where}: --dotnet-filter prints the whole-suite sentinel`);
  assert.ok(dotnet.stderr.includes(source.path) && /backslash/.test(dotnet.stderr), `${where}: --dotnet-filter names the path on stderr`);

  const dotnetJson = run(['affected', '--all-routes', '--dotnet-filter', '--json', ...extra]);
  assert.equal(dotnetJson.status, 4, `${where}: --dotnet-filter --json exit`);
  const filtered = JSON.parse(dotnetJson.stdout);
  assert.equal(filtered.exit, 4, where);
  assert.equal(filtered.dotnetFilter.fallback, true, where);
  assert.equal(filtered.dotnetFilter.expression, '', where);
  assert.deepEqual(filtered.dotnetFilter.classes, [], where);
  assert.ok(filtered.fallbacks.some((rung) => rung.rung === 'source-path' && rung.reason.includes(source.path)), where);

  const playwright = run(['affected', '--all-routes', '--playwright-args', ...extra]);
  assert.equal(playwright.status, 4, `${where}: --playwright-args exit`);
  assert.ok(playwright.stderr.includes(`source-path [${source.repo}]`) && playwright.stderr.includes(source.path), `${where}: --playwright-args names the rung`);
}

test('Verb output AC-14: backslash source paths widen with exit 4', (t) => {
  for (const source of BACKSLASH_SOURCES) {
    for (const mixed of [false, true]) {
      const sandboxed = sandbox(t);
      if (mixed) for (const file of SANDBOX_TOUCHED) appendFileSync(join(sandboxed.root, file), '// touched\n');
      sandboxed.put(source.file, source.text);
      assertBackslashAnswer(sandboxed, source, 'working tree and untracked', [], { mixed });
      assertBackslashModes(sandboxed, source, [], { mixed });
      sandboxed.vcs('add', '-A');
      assertBackslashAnswer(sandboxed, source, '--staged', ['--staged'], { mixed });
      sandboxed.vcs('commit', '-q', '-m', 'backslash');
      sandboxed.extractAll();
      assertBackslashAnswer(sandboxed, source, '--diff HEAD~1..HEAD', ['--diff', 'HEAD~1..HEAD'], { mixed });
    }
  }
});

test('Verb output AC-14: a backslash path that is not production source adds no source-path rung', (t) => {
  const sandboxed = sandbox(t);
  const controls = [
    { file: 'backend/tests/Order\\Helper.spec.ts', kind: 'spec' },
    { file: 'backend/src/Order\\settings.json', kind: 'config' },
    { file: 'backend/src/Order\\Helper.generated.ts', kind: 'generated' },
  ];
  for (const control of controls) {
    assert.equal(classifyPath(control.file.replace(/^backend\//, '')), control.kind, control.file);
    sandboxed.put(control.file, 'export const control = 1;\n');
  }
  const run = sandboxed.run(['affected', '--all-routes', '--json']);
  const report = JSON.parse(run.stdout);
  assert.deepEqual(report.fallbacks.filter((rung) => rung.rung === 'source-path'), [], JSON.stringify(report.fallbacks));
  assert.deepEqual(
    report.changed.files.filter((file) => file.path.includes('\\')).map((file) => file.kind).sort(),
    ['config', 'generated', 'spec'],
  );
});

test('Verb output AC-15: a slice under a nested root finds the tsconfig above its files', (t) => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'flowtrace-split-nested-')));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const put = (path, text) => {
    mkdirSync(dirname(join(scratch, path)), { recursive: true });
    writeFileSync(join(scratch, path), text);
  };
  put('pkg/backend/src/tsconfig.json', '{}\n');
  put('pkg/backend/src/a.ts', 'export const a = 1;\n');
  put('other/b.ts', 'export const b = 1;\n');
  put('flowtrace.config.json', JSON.stringify({ out: 'out', repos: [{ id: 'api', kind: 'backend', root: 'pkg/backend', role: ['api'] }] }));
  const vcs = (...args) => {
    const run = spawnSync('git', args, { cwd: scratch, encoding: 'utf8' });
    assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  };
  vcs('init', '-q');
  vcs('config', 'user.email', 'selftest@example.invalid');
  vcs('config', 'user.name', 'flowtrace selftest');
  vcs('add', '-A');
  vcs('commit', '-q', '-m', 'initial');
  put('pkg/backend/src/a.ts', 'export const a = 2;\n');
  put('other/b.ts', 'export const b = 2;\n');

  const script = join(outDir, 'nested.sh');
  const run = runCli(['split', '--json', '--out', script, '--config', 'flowtrace.config.json'], { cwd: scratch });
  assert.equal(run.status, 0, run.stderr);
  const files = JSON.parse(run.stdout).slices.flatMap((slice) => slice.files.map((file) => ({ path: file.path, slice })));
  assert.deepEqual(files.map((file) => file.path).sort(), ['other/b.ts', 'pkg/backend/src/a.ts']);
  const own = files.find((file) => file.path === 'pkg/backend/src/a.ts').slice;
  assert.equal(own.check.tsc.project, 'src/tsconfig.json', JSON.stringify(own.check.tsc));
  const outside = files.find((file) => file.path === 'other/b.ts').slice;
  assert.equal(outside.check.tsc.project, undefined, 'a file outside the configured root has no project of this root');
  assert.equal(findTsconfig(join(scratch, 'pkg', 'backend'), ['src/a.ts']), join(scratch, 'pkg', 'backend', 'src', 'tsconfig.json'));
});
