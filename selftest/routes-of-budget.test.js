/**
 * `routes-of --time-budget`: the flag, the partial result at the deadline, the routes a
 * stopped walk no longer hides, and the complete answers that must not move.
 *
 * The pinned answers under `corpus/routes-of-budget/expected` come from a reference commit
 * through `corpus/routes-of-budget/pin.mjs`. The deadline tests run the library with an
 * injected clock on a small synthetic corpus from `bench/synth.mjs`.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { writeCorpus } from '../bench/synth.mjs';
import { loadConfig } from '../lib/config.js';
import { renderRoutesOf, routesOf } from '../lib/routes-of.js';
import { CHECK_INTERVALS, DEFAULT_TIME_BUDGET_SECONDS, createTimeBudget } from '../lib/time-budget.js';
import { COMPLETE, COMPLETE_OF, STOPPED, eshopSource, prepare, query, variants } from './corpus/routes-of-budget/cases.mjs';
import { CLI, copyFixture, runCli } from './helpers.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const PINS = join(HERE, 'corpus', 'routes-of-budget', 'expected');
const REFUSAL = '--time-budget requires a whole number of seconds of at least 1';
const LONGEST_INTERVAL = Math.max(...Object.values(CHECK_INTERVALS));

const scratch = [];
function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}
after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function pin(id) {
  const read = (name) => readFileSync(join(PINS, id, name), 'utf8');
  return { status: Number(read('status').trim()), stdout: read('stdout'), stderr: read('stderr') };
}

/** Each query of `cases`, prepared once per corpus copy and run with the branch CLI. */
const answers = new Map();
function answer(item) {
  if (!answers.has(item.name)) {
    const dir = tempDir('flowtrace-routes-of-budget-');
    if (!prepare(item, CLI, dir)) {
      answers.set(item.name, null);
    } else {
      const unroot = (text) => text.split(dir).join('<ROOT>');
      const runs = {};
      for (const variant of variants([item])) {
        const result = query(variant, CLI, dir);
        runs[variant.id] = { status: result.status, stdout: unroot(result.stdout), stderr: unroot(result.stderr) };
      }
      answers.set(item.name, runs);
    }
  }
  return answers.get(item.name);
}

function libraryCorpus(dir, configName) {
  const config = loadConfig({ configPath: join(dir, configName) });
  const factsDir = join(config.out, 'facts');
  const factSets = readdirSync(factsDir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => {
      const parsed = JSON.parse(readFileSync(join(factsDir, name), 'utf8'));
      return { repo: parsed.repo, kind: parsed.kind, facts: parsed.facts };
    });
  return { config, factSets };
}

function ask(corpus, input, extra = {}) {
  return routesOf(corpus.factSets, input, {
    mode: 'symbol',
    aliases: corpus.config.aliases,
    sinks: corpus.config.sinks,
    consumerEntryMethods: corpus.config.workerPatterns.consumerEntryMethods,
    repos: corpus.config.repos,
    ...extra,
  });
}

/** A run whose clock never reaches the deadline, with the stage of each unit in order. */
function recorded(corpus, input) {
  const budget = createTimeBudget(1, { now: () => 0 });
  const stages = [];
  const tick = budget.tick;
  budget.tick = (stage) => {
    stages.push(stage);
    tick(stage);
  };
  return { report: ask(corpus, input, { timeBudget: budget }), stages, units: budget.units };
}

/** A run whose deadline passes with its `at`-th unit. */
function stoppedAt(corpus, input, at) {
  let done = 0;
  const budget = createTimeBudget(1, { now: () => (done >= at ? 1000 : 0) });
  const tick = budget.tick;
  budget.tick = (stage) => {
    done += 1;
    tick(stage);
  };
  return { report: ask(corpus, input, { timeBudget: budget }), done };
}

/** The 1-based unit number of the middle unit of `stage`. */
function middleOf(stages, stage) {
  const positions = stages.flatMap((name, index) => (name === stage ? [index + 1] : []));
  assert.ok(positions.length > 0, `no ${stage} unit`);
  return positions[Math.floor(positions.length / 2)];
}

function withoutCoverage(route) {
  const { coverage, ...rest } = route;
  return rest;
}

const GATE = 'PermitGate.Allows';
let synth;
before(() => {
  const dir = tempDir('flowtrace-routes-of-synth-');
  writeCorpus({ out: dir, routes: 20, width: 3, depth: 2, fanout: 2, callers: null, scout: null });
  const extracted = runCli(['extract', '--config', 'flowtrace.config.json'], { cwd: dir });
  assert.equal(extracted.status, 0, extracted.stderr);
  synth = libraryCorpus(dir, 'flowtrace.config.json');
});

test('Routes-of budget AC-27: --time-budget takes whole seconds of at least 1 and refuses any other value before the facts load', (t) => {
  assert.equal(DEFAULT_TIME_BUDGET_SECONDS, 60);
  // No `extract` ran, so a refusal that came after the fact load would name the missing facts.
  const dir = copyFixture(t, 'gizmo-shop');
  const base = ['routes-of', 'GizmoController.Activate', '--symbol', '--config', 'gizmo.config.json'];
  const values = [[], ['='], ['0'], ['-1'], ['1.5'], ['1e3'], ['0x10'], [' 1'], [''], ['9007199254740992'], ['=0'], ['=-5']];
  for (const value of values) {
    const args = value.length === 0 ? ['--time-budget'] : value[0].startsWith('=') ? [`--time-budget${value[0]}`] : ['--time-budget', value[0]];
    const refused = runCli([...base, ...args], { cwd: dir });
    assert.equal(refused.status, 2, `${args.join(' ')}: ${refused.stderr}`);
    assert.equal(refused.stdout, '', args.join(' '));
    assert.equal(refused.stderr.split('\n')[0], `flowtrace: ${REFUSAL}`, args.join(' '));
  }
  const elsewhere = runCli(['trace', 'GET gizmos/v1', '--time-budget', '5', '--config', 'gizmo.config.json'], { cwd: dir });
  assert.equal(elsewhere.status, 2);
  assert.equal(elsewhere.stderr.split('\n')[0], 'flowtrace: --time-budget is a routes-of option');

  assert.equal(runCli(['extract', '--config', 'gizmo.config.json'], { cwd: dir }).status, 0);
  const plain = runCli([...base, '--json'], { cwd: dir });
  assert.equal(plain.status, 0, plain.stderr);
  // One second can pass before the first clock read on a loaded machine, so 1 is only parsed here.
  const short = runCli([...base, '--json', '--time-budget', '1'], { cwd: dir });
  assert.notEqual(short.status, 2, short.stderr);
  assert.notEqual(short.stderr.split('\n')[0], `flowtrace: ${REFUSAL}`);
  for (const args of [['--time-budget=60'], ['--time-budget', '9007199254740991']]) {
    const budgeted = runCli([...base, '--json', ...args], { cwd: dir });
    assert.equal(budgeted.status, 0, `${args.join(' ')}: ${budgeted.stderr}`);
    assert.equal(budgeted.stdout, plain.stdout, args.join(' '));
  }
});

test('Routes-of budget AC-28: a deadline in each stage stops the query with the routes proven before it', () => {
  const full = recorded(synth, GATE);
  assert.equal(full.report.verdict, 'routes');
  const routeTotal = full.report.completeness.routesWalked;
  for (const stage of ['traversal', 'witness', 'coverage']) {
    const at = middleOf(full.stages, stage);
    const { report } = stoppedAt(synth, GATE, at);
    assert.equal(report.verdict, 'incomplete', stage);
    assert.deepEqual(Object.keys(report), ['schemaVersion', 'query', 'resolution', 'verdict', 'completeness', 'routes', 'routeCount'], stage);
    assert.deepEqual(
      Object.keys(report.completeness),
      ['complete', 'routesWalked', 'routesIncomplete', 'entriesWalked', 'reasons', 'limit', 'routesUnexamined'],
      stage,
    );
    assert.equal(report.completeness.complete, false);
    assert.deepEqual(report.completeness.limit, { kind: 'time-budget', seconds: 1 });
    assert.equal(report.routeCount, report.routes.length);
    for (const route of report.routes) {
      const proven = full.report.routes.find((item) => item.key === route.key);
      assert.ok(proven, `${stage}: ${route.key} is not a route of the complete answer`);
      if ('coverage' in route) assert.deepEqual(route, proven, stage);
      else assert.deepEqual(route, withoutCoverage(proven), stage);
    }
    const text = renderRoutesOf(report);
    assert.match(text, /^incomplete: stopped at the time budget of 1 s$/m, stage);
    if (stage === 'coverage') {
      assert.equal(report.completeness.routesUnexamined, 0);
      assert.deepEqual(report.routes.map((route) => route.key), full.report.routes.map((route) => route.key));
      const covered = full.stages.slice(0, at).filter((name) => name === 'coverage').length;
      assert.equal(report.routes.filter((route) => 'coverage' in route).length, covered);
      assert.ok(covered < report.routeCount);
      assert.match(text, /^ {2}coverage: not finished before the stop$/m);
    } else {
      assert.ok(report.completeness.routesUnexamined > 0, stage);
      assert.ok(report.completeness.routesUnexamined <= routeTotal, stage);
      assert.ok(report.routes.every((route) => !('coverage' in route)), stage);
      assert.ok(report.routeCount < full.report.routeCount, stage);
    }
  }
});

test('Routes-of budget AC-28: the budget counts the gate walks and the entry walks', () => {
  for (const [corpus, config, reached, direct] of [
    ['loom-gates', 'loom.config.json', 'ThreadLedger.Append', 'BobbinStore.Wind'],
  ]) {
    const dir = tempDir('flowtrace-routes-of-gates-');
    assert.ok(prepare({ name: corpus, corpus, config }, CLI, dir));
    const loom = libraryCorpus(dir, config);
    // The spin route reaches the ledger only through its global filter, so only that query walks the filter.
    const gated = recorded(loom, reached);
    const plain = recorded(loom, direct);
    assert.equal(gated.report.verdict, 'routes');
    assert.equal(plain.report.verdict, 'routes');
    assert.ok(gated.units.traversal > plain.units.traversal, 'the gate walk makes no unit');
  }

  const dir = tempDir('flowtrace-routes-of-entries-');
  assert.ok(prepare({ name: 'harbor', corpus: 'harbor-signals', config: 'harbor.config.json' }, CLI, dir));
  const harbor = libraryCorpus(dir, 'harbor.config.json');
  const noEntries = { ...harbor, factSets: harbor.factSets.map((set) => ({ ...set, facts: set.facts.filter((fact) => fact.type !== 'entry') })) };
  const withEntries = recorded(harbor, 'Lamp.Flash');
  const routesOnly = recorded(noEntries, 'Lamp.Flash');
  assert.ok(withEntries.report.completeness.entriesWalked > 0);
  assert.equal(routesOnly.report.completeness.entriesWalked, 0);
  assert.ok(withEntries.units.traversal > routesOnly.units.traversal, 'the entry walks make no unit');
});

test('Routes-of budget AC-29: a stopped walk keeps the routes proven by complete walks', () => {
  for (const item of STOPPED) {
    const runs = answer(item);
    for (const variant of variants([item])) {
      const expected = pin(variant.id);
      const actual = runs[variant.id];
      assert.equal(actual.status, expected.status, variant.id);
      if (!COMPLETE_OF[item.name]) {
        // A provenance gap, alone or beside a stopped walk, keeps the answer of the reference commit.
        assert.equal(actual.stdout, expected.stdout, variant.id);
        assert.equal(actual.stderr, expected.stderr, variant.id);
        continue;
      }
      if (!variant.id.endsWith('.json')) continue;
      const base = JSON.parse(expected.stdout);
      const report = JSON.parse(actual.stdout);
      const complete = JSON.parse(pin(`${COMPLETE_OF[item.name]}.json`).stdout);
      assert.equal(report.verdict, 'incomplete', variant.id);
      assert.deepEqual(Object.keys(report), [...Object.keys(base), 'routes', 'routeCount'], variant.id);
      assert.deepEqual(Object.keys(report.completeness), [...Object.keys(base.completeness), 'routesUnexamined'], variant.id);
      assert.deepEqual(report.completeness.reasons, base.completeness.reasons, variant.id);
      for (const key of ['complete', 'routesWalked', 'routesIncomplete', 'entriesWalked']) {
        assert.equal(report.completeness[key], base.completeness[key], `${variant.id} ${key}`);
      }
      assert.equal(report.completeness.routesUnexamined, 0, variant.id);
      const stopped = new Set(base.completeness.reasons.map((reason) => reason.key));
      assert.deepEqual(report.routes, complete.routes.filter((route) => !stopped.has(route.key)), variant.id);
      assert.equal(report.routeCount, report.routes.length, variant.id);
    }
  }
  // The mixed case holds a real gap: without the node budget, the catalog route lacks provenance.
  const gap = JSON.parse(pin('provenance-catalog.json').stdout).completeness.reasons;
  assert.deepEqual(gap.map((reason) => [reason.key, reason.reason]), [['GET catalog/v1/products/*', 'a matching path lacks repository-relative provenance']]);
  const mixed = JSON.parse(pin('provenance-with-stop.json').stdout).completeness.reasons;
  assert.deepEqual(mixed.map((reason) => reason.key), ['POST orders/v1/checkout']);

  const gate = answer(STOPPED.find((item) => item.name === 'gate-stop'))['gate-stop.json'];
  assert.deepEqual(JSON.parse(gate.stdout).routes.map((route) => route.key), ['POST looms/v1/knot']);

  const text = answer(STOPPED.find((item) => item.name === 'route-stop'))['route-stop.text'];
  const baseText = pin('route-stop.text').stderr.split('\n');
  const lines = text.stderr.split('\n');
  assert.equal(lines[0], baseText[0]);
  assert.equal(lines[1], 'incomplete: a walk reached its node safety budget');
  for (const reason of baseText.filter((line) => line.startsWith('  '))) assert.ok(lines.includes(reason), reason);
  assert.ok(lines.some((line) => line.startsWith('GET catalog/v1/products/* — ')));
});

test('Routes-of budget AC-30: a complete answer is byte-identical to the reference commit', (t) => {
  const missing = [];
  for (const item of COMPLETE) {
    const runs = answer(item);
    if (!runs) {
      missing.push(item.name);
      continue;
    }
    for (const variant of variants([item])) {
      const expected = pin(variant.id);
      assert.equal(runs[variant.id].status, expected.status, variant.id);
      assert.equal(runs[variant.id].stdout, expected.stdout, variant.id);
      assert.equal(runs[variant.id].stderr, expected.stderr, variant.id);
    }
  }
  if (missing.length > 0) t.diagnostic(`not run without a corpus clone: ${missing.join(', ')}`);
  if (!eshopSource()) assert.deepEqual(missing, ['truth-body-line']);

  const full = recorded(synth, GATE);
  const plain = ask(synth, GATE);
  assert.deepEqual(full.report, plain);
});

test('Routes-of budget AC-31: the check points and the stop bound are stated, and the work after the deadline stays within one interval', () => {
  const statement =
    `It reads the clock once each ${CHECK_INTERVALS.traversal} nodes that a walk makes, once each ` +
    `${CHECK_INTERVALS.witness} witness paths that it builds, and after the coverage of each route. ` +
    'After the deadline, flowtrace does at most one check interval of work in the current stage, then it writes the partial result.';
  const flat = (text) => text.replace(/\s+/g, ' ');
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  const cli = readFileSync(join(HERE, '..', 'docs', 'cli.md'), 'utf8');
  for (const [name, text] of [['USAGE', help.stdout], ['docs/cli.md', cli]]) {
    assert.ok(flat(text).includes(statement), `${name} does not state the check points and the bound`);
    assert.ok(flat(text).includes(`--time-budget <seconds>`), name);
    assert.ok(flat(text).includes(`default ${DEFAULT_TIME_BUDGET_SECONDS}`), `${name} does not state the default`);
  }

  const full = recorded(synth, GATE);
  assert.equal(full.units.coverage, full.report.routeCount);
  assert.ok(full.units.witness >= full.report.routeCount);
  assert.equal(full.stages.length, full.units.traversal + full.units.witness + full.units.coverage);
  for (const stage of ['traversal', 'witness', 'coverage']) {
    for (const at of [middleOf(full.stages, stage), full.stages.indexOf(stage) + 1]) {
      const { report, done } = stoppedAt(synth, GATE, at);
      assert.equal(report.verdict, 'incomplete', `${stage} ${at}`);
      assert.ok(done - at <= LONGEST_INTERVAL, `${stage} ${at}: ${done - at} units after the deadline`);
      if (stage === 'coverage') assert.equal(done, at);
    }
  }
});

test('Routes-of budget: the pin generator reads the corpora the selftest reads', () => {
  for (const item of [...COMPLETE, ...STOPPED]) {
    for (const variant of variants([item])) {
      if (item.corpus === 'eshoponweb' && !eshopSource()) continue;
      assert.ok(existsSync(join(PINS, variant.id, 'status')), `${variant.id} has no pin`);
    }
  }
});
