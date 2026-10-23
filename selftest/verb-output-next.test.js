/**
 * `affected`, `scope` and `cover` end with one `next: flowtrace <args>` line for each command
 * their report points at, and `--json` carries the same suggestions as `next`. The worked
 * example sits in a folder whose name holds a space, and so does its area folder, so each
 * suggestion has to quote its `--area` value to run back unchanged. Each suggestion runs
 * with its exact `argv`: the `baseline` one reaches a fresh comparison that finds no
 * regression, and, over facts that lost a spec, reports the regression with exit 1.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { shellArgument } from '../lib/next-verbs.js';
import { CLI, REPO_ROOT, runCli } from './helpers.js';

const CONFIG = 'flowtrace.config.json';
const GAPS = 'my areas/shop.txt';
const FULL = 'my areas/full.txt';
const INVENTORY = 'inventory/areas.txt';
const BASELINE = 'my areas/shop.baseline.json';
const KEPT_BASELINE = 'kept.baseline.json';

// What `git status --porcelain` shows for the worked example while the suggestions run: the
// two tracked edits and nothing else, so the facts extracted after them stay fresh.
const EDITED_TREE = [' M backend/src/Controllers/CatalogController.cs', ' M backend/src/Endpoints/ReplayEndpoints.cs'];

let example;
const suggested = [];

function git(...args) {
  return gitIn(example, ...args);
}

function gitIn(cwd, ...args) {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

function treeStatus() {
  return git('status', '--porcelain').split('\n').filter((entry) => entry !== '');
}

before(() => {
  example = join(realpathSync(mkdtempSync(join(tmpdir(), 'flowtrace-next-'))), 'demo shop');
  cpSync(join(REPO_ROOT, 'examples', 'demo-shop'), example, {
    recursive: true,
    filter: (source) => !source.split(/[\\/]/).includes('out'),
  });
  mkdirSync(join(example, 'my areas'));
  writeFileSync(join(example, GAPS), 'POST orders/v1/checkout\nPOST orders/v1/replay\nGET catalog/v1/products/{productId}\n');
  writeFileSync(join(example, FULL), 'GET catalog/v1/products\n');
  mkdirSync(join(example, 'inventory'));
  writeFileSync(join(example, INVENTORY), 'shop,**\n');
  const base = JSON.parse(readFileSync(join(example, CONFIG), 'utf8'));
  writeFileSync(join(example, 'with readiness.json'), `${JSON.stringify({ ...base, readiness: { areas: INVENTORY } }, null, 2)}\n`);
  writeFileSync(join(example, 'with missing readiness.json'), `${JSON.stringify({ ...base, readiness: { areas: 'inventory/none.txt' } }, null, 2)}\n`);
  writeFileSync(join(example, '.gitignore'), 'out/\n*.baseline.json\n');
  git('init', '-q');
  git('config', 'user.email', 'selftest@example.invalid');
  git('config', 'user.name', 'flowtrace selftest');
  git('add', '-A');
  git('commit', '-q', '-m', 'initial');
  const extracted = runCli(['extract', '--config', CONFIG], { cwd: example });
  assert.equal(extracted.status, 0, extracted.stderr);
  // A baseline is written only over facts that match the source, so it is taken before the
  // edit and put beside the area by the runs that want it.
  const written = runCli(['check', '--area', GAPS, '--write-baseline', '--config', CONFIG], { cwd: example });
  assert.equal(written.status, 0, written.stderr);
  renameSync(join(example, BASELINE), join(example, '..', KEPT_BASELINE));
  appendFileSync(join(example, 'backend/src/Endpoints/ReplayEndpoints.cs'), '\n// changed\n');
  appendFileSync(join(example, 'backend/src/Controllers/CatalogController.cs'), '\n// changed\n');
  // Facts taken before the edit would make the compare run refuse the tree as stale (exit 4).
  const refreshed = runCli(['extract', '--config', CONFIG], { cwd: example });
  assert.equal(refreshed.status, 0, refreshed.stderr);
});

after(() => {
  if (example) rmSync(join(example, '..'), { recursive: true, force: true });
});

function withBaseline(run) {
  copyFileSync(join(example, '..', KEPT_BASELINE), join(example, BASELINE));
  try {
    return run();
  } finally {
    rmSync(join(example, BASELINE), { force: true });
  }
}

function cli(args) {
  return runCli(args, { cwd: example });
}

/** The trailer lines at the end of `text`, and what comes before them. */
function trailer(text) {
  const lines = text.replace(/\n$/, '').split('\n');
  let start = lines.length;
  while (start > 0 && lines[start - 1].startsWith('next: ')) start -= 1;
  return { body: lines.slice(0, start).join('\n'), next: lines.slice(start) };
}

function line(argv) {
  return `next: flowtrace ${argv.map(shellArgument).join(' ')}`;
}

/** The JSON `next` of a run and its text trailer, which name the same commands. */
function both(args, { stream = 'stdout' } = {}) {
  const json = cli([...args, '--json']);
  const text = cli(args);
  const next = JSON.parse(json.stdout).next;
  assert.ok(Array.isArray(next), `${args.join(' ')}: next is an array`);
  assert.deepEqual(trailer(text[stream]).next, next.map(({ argv }) => line(argv)), `${args.join(' ')}: text trailer`);
  for (const entry of next) suggested.push({ from: args, ...entry, line: line(entry.argv) });
  return { json, text, next };
}

test('Verb output AC-8: affected suggests scope for uncovered routes, and the JSON report gains next', () => {
  const { json, text, next } = both(['affected', '--area', GAPS, '--config', CONFIG]);
  assert.deepEqual(next, [{ argv: ['scope', '--area', GAPS, '--config', CONFIG], rule: 'uncovered-routes' }]);
  assert.equal(trailer(text.stdout).next[0], "next: flowtrace scope --area 'my areas/shop.txt' --config flowtrace.config.json");
  assert.equal(json.status, text.status);
  const report = JSON.parse(json.stdout);
  assert.ok(report.uncovered.length > 0);
  assert.equal(Object.keys(report).at(-1), 'next');
});

test('Verb output AC-8: affected suggests cover when --dotnet-filter prints the whole-suite line, on stderr', () => {
  const { json, text, next } = both(['affected', '--area', GAPS, '--dotnet-filter', '--config', CONFIG], { stream: 'stderr' });
  assert.equal(JSON.parse(json.stdout).dotnetFilter.expression, '');
  assert.deepEqual(
    next.map((entry) => entry.rule),
    ['uncovered-routes', 'whole-suite'],
  );
  assert.deepEqual(next[1].argv, ['cover', '--area', GAPS, '--config', CONFIG]);
  assert.equal(text.stdout, '', 'stdout keeps its one line, empty for the whole suite');
  assert.equal(trailer(text.stderr).next.length, 2, 'the trailer is the last of the stderr lines');
});

test('Verb output AC-8: under --playwright-args the trailer goes to stderr and stdout keeps its line', () => {
  const plain = cli(['affected', '--area', GAPS, '--playwright-args', '--config', CONFIG]);
  const { text, next } = both(['affected', '--area', GAPS, '--playwright-args', '--config', CONFIG], { stream: 'stderr' });
  assert.equal(next.length, 1);
  assert.equal(text.stdout, plain.stdout);
  assert.ok(!text.stdout.includes('next:'));
});

test('Verb output AC-8: affected suggests check when the area has a baseline beside it', () => {
  const { next } = withBaseline(() => both(['affected', '--area', GAPS, '--config', CONFIG]));
  assert.deepEqual(next.at(-1), { argv: ['check', '--area', GAPS, '--config', CONFIG], rule: 'baseline' });
});

test('Verb output AC-8: --all-routes gives no suggestion that needs --area, and no --config adds none', () => {
  const { next } = both(['affected', '--all-routes', '--config', CONFIG]);
  assert.deepEqual(next, []);
  const loose = JSON.parse(cli(['affected', '--area', GAPS, '--json']).stdout).next;
  assert.deepEqual(loose, [{ argv: ['scope', '--area', GAPS], rule: 'uncovered-routes' }]);
});

test('Verb output AC-9: scope suggests cover when a route has no automation', () => {
  const gaps = both(['scope', '--area', GAPS, '--config', CONFIG]);
  assert.deepEqual(gaps.next, [{ argv: ['cover', '--area', GAPS, '--config', CONFIG], rule: 'no-automation' }]);
  assert.ok(JSON.parse(gaps.json.stdout).routes.some((route) => route.automation === 'no'));
  const full = both(['scope', '--area', FULL, '--config', CONFIG]);
  assert.deepEqual(full.next, []);
  assert.equal(trailer(full.text.stdout).next.length, 0);
});

test('Verb output AC-10: cover suggests cases and scaffold for a seed at level none', () => {
  const gaps = both(['cover', '--area', GAPS, '--config', CONFIG]);
  assert.deepEqual(gaps.next, [
    { argv: ['cases', '--area', GAPS, '--config', CONFIG], rule: 'seed-none' },
    { argv: ['scaffold', '--area', GAPS, '--config', CONFIG], rule: 'seed-none' },
  ]);
  assert.deepEqual(both(['cover', '--area', FULL, '--config', CONFIG]).next, []);
});

test('Verb output AC-10: cover suggests readiness when readiness.areas names a file that exists', () => {
  const keyed = both(['cover', '--area', FULL, '--config', 'with readiness.json']);
  assert.deepEqual(keyed.next, [
    { argv: ['readiness', '--areas', join(example, INVENTORY), '--config', 'with readiness.json'], rule: 'readiness-areas' },
  ]);
  assert.deepEqual(both(['cover', '--area', FULL, '--config', 'with missing readiness.json']).next, []);
  const md = join(example, '..', 'cover.md');
  const withMd = cli(['cover', '--area', FULL, '--md', md, '--config', 'with readiness.json']);
  const lines = withMd.stdout.replace(/\n$/, '').split('\n');
  assert.match(lines.at(-2), /^markdown -> /);
  assert.equal(lines.at(-1), keyed.text.stdout.replace(/\n$/, '').split('\n').at(-1));
});

test('Verb output AC-11: each suggestion runs verbatim and never exits 2, and its quoted line runs through sh', () => {
  const rules = new Set(suggested.map((entry) => entry.rule));
  assert.deepEqual([...rules].sort(), ['baseline', 'no-automation', 'readiness-areas', 'seed-none', 'uncovered-routes', 'whole-suite']);
  const seen = new Set();
  for (const { argv, line: text, rule } of suggested) {
    if (seen.has(text)) continue;
    seen.add(text);
    const runBoth = () => {
      assert.deepEqual(treeStatus(), EDITED_TREE, `${rule}: the tree holds the edits the facts were extracted from`);
      const direct = cli(argv);
      const command = text.replace(/^next: flowtrace /, `${shellArgument(process.execPath)} ${shellArgument(CLI)} `);
      const shell = spawnSync('sh', ['-c', command], { cwd: example, encoding: 'utf8' });
      if (rule === 'baseline') {
        // A fresh comparison over an unchanged baseline finds no regression.
        assert.equal(direct.status, 0, `${rule} ${argv.join(' ')}: exit ${direct.status}\n${direct.stdout}${direct.stderr}`);
        assert.match(direct.stdout, /^check .* — no regression \(/m, `${rule}: the no-regression line`);
      } else {
        assert.ok([0, 3, 4].includes(direct.status), `${rule} ${argv.join(' ')}: exit ${direct.status}\n${direct.stderr}`);
      }
      assert.equal(shell.status, direct.status, `${rule} through sh: ${shell.stderr}`);
      assert.deepEqual(treeStatus(), EDITED_TREE, `${rule}: the run writes nothing into the tree`);
    };
    if (rule === 'baseline') withBaseline(runBoth);
    else runBoth();
  }
  assert.ok([...seen].some((text) => text.includes("'my areas/shop.txt'")), 'a quoted area path ran through sh');
});

const REGRESSION_AREA = 'areas.txt';

test('Verb output AC-11: baseline suggestion reports a coverage regression', (t) => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'flowtrace-regression-')));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const here = (args) => runCli(args, { cwd: scratch });
  cpSync(join(REPO_ROOT, 'examples', 'demo-shop'), scratch, {
    recursive: true,
    filter: (source) => !source.split(/[\\/]/).includes('out'),
  });
  writeFileSync(join(scratch, REGRESSION_AREA), 'GET catalog/v1/products\nPOST orders/v1/checkout\n');
  writeFileSync(join(scratch, '.gitignore'), 'out/\n*.baseline.json\n');
  gitIn(scratch, 'init', '-q');
  gitIn(scratch, 'config', 'user.email', 'selftest@example.invalid');
  gitIn(scratch, 'config', 'user.name', 'flowtrace selftest');
  gitIn(scratch, 'add', '-A');
  gitIn(scratch, 'commit', '-q', '-m', 'initial');
  const first = here(['extract', '--config', CONFIG]);
  assert.equal(first.status, 0, first.stderr);
  const written = here(['check', '--area', REGRESSION_AREA, '--write-baseline', '--config', CONFIG]);
  assert.equal(written.status, 0, written.stderr);

  // The checkout spec is the only automation of its route. Removing it at the same HEAD and
  // extracting again leaves facts that match the tree, so only the coverage differs.
  rmSync(join(scratch, 'e2e', 'tests', 'checkout.spec.ts'));
  const second = here(['extract', '--config', CONFIG]);
  assert.equal(second.status, 0, second.stderr);

  const report = JSON.parse(here(['affected', '--area', REGRESSION_AREA, '--json', '--config', CONFIG]).stdout);
  const entry = report.next.find((candidate) => candidate.rule === 'baseline');
  assert.deepEqual(entry && entry.argv, ['check', '--area', REGRESSION_AREA, '--config', CONFIG]);

  const run = here(entry.argv);
  assert.equal(run.status, 1, `exit ${run.status}\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /^check areas — 3 regressions against the committed baseline$/m);
  assert.match(run.stdout, /^ {2}totals\.seedsObserved: 6 -> 2$/m);
  assert.match(run.stdout, /^ {2}totals\.observed: 2 -> 1$/m);
  assert.match(run.stdout, /^ {2}POST orders\/v1\/checkout: .*route -> none$/m);
});

test('Verb output AC-11: an argument with a quote, a space or a dollar sign is quoted for a POSIX shell', () => {
  assert.equal(shellArgument('areas/shop.txt'), 'areas/shop.txt');
  assert.equal(shellArgument('a b'), "'a b'");
  assert.equal(shellArgument("it's"), "'it'\\''s'");
  assert.equal(shellArgument('$HOME'), "'$HOME'");
  assert.equal(shellArgument(''), "''");
  const echoed = spawnSync('sh', ['-c', `printf '%s' ${shellArgument("a 'b' $c \"d\"")}`], { encoding: 'utf8' });
  assert.equal(echoed.stdout, "a 'b' $c \"d\"");
});
