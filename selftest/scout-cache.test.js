import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { CACHE_DIR, CACHE_FORMAT, createScoutCache } from '../lib/scout-cache.js';
import { ANSWER_EXITS, createScout } from '../lib/scout.js';
import { CASES, CONFIG, INVOCATIONS, caseRunner, shape } from './corpus/buoy-signals/pinned.mjs';
import { CLI, REPO_ROOT } from './helpers.js';

const FIXTURE = join(REPO_ROOT, 'selftest', 'corpus', 'buoy-signals');
const LOOKUPS = JSON.parse(readFileSync(join(FIXTURE, 'expected', 'lookups.json'), 'utf8'));
const FIXTURE_COMMIT = {
  GIT_AUTHOR_NAME: 'flowtrace selftest',
  GIT_AUTHOR_EMAIL: 'selftest@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'flowtrace selftest',
  GIT_COMMITTER_EMAIL: 'selftest@example.invalid',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};
const FIXTURE_GIT = ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];
const OUT_TEXT = ['outbound:', '  uses-type (1):', '    Backend/A.cs:4  uses-type  -> Backend/B.cs', ''].join('\n');
const INDEX_CHANGED = 'devscout: index for backend changed while this query ran, or a map is running or was interrupted — re-run the query, or rebuild with devscout map\n';

function tempDir(t, prefix = 'flowtrace-scout-cache-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, ...args) {
  const result = spawnSync('git', [...FIXTURE_GIT, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...FIXTURE_COMMIT } });
  assert.equal(result.status, 0, `git ${args[0]}: ${result.stderr}`);
  return result.stdout;
}

/** The published freshness record a `map` writes, in the git common directory of `root`. */
function publish(root, generation, fields = {}) {
  const common = resolve(root, git(root, 'rev-parse', '--git-common-dir').trim());
  mkdirSync(join(common, 'scout'), { recursive: true });
  const record = {
    format: 'devscout-index-state',
    version: 2,
    state: 'published',
    owner: common,
    generation,
    indexed_head: null,
    scope: [],
    indexed_at: '2026-01-01T00:00:00Z',
    file_count: 0,
    dirty_at_map: [],
    config_inputs: {},
    artifacts: {},
    ...fields,
  };
  writeFileSync(join(common, 'scout', 'index-state.json'), JSON.stringify(record));
}

function writeRecord(root, text) {
  const common = resolve(root, git(root, 'rev-parse', '--git-common-dir').trim());
  mkdirSync(join(common, 'scout'), { recursive: true });
  writeFileSync(join(common, 'scout', 'index-state.json'), text);
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('FLOWTRACE_') || key.startsWith('SCOUT_')) delete env[key];
  return { ...env, ...extra };
}

function runCli(dir, args, env = {}, config = CONFIG) {
  const result = spawnSync(process.execPath, [CLI, ...args, '--config', config], { cwd: dir, encoding: 'utf8', env: cleanEnv(env) });
  if (result.error) throw result.error;
  return { status: result.status, stdout: unroot(result.stdout, dir), stderr: unroot(result.stderr, dir) };
}

function unroot(text, dir) {
  return String(text).split(dir).join('<ROOT>');
}

/** A copy of the buoy-signals fixture with its git baseline, facts and join. */
function prepare(t) {
  const dir = tempDir(t, 'flowtrace-scout-cache-fixture-');
  cpSync(FIXTURE, dir, { recursive: true, filter: (source) => !source.startsWith(join(FIXTURE, 'expected')) });
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'fixture');
  for (const command of ['extract', 'join']) {
    const run = runCli(dir, [command]);
    assert.equal(run.status, 0, `${command}: ${run.stderr}`);
  }
  return dir;
}

function readLog(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => {
    const entry = JSON.parse(line);
    return `${entry.cwd} ${entry.args.join(' ')}`;
  });
}

/** Every file under `dir` except `.git`, the logs and the cache, with the fixture folder as `<ROOT>`. */
function tree(dir, prefix = '') {
  const files = {};
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.name === '.git' || entry.name.endsWith('.log') || rel === `out/${CACHE_DIR}`) continue;
    if (entry.isDirectory()) Object.assign(files, tree(dir, rel));
    else files[rel] = unroot(readFileSync(join(dir, rel), 'utf8'), dir);
  }
  return files;
}

function cacheFiles(outDir) {
  const dir = join(outDir, CACHE_DIR);
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** A git repository root, a scout binary on disk and an out folder for in-process invocations. */
function bench(t) {
  const dir = tempDir(t);
  const root = join(dir, 'repo');
  mkdirSync(root);
  git(root, 'init', '-q');
  publish(root, 'g1');
  const bin = join(dir, 'scout');
  writeFileSync(bin, '#!/bin/sh\nexit 0\n');
  chmodSync(bin, 0o755);
  return { dir, root, bin, out: join(dir, 'out') };
}

const ANSWER = { status: 0, signal: null, error: null, stdout: OUT_TEXT, stderr: '' };

/**
 * One invocation in this process: one store, one wrapper, one pass loop over `ask`, then the
 * write. Gives the answers and the lookups that started a process.
 */
async function invocation({
  root, bin, out, env = {}, answer = () => ANSWER, ask = (lookups) => lookups.outbound(root, 'HarborBridge'), roots = [root],
  concurrency, runBatch,
}) {
  const calls = [];
  const store = createScoutCache({ outDir: out, bin, env: { PATH: process.env.PATH, ...env } });
  const scout = createScout({
    bin,
    outDir: out,
    repos: roots.map((path) => ({ id: path, kind: 'backend', root: path, scout: true })),
    ...(concurrency === undefined ? {} : { concurrency }),
    ...(runBatch === undefined ? {} : { runBatch }),
    runAsync: async (command, args, options) => {
      calls.push(`${options.cwd} ${args.join(' ')}`);
      const result = answer(args, options);
      if (result instanceof Error) throw result;
      return result;
    },
    store,
  });
  const result = await scout.passes(ask);
  store.persist();
  return { result, calls };
}

test('Scout lookup cache AC-16: scope, cover and trace on one area start no process for a lookup an earlier verb answered', (t) => {
  const cached = prepare(t);
  publish(cached, 'generation-1');
  const plain = prepare(t);
  const verbs = ['scope', 'cover', 'trace-area'].map((name) => INVOCATIONS.find((item) => item.name === name));
  const seen = [];
  const plainSeen = [];
  const before = { cached: tree(cached), plain: tree(plain) };
  for (const [index, verb] of verbs.entries()) {
    const cachedLog = join(cached, `lookups-${index}.log`);
    const plainLog = join(plain, `lookups-${index}.log`);
    const withCache = runCli(cached, verb.args, { FLOWTRACE_STUB_LOG: cachedLog });
    const without = runCli(plain, verb.args, { FLOWTRACE_STUB_LOG: plainLog });
    assert.deepEqual(withCache, without, `${verb.name} prints what a run with no cache prints`);
    const lookups = readLog(cachedLog).map((line) => unroot(line, cached));
    if (index === 0) assert.ok(lookups.length > 0, 'the first verb asks the index');
    for (const lookup of lookups) assert.ok(!seen.includes(lookup), `${verb.name} asked again: ${lookup}`);
    seen.push(...lookups);
    plainSeen.push(...readLog(plainLog).map((line) => unroot(line, plain)));
  }
  assert.ok(plainSeen.length > new Set(plainSeen).size, 'with no cache the verbs ask some lookups again');
  const written = (dir, earlier) => Object.fromEntries(Object.entries(tree(dir)).filter(([rel, body]) => earlier[rel] !== body));
  const cachedWrites = written(cached, before.cached);
  assert.ok(Object.keys(cachedWrites).length > 0, 'the verbs write files');
  assert.deepEqual(cachedWrites, written(plain, before.plain), 'every written file equals a run with no cache');
  assert.deepEqual(Object.keys(before.cached).filter((rel) => !(rel in tree(cached))), [], 'no file removed');
  assert.equal(cacheFiles(join(cached, 'out')).length, 1, 'one cache file for the one indexed root');
  assert.deepEqual(cacheFiles(join(plain, 'out')), [], 'a root with no record keeps nothing');
});

test('Scout lookup cache AC-17: a change of each key part runs the lookup again', async (t) => {
  const changes = {
    'the lookup arguments': (b) => ({ ask: (lookups) => lookups.outbound(b.root, 'SignalRelay') }),
    'the root': (b) => {
      const other = join(b.dir, 'other');
      mkdirSync(other);
      git(other, 'init', '-q');
      publish(other, 'g1');
      return { roots: [other], ask: (lookups) => lookups.outbound(other, 'HarborBridge') };
    },
    'the index generation': (b) => {
      publish(b.root, 'g2');
      return {};
    },
    'the binary path': (b) => {
      const copy = join(b.dir, 'scout-copy');
      copyFileSync(b.bin, copy);
      chmodSync(copy, 0o755);
      utimesSync(copy, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
      return { bin: copy };
    },
    'the binary size': (b) => {
      appendFileSync(b.bin, '# one more line\n');
      utimesSync(b.bin, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
      return {};
    },
    'the binary modification time': (b) => {
      utimesSync(b.bin, new Date('2026-02-01T00:00:00Z'), new Date('2026-02-01T00:00:00Z'));
      return {};
    },
    'a SCOUT_ value flowtrace does not force': () => ({ env: { SCOUT_EXPERIMENTAL: 'other' } }),
  };
  for (const [part, change] of Object.entries(changes)) {
    await t.test(part, async (st) => {
      const b = bench(st);
      utimesSync(b.bin, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
      assert.equal((await invocation(b)).calls.length, 1);
      assert.equal((await invocation(b)).calls.length, 0, 'an unchanged key is answered from the cache');
      assert.equal((await invocation({ ...b, ...change(b) })).calls.length, 1);
    });
  }
  await t.test('a SCOUT_ value flowtrace forces', async (st) => {
    const b = bench(st);
    assert.equal((await invocation(b)).calls.length, 1);
    const forced = await invocation({ ...b, env: { SCOUT_REGISTRY: join(b.dir, 'elsewhere.json'), SCOUT_CONTENT_DB: join(b.dir, 'elsewhere.db') } });
    assert.equal(forced.calls.length, 0, 'the forced values are not part of the key');
  });
});

const KEPT = {
  outbound: ['edges', 'no symbol matches'],
  inbound: ['edges', 'exit 3 with a payload', 'exit 3 with an empty payload'],
  impact: ['edges', 'exit 3 with a payload', 'exit 3 with an empty payload'],
};
const ARGUMENTS = {
  outbound: (lookups, root) => lookups.outbound(root, 'ZoneWatchersController'),
  inbound: (lookups, root) => lookups.inbound(root, 'ZoneWatchersController'),
  impact: (lookups, root) => lookups.impact(root, 'src/Services/ZoneReadingService.cs', { hops: 3, noIface: true }),
};

test('Scout lookup cache AC-18: only a classified answer is kept, and each answer is the base answer', async (t) => {
  for (const [kind, cases] of Object.entries(CASES)) {
    for (const item of cases) {
      await t.test(`${kind}: ${item.name}`, async (st) => {
        const b = bench(st);
        const runner = caseRunner(item);
        const answer = () => (item.throws ? new Error('cannot start') : { stderr: '', ...item.result });
        const ask = (lookups) => ARGUMENTS[kind](lookups, b.root);
        const first = await invocation({ ...b, answer, ask });
        const { calls, ...base } = LOOKUPS.cases[kind][item.name];
        assert.deepEqual(shape(first.result), base, 'the base answer');
        const again = await invocation({ ...b, answer, ask });
        assert.deepEqual(shape(again.result), base, 'the base answer on the next invocation');
        assert.equal(again.calls.length, KEPT[kind].includes(item.name) ? 0 : 1, 'kept only when it is an answer');
        assert.equal(runner.calls.length, 0);
      });
    }
  }
  await t.test('a lookup whose stderr says the index changed while it ran', async (st) => {
    const b = bench(st);
    const answer = () => ({ ...ANSWER, stderr: INDEX_CHANGED });
    const first = await invocation({ ...b, answer });
    assert.equal(first.result.length, 1, 'the base reads the answer and ignores the line');
    assert.equal((await invocation({ ...b, answer })).calls.length, 1);
    assert.deepEqual(cacheFiles(b.out), []);
  });
  await t.test('the synchronous lookups keep and read the same answers', async (st) => {
    const b = bench(st);
    const sync = () => {
      const calls = [];
      const store = createScoutCache({ outDir: b.out, bin: b.bin, env: { PATH: process.env.PATH } });
      const scout = createScout({
        bin: b.bin, outDir: b.out, repos: [{ id: 'api', kind: 'backend', root: b.root, scout: true }], store,
        run: (command, args) => { calls.push(args.join(' ')); return ANSWER; },
      });
      const edges = scout.outbound(b.root, 'HarborBridge');
      store.persist();
      return { edges, calls };
    };
    assert.equal(sync().calls.length, 1);
    const again = sync();
    assert.equal(again.calls.length, 0);
    assert.deepEqual(shape(again.edges), (({ calls, ...rest }) => rest)(LOOKUPS.cases.outbound.edges));
  });
});

// The frozen cases give "no symbol matches" with exit 0, but `refs <symbol> --out` exits 3 for it.
const NO_MATCH_EXIT_3 = { status: 3, signal: null, error: null, stdout: 'no symbol matches\n', stderr: '' };
const REPLY_EXITS = [0, 1, 2, 3, 4, 127];
const EXTRA_REPLIES = {
  outbound: [
    { name: 'a cut section', result: { stdout: OUT_TEXT.slice(0, 40) } },
    { name: 'a header only', result: { stdout: 'outbound:\n  uses-type (1):\n' } },
  ],
  inbound: [],
  impact: [],
};

test('Scout lookup cache AC-18: a lookup is kept on every exit its classifier reads as an answer', async (t) => {
  assert.deepEqual(Object.keys(ANSWER_EXITS).sort(), Object.keys(CASES).sort(), 'each lookup kind has a row and frozen cases');
  for (const [kind, cases] of Object.entries(CASES)) {
    const replies = [...cases, ...EXTRA_REPLIES[kind]].filter((item) => !item.throws && !item.result.signal && !item.result.error);
    for (const item of replies) {
      await t.test(`${kind}: ${item.name}`, async (st) => {
        const b = bench(st);
        const ask = (lookups) => ARGUMENTS[kind](lookups, b.root);
        for (const status of REPLY_EXITS) {
          const answer = () => ({ stderr: '', signal: null, error: null, ...item.result, status });
          const out = join(b.dir, `out-${status}`);
          const first = await invocation({ ...b, out, answer, ask });
          const again = await invocation({ ...b, out, answer, ask });
          assert.deepEqual(shape(again.result), shape(first.result), `exit ${status}: a kept answer is the classified answer`);
          assert.equal(Boolean(again.result.noMatch), Boolean(first.result.noMatch), `exit ${status}: a kept answer keeps noMatch`);
          assert.equal(again.calls.length, shape(first.result).unavailable ? 1 : 0, `exit ${status}: kept when its classifier reads an answer`);
        }
      });
    }
  }
});

test('Scout lookup cache AC-18: an outbound no-match reply with exit 3 is kept on each way a lookup runs', async (t) => {
  const noMatch = (result) => {
    assert.equal(result.noMatch, true);
    assert.equal(result.length, 0);
    assert.deepEqual(result.counts, {});
    assert.equal(Boolean(result.unavailable), false);
  };
  await t.test('one process for each lookup', async (st) => {
    const b = bench(st);
    const answer = () => NO_MATCH_EXIT_3;
    const first = await invocation({ ...b, answer, concurrency: 1 });
    noMatch(first.result);
    assert.equal(first.calls.length, 1);
    const again = await invocation({ ...b, answer, concurrency: 1 });
    noMatch(again.result);
    assert.equal(again.calls.length, 0, 'the next invocation starts no process');
  });
  await t.test('a record of one batch', async (st) => {
    const b = bench(st);
    const batches = [];
    const runBatch = async (command, argvs) => {
      batches.push(argvs);
      return { results: argvs.map(() => NO_MATCH_EXIT_3), refused: false };
    };
    const ask = (lookups) => ['HarborBridge', 'SignalRelay'].map((name) => lookups.outbound(b.root, name));
    const first = await invocation({ ...b, concurrency: 2, runBatch, ask });
    first.result.forEach(noMatch);
    assert.equal(batches.length, 1, 'the lookups ran as one batch');
    const again = await invocation({ ...b, concurrency: 2, runBatch, ask });
    again.result.forEach(noMatch);
    assert.equal(batches.length, 1, 'the next invocation starts no batch');
    assert.equal(again.calls.length, 0, 'and no process');
  });
  await t.test('the synchronous lookup', (st) => {
    const b = bench(st);
    const sync = () => {
      const calls = [];
      const store = createScoutCache({ outDir: b.out, bin: b.bin, env: { PATH: process.env.PATH } });
      const scout = createScout({
        bin: b.bin, outDir: b.out, repos: [{ id: 'api', kind: 'backend', root: b.root, scout: true }], store,
        run: (command, args) => { calls.push(args.join(' ')); return NO_MATCH_EXIT_3; },
      });
      const edges = scout.outbound(b.root, 'HarborBridge');
      store.persist();
      return { edges, calls };
    };
    const first = sync();
    noMatch(first.edges);
    assert.equal(first.calls.length, 1);
    const again = sync();
    noMatch(again.edges);
    assert.equal(again.calls.length, 0);
  });
  const refused = {
    'with the index-changed line on stderr': { ...NO_MATCH_EXIT_3, stderr: INDEX_CHANGED },
    'ended by a signal': { ...NO_MATCH_EXIT_3, status: null, signal: 'SIGTERM' },
    'with a start error': { ...NO_MATCH_EXIT_3, status: null, error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) },
    'with no reply': { ...NO_MATCH_EXIT_3, stdout: '' },
  };
  for (const [name, reply] of Object.entries(refused)) {
    await t.test(`a reply ${name} is not kept`, async (st) => {
      const b = bench(st);
      const answer = () => reply;
      await invocation({ ...b, answer });
      assert.equal((await invocation({ ...b, answer })).calls.length, 1);
      assert.deepEqual(cacheFiles(b.out), []);
    });
  }
});

test('Scout lookup cache AC-16: scope, cover and trace start no process for an exit-3 no-match lookup an earlier verb answered', (t) => {
  const wrapperConfig = (dir) => {
    const wrapper = join(dir, 'scout', 'scout-exit3.sh');
    // `refs <symbol> --out` exits 3 for a symbol the index does not hold, as the real index does.
    writeFileSync(wrapper, [
      '#!/bin/sh',
      'here=$(dirname "$0")',
      'out=$("$here/scout-stub.mjs" "$@")',
      'status=$?',
      'printf "%s\\n" "$out"',
      'if [ "$status" = 0 ] && [ "$out" = "no symbol matches" ]; then',
      '  case "$*" in *--out*) echo "$*" >> "$FLOWTRACE_EXIT3_LOG"; exit 3 ;; esac',
      'fi',
      'exit "$status"',
      '',
    ].join('\n'));
    chmodSync(wrapper, 0o755);
    const name = 'harbor.exit3.config.json';
    const config = JSON.parse(readFileSync(join(dir, CONFIG), 'utf8'));
    config.scout.bin = 'scout/scout-exit3.sh';
    writeFileSync(join(dir, name), JSON.stringify(config));
    return name;
  };
  const cached = prepare(t);
  publish(cached, 'generation-1');
  const plain = prepare(t);
  const cachedConfig = wrapperConfig(cached);
  const plainConfig = wrapperConfig(plain);
  const exit3 = join(cached, 'exit3.log');
  const seen = [];
  for (const [index, name] of ['scope', 'cover', 'trace-area'].entries()) {
    const verb = INVOCATIONS.find((item) => item.name === name);
    const log = join(cached, `lookups-${index}.log`);
    const withCache = runCli(cached, verb.args, { FLOWTRACE_STUB_LOG: log, FLOWTRACE_EXIT3_LOG: exit3 }, cachedConfig);
    const without = runCli(plain, verb.args, { FLOWTRACE_STUB_LOG: join(plain, `lookups-${index}.log`), FLOWTRACE_EXIT3_LOG: join(plain, 'exit3.log') }, plainConfig);
    assert.deepEqual(withCache, without, `${name} prints what a run with no cache prints`);
    const lookups = readLog(log).map((line) => unroot(line, cached));
    for (const lookup of lookups) assert.ok(!seen.includes(lookup), `${name} asked again: ${lookup}`);
    seen.push(...lookups);
  }
  assert.ok(readFileSync(exit3, 'utf8').split('\n').filter(Boolean).length > 0, 'the index answered some lookup with exit 3');
});

test('Scout lookup cache AC-18: a root whose record cannot certify the run keeps nothing', async (t) => {
  const records = {
    'no record': (b) => rmSync(join(b.root, '.git', 'scout'), { recursive: true, force: true }),
    'an in-progress marker': (b) => writeRecord(b.root, JSON.stringify({
      format: 'devscout-index-state', version: 2, state: 'in-progress', owner: 'x', started_at: '2026-01-01T00:00:00Z',
    })),
    'a record that does not parse': (b) => writeRecord(b.root, '{"format":'),
    'a record of another format': (b) => publish(b.root, 'g1', { version: 1 }),
    'a record with no generation': (b) => publish(b.root, 'g1', { generation: null }),
  };
  for (const [name, change] of Object.entries(records)) {
    await t.test(name, async (st) => {
      const b = bench(st);
      change(b);
      const first = await invocation(b);
      assert.deepEqual(shape(first.result), (({ calls, ...rest }) => rest)(LOOKUPS.cases.outbound.edges));
      assert.equal((await invocation(b)).calls.length, 1);
      assert.deepEqual(cacheFiles(b.out), []);
    });
  }
  await t.test('a generation that changes while the invocation runs', async (st) => {
    const b = bench(st);
    const answer = () => {
      publish(b.root, 'g2');
      return ANSWER;
    };
    await invocation({ ...b, answer });
    assert.deepEqual(cacheFiles(b.out), []);
    assert.equal((await invocation(b)).calls.length, 1);
  });
  await t.test('a verb over a root with an in-progress marker prints what the base prints', (st) => {
    const marked = prepare(st);
    writeRecord(marked, JSON.stringify({ format: 'devscout-index-state', version: 2, state: 'in-progress', owner: 'x', started_at: 'y' }));
    const plain = prepare(st);
    const scope = INVOCATIONS.find((item) => item.name === 'scope');
    assert.deepEqual(runCli(marked, scope.args), runCli(plain, scope.args));
    assert.deepEqual(cacheFiles(join(marked, 'out')), []);
  });
});

test('Scout lookup cache AC-19: one file for each root, written once by rename, replaced when it cannot be read', async (t) => {
  await t.test('one file for each root, and no file before the write', async (st) => {
    const b = bench(st);
    const other = join(b.dir, 'other');
    mkdirSync(other);
    git(other, 'init', '-q');
    publish(other, 'g1');
    const answer = () => {
      assert.deepEqual(cacheFiles(b.out), [], 'nothing is written while the passes run');
      return ANSWER;
    };
    await invocation({ ...b, answer, roots: [b.root, other], ask: (lookups) => [lookups.outbound(b.root, 'A'), lookups.outbound(other, 'A')] });
    const files = cacheFiles(b.out);
    assert.equal(files.length, 2);
    for (const name of files) {
      assert.match(name, /^[0-9a-f]{32}\.json$/);
      const stored = JSON.parse(readFileSync(join(b.out, CACHE_DIR, name), 'utf8'));
      assert.equal(stored.format, CACHE_FORMAT);
      assert.equal(stored.generation, 'g1');
      assert.equal(Object.keys(stored.entries).length, 1);
      assert.ok(!JSON.stringify(stored).includes(process.env.PATH), 'no raw environment value');
    }
  });
  for (const [name, text] of [['a file that does not parse', '{"format":1,'], ['a file of another format version', null]]) {
    await t.test(name, async (st) => {
      const b = bench(st);
      await invocation(b);
      const [file] = cacheFiles(b.out);
      const path = join(b.out, CACHE_DIR, file);
      writeFileSync(path, text ?? JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), format: CACHE_FORMAT + 1 }));
      assert.equal((await invocation(b)).calls.length, 1, 'it reads as empty');
      const stored = JSON.parse(readFileSync(path, 'utf8'));
      assert.equal(stored.format, CACHE_FORMAT, 'and is replaced');
    });
  }
  await t.test('entries of another generation go when the file is written', async (st) => {
    const b = bench(st);
    await invocation(b);
    publish(b.root, 'g2');
    await invocation({ ...b, ask: (lookups) => lookups.outbound(b.root, 'SignalRelay') });
    const [file] = cacheFiles(b.out);
    const stored = JSON.parse(readFileSync(join(b.out, CACHE_DIR, file), 'utf8'));
    assert.equal(stored.generation, 'g2');
    assert.equal(Object.keys(stored.entries).length, 1);
  });
  await t.test('two invocations that write at the same time leave one complete file', async (st) => {
    const dir = prepare(st);
    publish(dir, 'generation-1');
    const scope = INVOCATIONS.find((item) => item.name === 'scope');
    const cover = INVOCATIONS.find((item) => item.name === 'cover');
    const runs = [scope, cover].map((verb) => new Promise((settle) => {
      const child = spawn(process.execPath, [CLI, ...verb.args, '--config', CONFIG], { cwd: dir, env: cleanEnv(), stdio: 'ignore' });
      child.on('close', settle);
    }));
    assert.deepEqual(await Promise.all(runs), [0, 0]);
    const files = readdirSync(join(dir, 'out', CACHE_DIR));
    assert.equal(files.length, 1, files.join(', '));
    const stored = JSON.parse(readFileSync(join(dir, 'out', CACHE_DIR, files[0]), 'utf8'));
    assert.equal(stored.format, CACHE_FORMAT);
    assert.ok(Object.keys(stored.entries).length > 0);
  });
});

test('Scout lookup cache AC-20: the scout guide documents the cache folder, the key, the keeping rules and how to clear it', () => {
  const text = readFileSync(join(REPO_ROOT, 'docs', 'scout.md'), 'utf8');
  for (const term of ['scout-cache', 'generation', 'index-state.json', 'SCOUT_', 'modification time', 'changed while this query ran']) {
    assert.ok(text.includes(term), term);
  }
  assert.match(text, /remove `?out\/scout-cache\/?`?/i);
});
