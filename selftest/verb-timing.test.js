/**
 * The verb timing tool: `bench/timing.mjs`, its child process preload and the synthetic corpus
 * `bench/synth.mjs`. The timing tool's numbers are only worth comparing when the preload
 * leaves the verb's own output alone, so the preload runs are compared byte for byte with
 * plain runs of the same verb.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { median, profileTimes, resolveScoutBin, splitCommandLine } from '../bench/timing.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const CLI = join(ROOT, 'bin', 'flowtrace.js');
const TIMING = join(ROOT, 'bench', 'timing.mjs');
const PRELOAD = join(ROOT, 'bench', 'timing-preload.cjs');
const SYNTH = join(ROOT, 'bench', 'synth.mjs');
const CLASSES = ['git', 'scout', 'playwright', 'other'];

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  return result;
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('FLOWTRACE_')) delete env[key];
  }
  return { ...env, ...extra };
}

function gitInit(dir) {
  for (const args of [
    ['init', '-q'],
    ['config', 'user.email', 'selftest@example.invalid'],
    ['config', 'user.name', 'flowtrace selftest'],
    ['add', '-A'],
    ['commit', '-q', '-m', 'fixture'],
  ]) {
    assert.equal(run('git', args, { cwd: dir }).status, 0, `git ${args.join(' ')}`);
  }
}

/** Every regular file under `dir` outside `.git`, as `relative path -> bytes`. */
function snapshot(dir, skip = () => false) {
  const files = new Map();
  const walk = (at, prefix) => {
    for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name === '.git') continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (skip(rel)) continue;
      if (entry.isDirectory()) walk(join(at, entry.name), rel);
      else if (entry.isFile()) files.set(rel, readFileSync(join(at, entry.name)));
    }
  };
  walk(dir, '');
  return files;
}

/** A `git` on `PATH` that counts its calls and runs the real one. */
function countingGit(t) {
  const realGit = run('sh', ['-c', 'command -v git']).stdout.trim();
  assert.ok(realGit, 'git must be on PATH');
  const bin = tempDir(t, 'flowtrace-timing-git-');
  const log = join(bin, 'calls.log');
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho call >> "${log}"\nexec "${realGit}" "$@"\n`);
  chmodSync(join(bin, 'git'), 0o755);
  return {
    PATH: `${bin}:${process.env.PATH}`,
    count: () => {
      try {
        return readFileSync(log, 'utf8').split('\n').filter(Boolean).length;
      } catch {
        return 0;
      }
    },
    reset: () => rmSync(log, { force: true }),
  };
}

function verbRun(args, { cwd, env, preloadLog = null, scoutBin = '' }) {
  const nodeArgs = preloadLog ? ['--require', PRELOAD] : [];
  const extra = preloadLog ? { FLOWTRACE_TIMING_LOG: preloadLog, FLOWTRACE_TIMING_SCOUT_BIN: scoutBin } : {};
  const result = run(process.execPath, [...nodeArgs, CLI, ...args], { cwd, env: { ...env, ...extra } });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function readPreloadLog(file) {
  const totals = Object.fromEntries(CLASSES.map((name) => [name, 0]));
  for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
    const entry = JSON.parse(line);
    totals[entry.class] += 1;
    assert.equal(typeof entry.ms, 'number');
    assert.ok(entry.ms >= 0);
  }
  return totals;
}

/** The demo shop, extracted and joined, in a temp folder. */
function demoShop(t) {
  const dir = tempDir(t, 'flowtrace-timing-demo-');
  cpSync(join(ROOT, 'examples', 'demo-shop'), dir, { recursive: true, filter: (source) => !source.endsWith('/out') });
  for (const verb of ['extract', 'join']) {
    assert.equal(run(process.execPath, [CLI, verb], { cwd: dir, env: cleanEnv() }).status, 0, verb);
  }
  return dir;
}

test('Verb timing AC-1: one warm-up and the median of the measured runs for each verb, with the load average', (t) => {
  const dir = demoShop(t);
  const verbs = join(dir, 'verbs.txt');
  writeFileSync(verbs, '# comment lines and blank lines are not verbs\n\n--help\njoin\n');
  const out = join(dir, 'timing.json');
  const result = run(process.execPath, [TIMING, '--config', join(dir, 'flowtrace.config.json'), '--verbs', verbs, '--runs', '3', '--out', out], { env: cleanEnv() });
  assert.equal(result.status, 0, result.stderr);
  const doc = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(doc.schemaVersion, 1);
  assert.equal(doc.node, process.version);
  assert.equal(doc.runs, 3);
  assert.equal(doc.cli, CLI);
  assert.equal(doc.config, join(dir, 'flowtrace.config.json'));
  for (const key of ['start', 'end']) {
    assert.equal(doc.loadAverage[key].length, 3);
    for (const value of doc.loadAverage[key]) assert.equal(typeof value, 'number');
  }
  assert.deepEqual(doc.corpus.map((repo) => repo.id), ['api', 'e2e', 'shopfront', 'stock', 'mobile']);
  assert.deepEqual(doc.verbs.map((verb) => verb.command), ['--help', 'join']);
  for (const verb of doc.verbs) {
    assert.equal(typeof verb.warmup.wallMs, 'number');
    assert.equal(verb.warmup.exit, 0);
    assert.equal(verb.runs.length, 3, 'the warm-up is not one of the measured runs');
    assert.deepEqual(verb.exits, [0, 0, 0]);
    assert.equal(verb.failures, 0);
    assert.equal(verb.median.wallMs, median(verb.runs.map((entry) => entry.wallMs)));
    assert.deepEqual(Object.keys(verb.median.children), CLASSES);
    for (const name of CLASSES) {
      assert.equal(verb.median.children[name].count, median(verb.runs.map((entry) => entry.children[name].count)));
      assert.equal(verb.median.children[name].ms, median(verb.runs.map((entry) => entry.children[name].ms)));
    }
    const shas = new Set(verb.runs.map((entry) => entry.stdoutSha256));
    assert.equal(shas.size, 1, 'the same verb on the same tree prints the same bytes');
  }
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.deepEqual(splitCommandLine(`trace "GET a/{id}" --area 'x y.txt' plain\\ word`), ['trace', 'GET a/{id}', '--area', 'x y.txt', 'plain word']);
});

test('Verb timing AC-2: the preload classes each child and leaves the verb output byte-identical', async (t) => {
  await t.test('git and scout children of a query verb', () => {
    const dir = tempDir(t, 'flowtrace-timing-harbor-');
    cpSync(join(HERE, 'corpus', 'buoy-signals'), dir, { recursive: true, filter: (source) => !source.includes('/expected') });
    gitInit(dir);
    const stubLog = join(tempDir(t, 'flowtrace-timing-stub-'), 'stub.log');
    const gitCount = countingGit(t);
    const env = cleanEnv({ PATH: gitCount.PATH, FLOWTRACE_STUB_LOG: stubLog });
    for (const verb of ['extract', 'join']) {
      assert.equal(verbRun([verb, '--config', 'harbor.scout.config.json'], { cwd: dir, env }).status, 0, verb);
    }
    const args = ['scope', '--area', 'harbor.area.txt', '--config', 'harbor.scout.config.json'];
    const raw = JSON.parse(readFileSync(join(dir, 'harbor.scout.config.json'), 'utf8'));
    const scoutBin = resolveScoutBin(raw, dir);

    gitCount.reset();
    rmSync(stubLog, { force: true });
    const plain = verbRun(args, { cwd: dir, env });
    const plainFiles = snapshot(dir);
    const plainGit = gitCount.count();
    const plainScout = readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).length;

    gitCount.reset();
    rmSync(stubLog, { force: true });
    const log = join(tempDir(t, 'flowtrace-timing-log-'), 'children.jsonl');
    const timed = verbRun(args, { cwd: dir, env, preloadLog: log, scoutBin });
    const timedFiles = snapshot(dir);
    const timedScout = readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).length;

    assert.equal(plain.status, 0, plain.stderr);
    assert.deepEqual(timed, plain, 'stdout, stderr and exit status');
    assert.deepEqual([...timedFiles.keys()], [...plainFiles.keys()]);
    for (const [rel, bytes] of plainFiles) assert.ok(bytes.equals(timedFiles.get(rel)), `written file ${rel}`);

    const classes = readPreloadLog(log);
    assert.ok(plainGit > 0 && plainScout > 0, 'the verb starts git and scout children');
    assert.equal(classes.git, gitCount.count());
    assert.equal(classes.git, plainGit);
    assert.equal(classes.scout, timedScout);
    assert.equal(classes.scout, plainScout);
    assert.equal(classes.playwright, 0);
    assert.equal(classes.other, 0);
  });

  await t.test('the Playwright listing child of extract', () => {
    const dir = tempDir(t, 'flowtrace-timing-titles-');
    cpSync(join(HERE, 'corpus', 'widget-cart'), dir, { recursive: true });
    writeFileSync(join(dir, 'widget.config.json'), `${JSON.stringify({
      out: 'out',
      repos: [{ id: 'e2e', kind: 'playwright', root: 'e2e', titles: true }],
    }, null, 2)}\n`);
    const pkg = join(dir, 'e2e', 'node_modules', '@playwright', 'test');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@playwright/test', bin: { playwright: 'cli.js' } }));
    const listing = readFileSync(join(dir, 'pw-list-transformed.json'), 'utf8');
    writeFileSync(join(pkg, 'cli.js'), `process.stdout.write(${JSON.stringify(listing)});\n`);
    const gitCount = countingGit(t);
    const env = cleanEnv({ PATH: gitCount.PATH });
    const args = ['extract', '--config', 'widget.config.json'];
    const masked = (files) => new Map([...files].map(([rel, bytes]) => [
      rel,
      bytes.toString('utf8').replace(/"generatedAt":\s*"[^"]*"/g, '"generatedAt":"<masked>"'),
    ]));

    const first = verbRun(args, { cwd: dir, env });
    const firstFiles = snapshot(dir);
    const second = verbRun(args, { cwd: dir, env });
    const secondFiles = snapshot(dir);
    gitCount.reset();
    const log = join(tempDir(t, 'flowtrace-timing-log-'), 'children.jsonl');
    const timed = verbRun(args, { cwd: dir, env, preloadLog: log });
    const timedFiles = snapshot(dir);

    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(second, first);
    assert.deepEqual(timed, first, 'stdout, stderr and exit status');
    assert.deepEqual(masked(secondFiles), masked(firstFiles), 'two plain runs differ only in generatedAt');
    assert.deepEqual(masked(timedFiles), masked(firstFiles), 'a preload run differs from a plain run only in generatedAt');
    const facts = JSON.parse(timedFiles.get('out/facts/e2e.json').toString('utf8'));
    assert.ok(facts.facts.some((fact) => fact.type === 'pw_title'), 'the stub listing reached the title join');

    const classes = readPreloadLog(log);
    assert.equal(classes.playwright, 1);
    assert.equal(classes.git, gitCount.count());
    assert.equal(classes.scout, 0);
    assert.equal(classes.other, 0);
  });
});

test('Verb timing AC-3: --cpu-prof writes one profile for each run and lists the functions with the most self time', (t) => {
  const dir = demoShop(t);
  const verbs = join(dir, 'verbs.txt');
  writeFileSync(verbs, 'join\n');
  const profiles = join(dir, 'profiles');
  const result = run(process.execPath, [
    TIMING, '--config', join(dir, 'flowtrace.config.json'), '--verbs', verbs, '--runs', '2', '--cpu-prof', profiles,
  ], { env: cleanEnv() });
  assert.equal(result.status, 0, result.stderr);
  const doc = JSON.parse(result.stdout);
  for (const runDir of ['run-1', 'run-2']) {
    const files = readdirSync(join(profiles, '01-join', runDir)).filter((name) => name.endsWith('.cpuprofile'));
    assert.equal(files.length, 1, runDir);
  }
  const { profile } = doc.verbs[0];
  assert.equal(profile.profiles, 2);
  assert.ok(profile.topSelf.length > 0 && profile.topSelf.length <= 10);
  for (const entry of profile.topSelf) {
    assert.equal(typeof entry.fn, 'string');
    assert.ok(entry.selfMs >= 0);
  }
  for (let index = 1; index < profile.topSelf.length; index += 1) {
    assert.ok(profile.topSelf[index - 1].selfMs >= profile.topSelf[index].selfMs, 'sorted by self time');
  }

  const frame = (functionName) => ({ functionName, url: 'x.js', lineNumber: 0 });
  const synthetic = {
    nodes: [
      { id: 1, callFrame: frame('(root)'), children: [2] },
      { id: 2, callFrame: frame('walk'), children: [3] },
      { id: 3, callFrame: frame('walk'), children: [4] },
      { id: 4, callFrame: frame('leaf'), children: [] },
    ],
    samples: [4, 4, 3, 2],
    timeDeltas: [10, 20, 30, 40],
  };
  const times = profileTimes(synthetic, ['walk', 'leaf']);
  assert.equal(times.self.get('leaf x.js:1'), 30);
  assert.equal(times.self.get('walk x.js:1'), 70);
  assert.equal(times.inclusive.get('walk'), 100, 'a recursive frame counts each sample once');
  assert.equal(times.inclusive.get('leaf'), 30);
});

/** Every token the corpus may hold, with each run of digits written as `N`. */
const CORPUS_VOCABULARY = new Set(`
  _entries _layerNServiceN _nextN _plainService AddLedger AddScoped AddSynth allowed Allows api Api
  ApiController area areaN AreaNController arguments as AspNetCore async await backend bench body
  bool callers class const ControllerBase Controllers cy cypressSubpath DependencyInjection depth
  describe eNe entries EntriesController EntryService export Extensions fanout fetch Forbid found
  from FromResult gatedRoutes gateway generator get GET GetEntry getGatewayClient http httpClient
  HttpGet HttpPost IActionResult id IEntryService if ILayerNServiceN import intercept interface
  IPermitGate IPlainService IServiceCollection IsNullOrEmpty it items itemsN ItemsN json JSON kind
  layerNServiceN LayerNServiceN ledger Ledger Length member method Microsoft mjs mono Mvc namespace
  nextN node_modules NotFound null Ok out pathsPerGatedRoute PermitGate plainService PlainService
  post POST private public reaches readonly repos request response return role root Route routes
  Run scout Security services Services Startup static statusCode stepN string stringify synth Synth
  System Task Tasks then this Threading true undefined unknown url using var visit vN void wait web
  width
`.split(/\s+/).filter(Boolean));

test('Verb timing AC-4: the synthetic corpus has the named parts, is byte-identical for the same arguments and holds only its own vocabulary', (t) => {
  const base = tempDir(t, 'flowtrace-timing-synth-');
  const make = (name, extra = []) => {
    const out = join(base, name);
    const result = run(process.execPath, [SYNTH, '--out', out, '--routes', '24', '--width', '3', '--depth', '3', '--fanout', '2', ...extra], { env: cleanEnv() });
    assert.equal(result.status, 0, result.stderr);
    return out;
  };
  const first = make('first');
  const second = make('second');
  const a = snapshot(first);
  const b = snapshot(second);
  assert.deepEqual([...a.keys()], [...b.keys()]);
  for (const [rel, bytes] of a) assert.ok(bytes.equals(b.get(rel)), `byte-identical ${rel}`);
  const head = (dir) => run('git', ['rev-parse', 'HEAD'], { cwd: dir }).stdout.trim();
  assert.equal(head(join(first, 'mono')), head(join(second, 'mono')), 'fixed author, committer and date');
  assert.equal(head(join(first, 'ledger')), head(join(second, 'ledger')));
  const other = snapshot(make('larger', ['--routes', '32']));
  assert.notDeepEqual([...other.keys()], [...a.keys()], 'the arguments set the size');

  const config = JSON.parse(a.get('flowtrace.config.json').toString('utf8'));
  const top = (rel) => run('git', ['rev-parse', '--show-toplevel'], { cwd: join(first, rel) }).stdout.trim();
  const api = config.repos.find((repo) => repo.id === 'api');
  const web = config.repos.find((repo) => repo.id === 'web');
  const ledger = config.repos.find((repo) => repo.id === 'ledger');
  assert.equal(top(api.root), top(web.root), 'two configured roots are subfolders of one worktree');
  assert.notEqual(top(api.root), join(first, api.root));
  assert.notEqual(top(ledger.root), top(api.root), 'an independent repository');
  assert.equal(web.cypressSubpath, '../e2e', 'a configured folder outside its root');
  assert.ok([...a.keys()].some((rel) => rel.startsWith('mono/e2e/') && rel.endsWith('.cy.ts')));
  assert.ok([...a.keys()].some((rel) => rel.startsWith('mono/api/src/Controllers/')));
  assert.ok([...a.keys()].some((rel) => rel.startsWith('mono/web/src/services/')));

  for (const [rel, bytes] of a) {
    for (const token of bytes.toString('utf8').match(/[A-Za-z_][A-Za-z0-9_]*/g) || []) {
      const shape = token.replace(/[0-9]+/g, 'N');
      assert.ok(CORPUS_VOCABULARY.has(shape), `${rel} holds a token outside the corpus vocabulary: ${token}`);
    }
  }

  const env = cleanEnv();
  for (const verb of ['extract', 'join']) {
    assert.equal(run(process.execPath, [CLI, verb], { cwd: first, env }).status, 0, verb);
  }
  const answer = run(process.execPath, [CLI, 'routes-of', 'PermitGate.Allows', '--repo', 'api', '--json'], { cwd: first, env });
  assert.equal(answer.status, 0, answer.stderr);
  const routesOf = JSON.parse(answer.stdout);
  const apiRoutes = Array.from({ length: 24 }, (_, route) => route);
  assert.ok(routesOf.routes.length > apiRoutes.length / 2, 'most route handlers reach the member');
  const flow = JSON.parse(readFileSync(join(first, 'out', 'flow.json'), 'utf8'));
  assert.ok(flow.edges.length > 0, 'the web callers join the backend routes');
});
