import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { LOOKUP_MAX_BUFFER, LOOKUP_TIMEOUT_MS, createScout } from '../lib/scout.js';
import { runBatchAsync, withBatchSwitch } from '../lib/scout-batch.js';
import { CHAINS, CONFIG, INVOCATIONS, shape } from './corpus/buoy-signals/pinned.mjs';
import {
  CHAIN, LATER_NAMES, NAMES, OVERFLOW_NAME, PEAK_NAMES,
} from './corpus/scout-batch/cases.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'bin', 'flowtrace.js');
const FIXTURE = join(HERE, 'corpus', 'buoy-signals');
const EXPECTED = join(FIXTURE, 'expected');
const STUB = join(HERE, 'corpus', 'scout-batch', 'batch-stub.mjs');
const BATCH_CONFIG = 'batch.config.json';
// The answers of the reconciliation base, one lookup at a time; `pin.mjs` writes them.
const BASE = JSON.parse(readFileSync(join(HERE, 'corpus', 'scout-batch', 'expected', 'answers.json'), 'utf8'));

// The fixture's head commit feeds a walk's status identity, so every input of it is fixed.
const FIXTURE_COMMIT = {
  GIT_AUTHOR_NAME: 'flowtrace selftest',
  GIT_AUTHOR_EMAIL: 'selftest@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'flowtrace selftest',
  GIT_COMMITTER_EMAIL: 'selftest@example.invalid',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};
const FIXTURE_GIT = ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];
const STUB_ENV = [
  'FLOWTRACE_STUB_LOG', 'FLOWTRACE_STUB_DELAY_MS', 'FLOWTRACE_STUB_BATCH', 'FLOWTRACE_STUB_BATCH_OUT',
  'FLOWTRACE_STUB_BATCH_ERR', 'FLOWTRACE_STUB_BATCH_CHAR', 'FLOWTRACE_SCOUT_CONCURRENCY', 'SCOUT_EXPERIMENTAL',
];

const scratch = [];
process.on('exit', () => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function makeDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

function readLog(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/** The processes the stub started as: `batches` with their lines, and `singles`. */
function processes(log) {
  const entries = readLog(log.replace(/\.log$/, '-batch.log'));
  return {
    batches: entries.filter((entry) => entry.args[0] === 'batch'),
    singles: entries.filter((entry) => entry.args[0] !== 'batch'),
    all: entries,
  };
}

function peak(entries) {
  const edges = entries.flatMap((entry) => [[entry.start, 1], [entry.end, -1]]);
  // An end and a start at the same millisecond do not overlap.
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let open = 0;
  let most = 0;
  for (const [, step] of edges) {
    open += step;
    most = Math.max(most, open);
  }
  return most;
}

/** Runs `body` with the stub variables of `vars` set, and every other stub variable unset. */
async function withEnv(vars, body) {
  const saved = Object.fromEntries(STUB_ENV.map((name) => [name, process.env[name]]));
  for (const name of STUB_ENV) delete process.env[name];
  Object.assign(process.env, vars);
  try {
    return await body();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function roots(count) {
  return Array.from({ length: count }, (_, index) => ({ id: `r${index}`, kind: 'backend', root: makeDir(`flowtrace-batch-root-${index}-`), scout: true }));
}

/** One pass that asks each named class of each root, the way a walk asks its outbound lookups. */
function askAll(scout, repos, names) {
  return scout.passes((lookups) => repos.map((repo) => names.map((name) => shape(lookups.outbound(repo.root, name)))));
}

/** A chain of passes: each class is asked only once the one before it has its answer. */
function askChain(scout, repo, names) {
  return scout.passes((lookups) => {
    const answers = [];
    for (const name of names) {
      const edges = lookups.outbound(repo.root, name);
      if (edges.unavailable && edges.reason === 'lookup pending') return answers;
      answers.push(shape(edges));
    }
    return answers;
  });
}

/** The base answers of `names` for each of `count` roots, in the shape `askAll` gives. */
function baseAnswers(names, count = 1) {
  return Array.from({ length: count }, () => names.map((name) => BASE[name]));
}

test('Scout batch AC-21: one batch for each root and pass, one argument list on each line', async () => {
  const repos = roots(2);
  const dir = makeDir('flowtrace-batch-ac21-');
  const log = join(dir, 'stub.log');
  const calls = [];
  const runBatch = (bin, argvs, options) => {
    calls.push({ cwd: options.cwd, argvs, experimental: options.env.SCOUT_EXPERIMENTAL });
    return runBatchAsync(bin, argvs, options);
  };
  await withEnv({ FLOWTRACE_STUB_BATCH: 'on', FLOWTRACE_STUB_LOG: log, SCOUT_EXPERIMENTAL: 'at' }, async () => {
    const scout = createScout({ bin: STUB, repos, concurrency: 4, runBatch });
    const answers = await askAll(scout, repos, NAMES);
    assert.deepEqual(answers, baseAnswers(NAMES, 2));
  });
  assert.deepEqual(calls.map((call) => call.cwd).sort(), repos.map((repo) => repo.root).sort(), 'one batch for each root');
  for (const call of calls) {
    assert.deepEqual(call.argvs, NAMES.map((name) => ['refs', name, '--out']), 'each line is the argument list of one lookup');
    assert.equal(call.experimental, 'at,batch', 'the batch child gets batch added to the inherited list');
  }
  const { batches, singles } = processes(log);
  assert.equal(batches.length, 2);
  assert.equal(singles.length, 0, 'every lookup had its record');
  for (const batch of batches) assert.deepEqual(batch.lines, NAMES.map((name) => ['refs', name, '--out']));
  const lines = readLog(log).map((entry) => `${entry.cwd}|${entry.args.join(' ')}`);
  assert.equal(new Set(lines).size, lines.length, 'each lookup ran once');
  assert.equal(lines.length, 2 * NAMES.length);

  const chainLog = join(dir, 'chain.log');
  await withEnv({ FLOWTRACE_STUB_BATCH: 'on', FLOWTRACE_STUB_LOG: chainLog }, async () => {
    const answers = await askChain(createScout({ bin: STUB, repos: [repos[0]], concurrency: 4 }), repos[0], CHAIN);
    assert.deepEqual(answers, CHAIN.map((name) => BASE[name]));
  });
  const chain = processes(chainLog).batches;
  assert.deepEqual(chain.map((batch) => batch.lines), CHAIN.map((name) => [['refs', name, '--out']]), 'one batch for each pass');
  assert.deepEqual([...new Set(chain.map((batch) => batch.experimental))], ['batch'], 'an unset list becomes batch');
});

test('Scout batch AC-21: the switch is added only where the list lacks it, and a single child keeps the inherited list', async () => {
  assert.equal(withBatchSwitch(undefined), 'batch');
  assert.equal(withBatchSwitch(''), 'batch');
  assert.equal(withBatchSwitch('at'), 'at,batch');
  assert.equal(withBatchSwitch('batch'), 'batch');
  assert.equal(withBatchSwitch('at,batch'), 'at,batch');
  assert.equal(withBatchSwitch(' batch ,at'), ' batch ,at');

  const [repo] = roots(1);
  for (const [mode, concurrency] of [['refuse', 4], ['on', 1]]) {
    const log = join(makeDir('flowtrace-batch-single-env-'), 'stub.log');
    await withEnv({ FLOWTRACE_STUB_BATCH: mode, FLOWTRACE_STUB_LOG: log, SCOUT_EXPERIMENTAL: 'at' }, () => askAll(createScout({ bin: STUB, repos: [repo], concurrency }), [repo], NAMES));
    const { singles } = processes(log);
    assert.equal(singles.length, NAMES.length, `${mode} at ${concurrency}: every lookup ran as its own process`);
    assert.deepEqual([...new Set(singles.map((single) => single.experimental))], ['at'], `${mode} at ${concurrency}: a single child keeps the inherited list`);
  }
});

/** The fixture with its git baseline and facts, made once for each diff state. */
const PREPARED = new Map();
function prepared(touch) {
  if (PREPARED.has(touch)) return PREPARED.get(touch);
  const dir = makeDir('flowtrace-batch-base-');
  cpSync(FIXTURE, dir, { recursive: true, filter: (source) => !source.startsWith(EXPECTED) });
  const git = (...args) => {
    const result = spawnSync('git', [...FIXTURE_GIT, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...FIXTURE_COMMIT } });
    assert.equal(result.status, 0, `git ${args[0]}: ${result.stderr}`);
  };
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');
  // The test configuration is no change of the checkout, or `affected` would list it.
  appendFileSync(join(dir, '.git', 'info', 'exclude'), `${BATCH_CONFIG}\n`);
  if (touch) {
    const target = join(dir, 'backend', 'src', 'Controllers', 'ZoneWatchersController.cs');
    writeFileSync(target, `${readFileSync(target, 'utf8')}// touched for the diff\n`);
  }
  for (const command of ['extract', 'join']) {
    const run = runCli([command], { cwd: dir, config: CONFIG });
    assert.equal(run.status, 0, `${command}: ${run.stderr}`);
  }
  PREPARED.set(touch, dir);
  return dir;
}

function runCli(args, { cwd, env = {}, config = BATCH_CONFIG }) {
  const clean = { ...process.env };
  for (const name of STUB_ENV) delete clean[name];
  const result = spawnSync(process.execPath, [CLI, ...args, '--config', config], { cwd, encoding: 'utf8', env: { ...clean, ...env } });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/**
 * The output with the checkout path as `<ROOT>` and the batch configuration under the name of
 * the pinned configuration: a next-command line repeats the `--config` argument it was run with.
 */
function unroot(text, dir) {
  return text.split(dir).join('<ROOT>').split(resolve(dir)).join('<ROOT>').split(BATCH_CONFIG).join(CONFIG);
}

function walkFiles(dir, prefix = '') {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.git' || entry.name.endsWith('.log')) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...walkFiles(join(dir, entry.name), rel));
    else if (entry.isFile()) files.push(rel);
  }
  return files;
}

function readFiles(dir) {
  return new Map(walkFiles(dir).map((rel) => [rel, readFileSync(join(dir, rel))]));
}

/** The files a run created, changed and removed, held against the pin of `name`. */
function assertPinnedFiles(name, dir, before, label) {
  const after = readFiles(dir);
  const changed = new Map([...after].filter(([rel, body]) => !before.has(rel) || !before.get(rel).equals(body)));
  const removed = [...before.keys()].filter((rel) => !after.has(rel)).sort();
  const filesDir = join(EXPECTED, name, 'files');
  const pinned = existsSync(filesDir) ? readFiles(filesDir) : new Map();
  for (const [rel, body] of pinned) {
    assert.ok(changed.has(rel), `${label} wrote no ${rel}`);
    assert.equal(unroot(changed.get(rel).toString('utf8'), dir), body.toString('utf8'), `${label} file ${rel}`);
  }
  for (const rel of changed.keys()) assert.ok(pinned.has(rel), `${label} wrote unexpected ${rel}`);
  const removedPin = join(EXPECTED, name, 'removed');
  assert.deepEqual(removed, existsSync(removedPin) ? readFileSync(removedPin, 'utf8').split('\n').filter(Boolean) : [], `${label} removed files`);
}

const PARITY_MODES = [
  { mode: 'answered', env: { FLOWTRACE_STUB_BATCH: 'on' } },
  { mode: 'refused', env: { FLOWTRACE_STUB_BATCH: 'refuse' } },
  { mode: 'limit 1', env: { FLOWTRACE_STUB_BATCH: 'on', FLOWTRACE_SCOUT_CONCURRENCY: '1' } },
];

test('Scout batch AC-22: every verb prints and writes its pin with answered batches, refused batches and at limit 1', () => {
  for (const invocation of INVOCATIONS) {
    for (const { mode, env } of PARITY_MODES) {
      const label = `${invocation.name} (${mode})`;
      const dir = makeDir(`flowtrace-batch-${invocation.name}-`);
      cpSync(prepared(Boolean(invocation.touch)), dir, { recursive: true });
      const config = JSON.parse(readFileSync(join(dir, CONFIG), 'utf8'));
      writeFileSync(join(dir, BATCH_CONFIG), `${JSON.stringify({ ...config, scout: { ...config.scout, bin: STUB } }, null, 2)}\n`);
      const before = readFiles(dir);
      const log = join(dir, 'stub.log');
      const run = runCli(invocation.args, { cwd: dir, env: { ...env, FLOWTRACE_STUB_LOG: log } });
      const pin = (file) => readFileSync(join(EXPECTED, invocation.name, file), 'utf8');
      assert.equal(run.status, Number(pin('status').trim()), `${label} exit status`);
      assert.equal(unroot(run.stdout, dir), pin('stdout'), `${label} stdout`);
      assert.equal(unroot(run.stderr, dir), pin('stderr'), `${label} stderr`);
      assertPinnedFiles(invocation.name, dir, before, label);

      const lookups = readLog(log);
      const keys = lookups.map((entry) => `${entry.cwd}|${entry.args.join(' ')}`);
      assert.equal(new Set(keys).size, keys.length, `${label} asked the index for each lookup once`);
      for (const chain of invocation.chains) {
        const links = CHAINS[chain].map((lookup) => {
          const entry = lookups.find((logged) => logged.args.join(' ') === lookup);
          assert.ok(entry, `${label} asked the index for ${lookup}`);
          return entry;
        });
        for (let at = 1; at < links.length; at += 1) {
          assert.ok(links[at].start >= links[at - 1].end, `${label} asked for ${CHAINS[chain][at]} only after ${CHAINS[chain][at - 1]} answered`);
        }
      }
      const { batches, singles } = processes(log);
      if (mode === 'answered') {
        assert.ok(batches.length > 0, `${label} sent batches`);
        assert.equal(singles.length, 0, `${label} ran no lookup on its own`);
      } else if (mode === 'refused') {
        assert.equal(batches.length, 1, `${label} sent one batch, and none after its refusal`);
      } else {
        assert.equal(batches.length, 0, `${label} sent no batch`);
        assert.equal(peak(singles), 1, `${label} ran one lookup at a time`);
      }
    }
  }
});

/** What one batch of the stub in `mode` leaves to single processes, by line number. */
const FALLBACK = {
  absent: [1, 2, 3],
  refuse: [1, 2, 3],
  signal: [2, 3],
  timeout: [2, 3],
  missing: [2],
  extra: [],
  garbled: [1],
  duplicate: [1],
  unusable: [1],
  'start error': [1, 2, 3],
};

test('Scout batch AC-23: only the lookups without a valid record run as single processes', async () => {
  for (const [mode, fallback] of Object.entries(FALLBACK)) {
    const [repo] = roots(1);
    const log = join(makeDir('flowtrace-batch-ac23-'), 'stub.log');
    const env = mode === 'absent' || mode === 'start error' ? {} : { FLOWTRACE_STUB_BATCH: mode };
    const runBatch = (bin, argvs, options) => {
      if (mode === 'start error') return runBatchAsync(join(repo.root, 'no-such-indexer'), argvs, options);
      if (mode === 'timeout') return runBatchAsync(bin, argvs, { ...options, timeout: 300 });
      return runBatchAsync(bin, argvs, options);
    };
    const answers = await withEnv({ ...env, FLOWTRACE_STUB_LOG: log }, () => askAll(createScout({ bin: STUB, repos: [repo], concurrency: 4, runBatch }), [repo], NAMES));
    assert.deepEqual(answers, baseAnswers(NAMES), `${mode}: the answers of the base commit`);
    const { singles } = processes(log);
    assert.deepEqual(
      singles.map((single) => single.args).sort(),
      fallback.map((line) => ['refs', NAMES[line - 1], '--out']).sort(),
      `${mode}: the single processes`,
    );
  }
});

test('Scout batch AC-23: after a refused batch the invocation sends no batch to that root, and other roots and invocations keep their own', async () => {
  const [first, second] = roots(2);
  const shared = new Set();
  for (const [mode, refused] of [['refuse', true], ['absent', true], ['missing', false]]) {
    const log = join(makeDir('flowtrace-batch-refusal-'), 'stub.log');
    const env = mode === 'absent' ? {} : { FLOWTRACE_STUB_BATCH: mode };
    await withEnv({ ...env, FLOWTRACE_STUB_LOG: log }, async () => {
      const refusals = mode === 'refuse' ? shared : new Set();
      const scout = createScout({ bin: STUB, repos: [first, second], concurrency: 4, batchRefusals: refusals });
      assert.deepEqual(await askChain(scout, first, CHAIN), CHAIN.map((name) => BASE[name]), `${mode}: the chain answers`);
      // A second wrapper of the same invocation shares the refusals, as the verbs share them.
      const again = createScout({ bin: STUB, repos: [first, second], concurrency: 4, batchRefusals: refusals });
      assert.deepEqual(await askAll(again, [first, second], LATER_NAMES), baseAnswers(LATER_NAMES, 2), `${mode}: the later answers`);
    });
    const { batches } = processes(log);
    const toFirst = batches.filter((batch) => batch.cwd === realpathSync(first.root));
    const toSecond = batches.filter((batch) => batch.cwd === realpathSync(second.root));
    if (refused) {
      assert.equal(toFirst.length, 1, `${mode}: one batch to the first root, and none after its refusal`);
      assert.equal(toSecond.length, 1, `${mode}: the second root sent its own batch`);
    } else {
      assert.equal(toFirst.length, CHAIN.length + 1, `${mode}: a batch with records is no refusal, so each pass batches again`);
    }
  }
  assert.ok(shared.has(resolve(first.root)) && shared.has(resolve(second.root)), 'each root that refused is in the shared set');

  const fresh = join(makeDir('flowtrace-batch-fresh-'), 'stub.log');
  await withEnv({ FLOWTRACE_STUB_BATCH: 'on', FLOWTRACE_STUB_LOG: fresh }, () => askAll(createScout({ bin: STUB, repos: [first], concurrency: 4 }), [first], NAMES));
  assert.equal(processes(fresh).batches.length, 1, 'a fresh invocation batches a root an earlier one saw refuse');
});

test('Scout batch AC-24: batches and single processes together stay within the limit, and limit 1 runs one at a time', async () => {
  const repos = roots(3);
  const names = PEAK_NAMES;
  for (const limit of [2, 1]) {
    const log = join(makeDir('flowtrace-batch-peak-'), 'stub.log');
    const answers = await withEnv({ FLOWTRACE_STUB_BATCH: 'missing', FLOWTRACE_STUB_DELAY_MS: '150', FLOWTRACE_STUB_LOG: log }, () => askAll(createScout({ bin: STUB, repos, concurrency: limit }), repos, names));
    assert.deepEqual(answers, baseAnswers(names, repos.length), `limit ${limit}: the base answers`);
    const { batches, singles, all } = processes(log);
    if (limit === 1) {
      assert.equal(batches.length, 0, 'limit 1 sends no batch');
      assert.equal(singles.length, repos.length * names.length);
      assert.equal(peak(all), 1, 'limit 1 runs one process at a time');
    } else {
      assert.equal(batches.length, repos.length, 'one batch for each root');
      assert.equal(singles.length, repos.length * 2, 'the even lines ran on their own');
      assert.equal(peak(all), limit, `the peak reaches and stays within ${limit}`);
    }
  }
});

test('Scout batch AC-24: a batch gets the lookup timeout once for each line', async () => {
  const [repo] = roots(1);
  const seen = [];
  const runBatch = (bin, argvs, options) => {
    seen.push({ timeout: options.timeout, lines: argvs.length });
    return runBatchAsync(bin, argvs, {
      ...options,
      setTimer: (fire, ms) => {
        seen.push({ armed: ms });
        return setTimeout(fire, 1e9);
      },
    });
  };
  await withEnv({ FLOWTRACE_STUB_BATCH: 'on' }, () => askAll(createScout({ bin: STUB, repos: [repo], concurrency: 4, runBatch }), [repo], NAMES));
  assert.deepEqual(seen, [{ timeout: LOOKUP_TIMEOUT_MS, lines: NAMES.length }, { armed: LOOKUP_TIMEOUT_MS * NAMES.length }]);
});

test('Scout batch AC-24: a record above the limit of one lookup gives the overflow result, counted over both streams', async () => {
  const [repo] = roots(1);
  const argvs = [['refs', 'HarborBridge', '--out'], ['refs', 'NoSuchClass', '--out']];
  const overflow = (result) => result && result.status === null && result.error && result.error.code === 'ENOBUFS';
  const cases = [
    { out: 101, err: 0, char: 'x', over: true },
    { out: 60, err: 41, char: 'x', over: true },
    { out: 60, err: 40, char: 'x', over: false },
    { out: 51, err: 0, char: 'é', over: true },
    { out: 50, err: 0, char: 'é', over: false },
  ];
  for (const item of cases) {
    const outcome = await withEnv({
      FLOWTRACE_STUB_BATCH: 'oversize', FLOWTRACE_STUB_BATCH_OUT: String(item.out), FLOWTRACE_STUB_BATCH_ERR: String(item.err), FLOWTRACE_STUB_BATCH_CHAR: item.char,
    }, () => runBatchAsync(STUB, argvs, { cwd: repo.root, env: { ...process.env, SCOUT_EXPERIMENTAL: 'batch' }, timeout: LOOKUP_TIMEOUT_MS, maxBuffer: 100 }));
    const label = `${item.out}+${item.err} of ${item.char}`;
    assert.equal(overflow(outcome.results[0]), item.over, `${label}: overflow`);
    if (!item.over) assert.equal(outcome.results[0].stdout, item.char.repeat(item.out), `${label}: the record's own output`);
    assert.equal(outcome.results[1].status, 0, `${label}: the other line keeps its record`);
  }

  const wire = await withEnv({ FLOWTRACE_STUB_BATCH: 'oversize', FLOWTRACE_STUB_BATCH_OUT: '400' }, () => runBatchAsync(STUB, argvs, {
    cwd: repo.root, env: { ...process.env, SCOUT_EXPERIMENTAL: 'batch' }, timeout: LOOKUP_TIMEOUT_MS, maxBuffer: LOOKUP_MAX_BUFFER, maxLine: 300,
  }));
  assert.equal(wire.results[0], null, 'a wire line above the line limit is not read');
  assert.equal(wire.results[1].status, 0, 'the next line is read');

  const batched = await withEnv({ FLOWTRACE_STUB_BATCH: 'oversize', FLOWTRACE_STUB_BATCH_OUT: String(LOOKUP_MAX_BUFFER + 1) }, () => createScout({ bin: STUB, repos: [repo], concurrency: 4 }).passes((lookups) => shape(lookups.outbound(repo.root, 'HarborBridge'))));
  assert.deepEqual(batched, BASE[OVERFLOW_NAME], 'a record above 32 MiB gives the overflow result of one lookup');
});
