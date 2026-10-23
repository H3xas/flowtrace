/**
 * Trace JSON holds the whole bounded walk: `nodes` and `edges` are the lists `stats`
 * counts, with no `{ id, ref }` stub, under `--json`, `--graph` and `--area`. Folding is a
 * reading aid of the terminal tree, `--mermaid` and `--html`, and stays there.
 */
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { allRouteKeys } from '../lib/affected.js';
import { REPO_ROOT, runCli } from './helpers.js';

const CONFIG = 'flowtrace.config.json';
const RECORD_KEYS = ['edges', 'nodes', 'root', 'schemaVersion', 'seeds', 'seedsTruncated', 'sinks', 'branches', 'stats', 'status', 'view'].sort();

let example;
let routes;

before(() => {
  const dir = mkdtempSync(join(tmpdir(), 'flowtrace-verb-output-'));
  example = join(dir, 'demo-shop');
  cpSync(join(REPO_ROOT, 'examples', 'demo-shop'), example, {
    recursive: true,
    filter: (source) => !source.split(/[\\/]/).includes('out'),
  });
  const extracted = runCli(['extract', '--config', CONFIG], { cwd: example });
  assert.equal(extracted.status, 0, extracted.stderr);
  const factsDir = join(example, 'out', 'facts');
  const factSets = readdirSync(factsDir).map((name) => JSON.parse(readFileSync(join(factsDir, name), 'utf8')));
  routes = allRouteKeys(factSets);
  assert.ok(routes.length >= 5, `the worked example states its routes, got ${routes.length}`);
});

after(() => {
  if (example) rmSync(join(example, '..'), { recursive: true, force: true });
});

function cli(args) {
  return runCli([...args, '--config', CONFIG], { cwd: example });
}

function jsonOf(args) {
  const run = cli(args);
  assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}`);
  return { text: run.stdout, value: JSON.parse(run.stdout) };
}

function assertWholeWalk(record, label) {
  assert.equal(record.nodes.length, record.stats.nodes, `${label}: nodes match stats.nodes`);
  assert.equal(record.edges.length, record.stats.edges, `${label}: edges match stats.edges`);
  for (const node of record.nodes) {
    assert.equal(typeof node.kind, 'string', `${label}: node ${node.id} is a full record, not a stub`);
  }
  assert.equal('display' in record, false, `${label}: no display.fold key`);
  const ids = new Set(record.nodes.map((node) => node.id));
  assert.equal(ids.size, record.nodes.length, `${label}: every node id is unique`);
  for (const edge of record.edges) {
    assert.ok(ids.has(edge.from) && ids.has(edge.to), `${label}: edge ${edge.from} -> ${edge.to} joins two listed nodes`);
  }
}

test('Verb output AC-1: every worked-example route and every --area record lists the whole walk that stats counts', () => {
  for (const route of routes) {
    const folded = jsonOf(['trace', route, '--json']);
    assertWholeWalk(folded.value, route);
    assert.deepEqual(Object.keys(folded.value).sort(), RECORD_KEYS, `${route}: record keys`);
    const unfolded = jsonOf(['trace', route, '--json', '--no-fold']);
    assert.equal(unfolded.text, folded.text, `${route}: --no-fold gives the same bytes`);
  }

  const areaFile = join(example, 'all-routes.txt');
  writeFileSync(areaFile, `# every route of the worked example\n\n${routes.join('\n')}\n`);
  const area = jsonOf(['trace', '--area', areaFile]);
  assert.deepEqual(area.value.map((record) => record.key), routes);
  for (const record of area.value) {
    assertWholeWalk(record, `--area ${record.key}`);
    assert.deepEqual(Object.keys(record).sort(), ['key', ...RECORD_KEYS].sort(), `--area ${record.key}: record keys`);
  }
  assert.equal(jsonOf(['trace', '--area', areaFile, '--no-fold']).text, area.text, '--area --no-fold gives the same bytes');
});

test('Verb output AC-1: the terminal tree, --mermaid and --html keep the fold of a repeated node', () => {
  const foldingRoutes = routes.filter((route) => cli(['trace', route]).stdout.includes('(see above, ×'));
  assert.ok(foldingRoutes.length > 0, 'a worked-example route repeats a node, so its tree folds');
  for (const route of foldingRoutes) {
    const tree = cli(['trace', route]);
    assert.equal(tree.status, 0, tree.stderr);
    assert.equal(cli(['trace', route, '--no-fold']).stdout.includes('(see above, ×'), false, `${route}: --no-fold unfolds the tree`);

    const mermaid = cli(['trace', route, '--mermaid']);
    assert.equal(mermaid.status, 0, mermaid.stderr);
    assert.match(mermaid.stdout, /^%% display: \d+ folded nodes? drawn once and referred to by id$/m, `${route}: mermaid folds`);

    const page = join(example, 'trace.html');
    const html = cli(['trace', route, '--html', page]);
    assert.equal(html.status, 0, html.stderr);
    assert.match(readFileSync(page, 'utf8'), /see above, ×/, `${route}: the html tree folds`);
  }
});

test('Verb output AC-3: --graph and --graph --json of each worked-example route give the same counts, equal to stats', () => {
  for (const route of routes) {
    const graph = jsonOf(['trace', route, '--graph']).value;
    const record = jsonOf(['trace', route, '--graph', '--json']).value;
    assertWholeWalk(record, `${route} --graph --json`);
    assert.equal(graph.nodes.length, record.nodes.length, `${route}: --graph and --graph --json node counts`);
    assert.equal(graph.edges.length, record.edges.length, `${route}: --graph and --graph --json edge counts`);
    assert.equal(graph.nodes.length, record.stats.nodes, `${route}: --graph nodes match stats.nodes`);
    assert.equal(graph.edges.length, record.stats.edges, `${route}: --graph edges match stats.edges`);
    assert.equal('display' in graph, false, `${route}: --graph writes no display.fold key`);
    for (const node of graph.nodes) assert.equal(typeof node.kind, 'string', `${route}: --graph node ${node.id} is a full record`);
  }
});

test('Verb output AC-1: a start that does not resolve keeps its JSON envelope', () => {
  const run = cli(['trace', 'NoSuchStartAnywhere', '--json']);
  assert.equal(run.status, 2);
  const failure = JSON.parse(run.stdout);
  assert.equal(failure.status, 'unresolved');
  assert.equal('nodes' in failure, false);
});
