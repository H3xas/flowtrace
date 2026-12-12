/**
 * `scripts/verify.mjs` is the one command CI runs, so what it promises is narrow enough to
 * test directly: the suite it runs is the whole suite, the package it describes is the
 * package a reader installs, and a failure names the stage, the command and the repair
 * rather than only the fact that something went wrong.
 *
 * The pure functions are imported; the command itself is spawned, because what a
 * contributor runs is the process, not the module. The pull-request workflow is read as
 * text for the same reason: the inventory lives in the command, and a second checklist
 * beside it is the failure this guards against.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

import {
  EXAMPLE_STEPS,
  PACKAGE_REQUIRED_FILES,
  STAGES,
  SUITE_COMMAND,
  goldenPacketProblems,
  packageProblems,
  pickRange,
  reportFailure,
  stageFailure,
  suiteFiles,
  suiteScriptProblems,
  tapNames,
  tapSummary,
} from '../scripts/verify.mjs';
import { REPO_ROOT } from './helpers.js';

const SCRIPT = join(REPO_ROOT, 'scripts', 'verify.mjs');

/**
 * CI exports VERIFY_COMMIT_RANGE for the checkout it verifies, and this suite runs inside that
 * verification. A spawned command that inherited it would read CI's commits in place of the
 * history a test built, so every spawn starts without it and names the range it wants.
 */
function commandEnv(env = {}) {
  const { VERIFY_COMMIT_RANGE: _outer, ...inherited } = process.env;
  return { ...inherited, ...env };
}

function verify(args, env) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: REPO_ROOT, encoding: 'utf8', env: commandEnv(env) });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function gitIn(cwd, args, env = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Selftest',
  GIT_AUTHOR_EMAIL: 'selftest@example.invalid',
  GIT_COMMITTER_NAME: 'Selftest',
  GIT_COMMITTER_EMAIL: 'selftest@example.invalid',
};

/** The command under test, copied into a fixture so it reads the file being edited. */
function installScript(dir) {
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  cpSync(SCRIPT, join(dir, 'scripts', 'verify.mjs'));
  cpSync(join(REPO_ROOT, 'scripts', 'fixture-prefixes.mjs'), join(dir, 'scripts', 'fixture-prefixes.mjs'));
}

/**
 * A single-branch clone: the only remote ref it fetches is the branch it was made from, so
 * `origin/HEAD` points at the checkout's own head and no base branch sits behind it. The tip is
 * an unsigned commit, so a range that read it would name it.
 */
function singleBranchClone(t) {
  const source = mkdtempSync(join(tmpdir(), 'flowtrace-verify-single-source-'));
  const dir = mkdtempSync(join(tmpdir(), 'flowtrace-verify-single-'));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  gitIn(tmpdir(), ['clone', '--no-hardlinks', '--local', REPO_ROOT, source]);
  const tip = gitIn(source, ['rev-parse', 'HEAD']);
  const unsigned = gitIn(source, ['commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'test: an unsigned commit'], IDENTITY);
  gitIn(source, ['symbolic-ref', 'HEAD', 'refs/heads/selftest-single']);
  gitIn(source, ['update-ref', 'refs/heads/selftest-single', unsigned]);
  gitIn(tmpdir(), ['clone', '--single-branch', '--branch', 'selftest-single', '--no-hardlinks', '--local', source, dir]);
  installScript(dir);
  return { dir, unsigned };
}

/**
 * A clone checked out on `main`, standing on `origin/main`: no base sits behind its head. The
 * checkout under test may carry `main` only as a remote-tracking ref — a clone of a feature
 * branch has no local `main` — so the branch is established in the clone from that clone's own
 * head instead of being cloned by a name the checkout may not have.
 */
function cloneOfMain(t) {
  const dir = mkdtempSync(join(tmpdir(), 'flowtrace-verify-main-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  gitIn(tmpdir(), ['clone', '--no-hardlinks', '--local', REPO_ROOT, dir]);
  const tip = gitIn(dir, ['rev-parse', 'HEAD']);
  gitIn(dir, ['update-ref', 'refs/heads/main', tip]);
  gitIn(dir, ['update-ref', 'refs/remotes/origin/main', tip]);
  gitIn(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
  gitIn(dir, ['checkout', '-q', 'main']);
  installScript(dir);
  return dir;
}

/** A checkout with no remote and no base branch: nothing to compare this head against. */
function checkoutWithNoBase(t) {
  const dir = mkdtempSync(join(tmpdir(), 'flowtrace-verify-baseless-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  gitIn(dir, ['init', '-q']);
  gitIn(dir, ['symbolic-ref', 'HEAD', 'refs/heads/work']);
  writeFileSync(join(dir, 'README.md'), 'a checkout with no base branch\n');
  gitIn(dir, ['add', 'README.md']);
  gitIn(dir, ['commit', '-q', '-m', 'docs: start a checkout with no base branch'], IDENTITY);
  installScript(dir);
  return dir;
}

/** The command run inside a fixture checkout, with its own output. */
function verifyIn(dir, args, env) {
  const result = spawnSync(process.execPath, [join(dir, 'scripts', 'verify.mjs'), ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: commandEnv(env),
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

const HYGIENE = join(REPO_ROOT, '.claude', 'hooks', 'comment-hygiene.py');
const SIGNOFF = 'Signed-off-by: Selftest <selftest@example.invalid>';

/**
 * A checkout carrying the scanner and the command as they stand in the working tree, whose
 * history a test writes commit by commit. A merge is only a commit given more than one parent,
 * so `commit-tree` builds every shape the sign-off check meets without a branch or a checkout.
 */
function signoffCheckout(t) {
  const dir = mkdtempSync(join(tmpdir(), 'flowtrace-verify-merge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  gitIn(dir, ['init', '-q']);
  installScript(dir);
  mkdirSync(join(dir, '.claude', 'hooks'), { recursive: true });
  cpSync(HYGIENE, join(dir, '.claude', 'hooks', 'comment-hygiene.py'));
  gitIn(dir, ['add', '-A']);
  const tree = gitIn(dir, ['write-tree']);
  const commit = (message, ...parents) =>
    gitIn(dir, ['commit-tree', tree, ...parents.flatMap((parent) => ['-p', parent]), '-m', message], IDENTITY);
  return { dir, commit };
}

function signed(subject) {
  return `${subject}\n\n${SIGNOFF}`;
}

/** The scanner's own sign-off mode, run inside a fixture checkout. */
function requireSignoffIn(dir, range) {
  const result = spawnSync('python3', [join('.claude', 'hooks', 'comment-hygiene.py'), '--require-signoff', range], {
    cwd: dir,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/**
 * A disposable clone whose default base resolves to its own branch, with an unsigned commit at
 * that branch's tip and a base one commit behind. A clone records the branch it was made from
 * as `origin/HEAD`, so a clone taken after that commit existed has exactly these refs. The
 * command under test is copied in, so the fixture reads the file being edited rather than the
 * one in the last commit.
 */
function clonePointingAtItself(t) {
  const dir = mkdtempSync(join(tmpdir(), 'flowtrace-verify-clone-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  gitIn(tmpdir(), ['clone', '--no-hardlinks', '--local', REPO_ROOT, dir]);
  installScript(dir);
  const tip = gitIn(dir, ['rev-parse', 'HEAD']);
  const unsigned = gitIn(dir, ['commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'test: an unsigned commit'], IDENTITY);
  gitIn(dir, ['symbolic-ref', 'HEAD', 'refs/heads/selftest-clone']);
  gitIn(dir, ['update-ref', 'refs/heads/selftest-clone', unsigned]);
  gitIn(dir, ['update-ref', 'refs/remotes/origin/selftest-clone', unsigned]);
  gitIn(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/selftest-clone']);
  gitIn(dir, ['update-ref', 'refs/remotes/origin/main', tip]);
  return { dir, unsigned };
}

/** The branch patterns one workflow event filters on, read out of the workflow's `on:` block. */
function triggerBranches(workflow, event) {
  const block = new RegExp(`^ {2}${event}:\\n((?: {4,}\\S.*\\n?)*)`, 'm').exec(workflow);
  assert.ok(block, `${event} is not a trigger of this workflow`);
  const filter = /branches:\s*\[([^\]]*)\]/.exec(block[1]);
  assert.ok(filter, `${event} carries no branch filter`);
  return filter[1]
    .split(',')
    .map((entry) => entry.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

test('Repo process AC-13: the test script is the glob command and nothing else', () => {
  assert.deepEqual(suiteScriptProblems(SUITE_COMMAND), []);
  for (const value of [
    'node --test selftest/affected.test.js selftest/verify.test.js',
    "node --test 'selftest/*.test.js'",
    'node --test --test-concurrency=1 selftest/*.test.js',
    undefined,
  ]) {
    const problems = suiteScriptProblems(value);
    assert.equal(problems.length, 1, `${value}: ${problems.join('\n')}`);
    assert.match(problems[0], /"test" script in package\.json must be exactly "node --test selftest\/\*\.test\.js"/);
  }
});

test('Repo process AC-13: the suite is every top-level selftest name the shell glob matches', () => {
  assert.deepEqual(suiteFiles(['b.test.js', 'a.test.js', '.hidden.test.js', 'a.test.mjs', 'helper.js', 'corpus', 'README.md']), [
    'selftest/a.test.js',
    'selftest/b.test.js',
  ]);
});

/** A checkout holding the command, a package.json with the given test script and the given selftest files. */
function suiteCheckout(t, testScript, files) {
  const dir = mkdtempSync(join(tmpdir(), 'flowtrace-verify-suite-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  installScript(dir);
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: 'suite-fixture', scripts: { test: testScript } }, null, 2)}\n`);
  mkdirSync(join(dir, 'selftest'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, 'selftest', name), text);
  return dir;
}

const PASSING_TEST = "import test from 'node:test';\ntest('a fixture test passes', () => {});\n";

test('Repo process AC-13: the suite stage refuses a test script that is a file list, naming the glob command', (t) => {
  const dir = suiteCheckout(t, 'node --test selftest/a.test.js', { 'a.test.js': PASSING_TEST });
  const result = verifyIn(dir, ['--only', 'suite']);
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  const output = `${result.stdout}${result.stderr}`;
  assert.equal(output.match(/must be exactly "node --test selftest\/\*\.test\.js"/g)?.length, 1, output);
});

test('Repo process AC-13: the suite stage runs every file the glob finds, and an empty glob fails it', (t) => {
  const found = suiteCheckout(t, SUITE_COMMAND, { 'a.test.js': PASSING_TEST, 'b.test.js': PASSING_TEST, 'helper.js': 'throw new Error("not a test");\n' });
  // The stage runs node --test itself, which refuses to start inside this runner's context
  const { NODE_TEST_CONTEXT: _runner, ...outside } = commandEnv();
  const spawned = spawnSync(process.execPath, [join(found, 'scripts', 'verify.mjs'), '--only', 'suite'], { cwd: found, encoding: 'utf8', env: outside });
  const ran = { status: spawned.status, stdout: spawned.stdout ?? '', stderr: spawned.stderr ?? '' };
  assert.equal(ran.status, 0, `${ran.stdout}${ran.stderr}`);
  assert.match(ran.stdout, /suite ok — 2 tests pass, 0 fail, 0 skipped \(2 files\)/);

  const empty = suiteCheckout(t, SUITE_COMMAND, { 'helper.js': PASSING_TEST });
  const refused = verifyIn(empty, ['--only', 'suite']);
  assert.equal(refused.status, 1, `${refused.stdout}${refused.stderr}`);
  assert.match(`${refused.stdout}${refused.stderr}`, /no test file matches the glob/);
});

test('Repo process AC-13: package.json runs the suite by the glob', () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.test, SUITE_COMMAND);
  assert.equal(SUITE_COMMAND, 'node --test selftest/*.test.js');
});

test('the TAP summary is read from the lines node prints', () => {
  const counts = tapSummary(['1..3', '# tests 3', '# pass 2', '# fail 1', '# skipped 0', '# duration_ms 12'].join('\n'));
  assert.deepEqual(counts, { tests: 3, pass: 2, fail: 1, skipped: 0 });
  assert.deepEqual(tapSummary('no summary here'), {});
});

test('failing and skipped tests are named, and a subtest is not counted twice', () => {
  const failure = ['not ok 1 - a contract holds', '  not ok 2 - a contract holds', '# fail 1'].join('\n');
  assert.deepEqual(tapNames(failure, 'fail'), ['a contract holds']);
  const skipped = ['ok 1 - an unsettled check # SKIP waiting on a fixture', '# skipped 1'].join('\n');
  assert.deepEqual(tapNames(skipped, 'skip'), ['an unsettled check']);
});

test('a package missing what it must carry, or carrying what it must not, is named', () => {
  const present = [...PACKAGE_REQUIRED_FILES, 'lib/trace.js', 'docs/cli.md', 'areas/checkout.txt', 'examples/demo-shop/flowtrace.config.json'];
  assert.deepEqual(packageProblems(present), []);

  const incomplete = packageProblems(present.filter((file) => file !== 'bin/flowtrace.js'));
  assert.equal(incomplete.length, 1);
  assert.match(incomplete[0], /bin\/flowtrace\.js is not in the package/);

  const leaked = packageProblems([...present, 'selftest/verify.test.js', 'scripts/verify.mjs', 'examples/demo-shop/out/facts.json']);
  assert.equal(leaked.length, 3);
  for (const problem of leaked) assert.match(problem, /must not ship; exclude it in the "files" list/);
});

test('Repo process AC-14: a changelog fragment in the package is named', () => {
  const present = [...PACKAGE_REQUIRED_FILES, 'lib/trace.js', 'docs/cli.md', 'areas/checkout.txt', 'examples/demo-shop/flowtrace.config.json'];
  const problems = packageProblems([...present, 'changes/changelog/a-change.md']);
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /^changes\/changelog\/a-change\.md is in the package and must not ship; exclude it in the "files" list/);
});

function packet(name, route, body = { packetHash: 'b8e5e6885cc8' }) {
  return { name, bytes: Buffer.from(`${JSON.stringify({ route, ...body }, null, 2)}\n`) };
}

function goldenSet() {
  return {
    golden: [
      packet('calibration/01-status-only.packet.json', 'GET catalog/v1/products'),
      packet('calibration/02-follow-up-read.packet.json', 'GET orders/v1/cart'),
      packet('calibration/03-disposition-status.packet.json', 'POST orders/v1/checkout'),
      packet('calibration/05-stale-packet-hash.packet.json', 'POST orders/v1/checkout'),
      packet('calibration/07-missing-evidence.packet.json', 'GET orders/v1/cart'),
    ],
    written: [
      packet('out/get-catalog-v1-products.packet.json', 'GET catalog/v1/products'),
      packet('out/get-orders-v1-cart.packet.json', 'GET orders/v1/cart'),
      packet('out/post-orders-v1-checkout.packet.json', 'POST orders/v1/checkout'),
    ],
  };
}

function withBytes(entry, bytes) {
  return { name: entry.name, bytes: Buffer.from(bytes) };
}

test('Golden packets AC-5: a golden set that is the fresh run, shared routes included, has no problem', () => {
  const { golden, written } = goldenSet();
  assert.deepEqual(goldenPacketProblems(golden, written), []);
});

test('Golden packets AC-5: one changed byte or a missing final newline names the golden file, the route and the written file', () => {
  for (const change of [(text) => text.replace('b8e5e6885cc8', 'b8e5e6885cc9'), (text) => text.slice(0, -1)]) {
    const { golden, written } = goldenSet();
    golden[0] = withBytes(golden[0], change(golden[0].bytes.toString()));
    const problems = goldenPacketProblems(golden, written);
    assert.equal(problems.length, 1, problems.join('\n'));
    assert.match(problems[0], /calibration\/01-status-only\.packet\.json/);
    assert.match(problems[0], /GET catalog\/v1\/products/);
    assert.match(problems[0], /out\/get-catalog-v1-products\.packet\.json/);
  }
});

test('Golden packets AC-5: the same bytes in another order still differ, because the comparison reads bytes and not JSON', () => {
  const { golden, written } = goldenSet();
  written[0] = packet(written[0].name, 'GET catalog/v1/products', { packetHash: 'b8e5e6885cc8', seeds: [] });
  golden[0] = { name: golden[0].name, bytes: Buffer.from(`${JSON.stringify({ seeds: [], packetHash: 'b8e5e6885cc8', route: 'GET catalog/v1/products' }, null, 2)}\n`) };
  const problems = goldenPacketProblems(golden, written);
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /01-status-only\.packet\.json/);
});

test('Golden packets AC-5: each golden packet that shares a route is compared on its own', () => {
  const { golden, written } = goldenSet();
  golden[3] = withBytes(golden[3], golden[3].bytes.toString().replace('b8e5e6885cc8', '000000000000'));
  const problems = goldenPacketProblems(golden, written);
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /05-stale-packet-hash\.packet\.json/);
  assert.match(problems[0], /POST orders\/v1\/checkout/);
  assert.match(problems[0], /out\/post-orders-v1-checkout\.packet\.json/);
});

test('Golden packets AC-5: a golden route with no written packet, and a written route with no golden packet, are each named', () => {
  const { golden, written } = goldenSet();
  const missing = goldenPacketProblems(golden, written.filter((entry) => !entry.name.includes('cart')));
  assert.equal(missing.length, 2, missing.join('\n'));
  for (const name of ['02-follow-up-read', '07-missing-evidence']) {
    assert.ok(missing.some((line) => line.includes(`calibration/${name}.packet.json`) && line.includes('GET orders/v1/cart')), missing.join('\n'));
  }

  const extra = goldenPacketProblems(golden, [...written, packet('out/post-orders-v1-cart-items.packet.json', 'POST orders/v1/cart/items')]);
  assert.equal(extra.length, 1, extra.join('\n'));
  assert.match(extra[0], /out\/post-orders-v1-cart-items\.packet\.json/);
  assert.match(extra[0], /POST orders\/v1\/cart\/items/);
});

test('Golden packets AC-5: two written packets with one route give one problem naming both', () => {
  const { golden, written } = goldenSet();
  const problems = goldenPacketProblems(golden, [...written, packet('out/copy.packet.json', 'GET orders/v1/cart')]);
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /out\/get-orders-v1-cart\.packet\.json/);
  assert.match(problems[0], /out\/copy\.packet\.json/);
  assert.match(problems[0], /GET orders\/v1\/cart/);
  assert.match(problems[0], /calibration\/02-follow-up-read\.packet\.json/);
  assert.match(problems[0], /calibration\/07-missing-evidence\.packet\.json/);
});

test('Golden packets AC-5: a packet that cannot be read, is not JSON or has no route gives one problem naming it, on either side', () => {
  const broken = [null, '', '{', '[]', 'null', '{"route": ""}', '{"route": 7}', '{"seeds": []}'];
  for (const side of ['golden', 'written']) {
    for (const bytes of broken) {
      const set = goldenSet();
      const name = `${side}/broken.packet.json`;
      set[side].push({ name, bytes: bytes === null ? null : Buffer.from(bytes) });
      const problems = goldenPacketProblems(set.golden, set.written);
      assert.equal(problems.length, 1, `${side} ${JSON.stringify(bytes)}: ${problems.join('\n')}`);
      assert.match(problems[0], new RegExp(`^${name}`));
    }
  }
});

test('Golden packets AC-5: an empty side is a problem, never an agreement', () => {
  const { golden, written } = goldenSet();
  assert.ok(goldenPacketProblems(golden, []).some((line) => /wrote no packet/.test(line)));
  assert.ok(goldenPacketProblems([], written).some((line) => /no golden packet/.test(line)));
  assert.ok(goldenPacketProblems([], []).length >= 1);
});

test('Golden packets AC-4: the worked example writes the checkout packets into an emptied directory and compares them with the golden set', () => {
  const extract = EXAMPLE_STEPS.findIndex((step) => step.cli?.[0] === 'extract');
  const write = EXAMPLE_STEPS.findIndex((step) => step.cli?.[0] === 'cover' && step.cli.includes('--packets'));
  const compare = EXAMPLE_STEPS.findIndex((step) => step.golden);
  assert.ok(extract >= 0 && write > extract && compare > write, `extract ${extract}, write ${write}, compare ${compare}`);

  const cli = EXAMPLE_STEPS[write].cli;
  assert.deepEqual(cli.slice(0, 5), ['cover', '--config', 'flowtrace.config.json', '--area', 'checkout']);
  const dir = cli[cli.indexOf('--packets') + 1];
  assert.match(dir, /^out\/[^/]+$/);
  assert.equal(EXAMPLE_STEPS[write].empty, dir);
  assert.deepEqual(EXAMPLE_STEPS[compare].golden, { golden: 'calibration', written: dir });
});

test('a failure report names the stage, the command, the output and the repair', () => {
  const home = ['', 'Users', 'selftest-user'].join('/');
  const report = reportFailure(
    { id: 'machine-paths', title: 'no machine paths in the tree' },
    { command: 'bash scripts/path-check.sh', status: 1, output: `./notes.md:3: built in ${home}/src`, repair: 'rewrite the hit' },
    [{ id: 'suite' }],
  );
  assert.match(report, /^verify: FAILED at machine-paths — no machine paths in the tree$/m);
  assert.match(report, /^ {2}command: bash scripts\/path-check\.sh$/m);
  assert.match(report, /^ {2}exit: 1$/m);
  assert.match(report, new RegExp(`^ {4}\\| \\.\\/notes\\.md:3: built in ${home}/src$`, 'm'));
  assert.match(report, /^ {2}repair: rewrite the hit$/m);
  assert.match(report, /^verify: failed — 1 of 2 stages ran \(ok: suite\)$/m);
});

test('the command names every stage it can run', () => {
  const listed = verify(['--list']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(
    listed.stdout.trim().split('\n').map((line) => line.split('\t')[0]),
    STAGES.map((stage) => stage.id),
  );
});

test('an unknown stage stops the run and names the ones that exist', () => {
  const result = verify(['--only', 'suit']);
  assert.equal(result.status, 2);
  assert.equal(result.stderr.trim(),
    'verify: unknown stage: suit; stages are ' + STAGES.map((stage) => stage.id).join(', '));
});

test('a revision range git cannot read fails the stage that reads commits, with the repair', () => {
  const result = verify(['--only', 'public-text', '--commit-range', 'no-such-base..HEAD']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /verify: FAILED at public-text/);
  assert.match(result.stderr, /no-such-base\.\.HEAD is not a revision range git can read/);
  assert.match(result.stderr, /pass a range that resolves, for example --commit-range origin\/main\.\.HEAD/);
});

test('the default comparison passes over a base that resolves to this checkout own head', () => {
  const head = 'a'.repeat(40);
  const main = 'b'.repeat(40);
  const resolve = (base) => ({ 'origin/HEAD': head, 'origin/main': main, main })[base] ?? null;
  assert.deepEqual(pickRange(head, ['origin/HEAD', 'origin/main', 'main'], resolve), {
    base: 'origin/main',
    range: `${main}..HEAD`,
  });
  const selfOnly = pickRange(head, ['origin/HEAD', 'origin/main'], (base) => (base === 'origin/HEAD' ? head : null));
  assert.equal(selfOnly, null, 'a base at this checkout own head leaves no range to read');
  assert.equal(pickRange(head, ['origin/HEAD'], () => null), null);
  assert.equal(pickRange(null, ['origin/HEAD'], () => head), null);
});

test('a caller range that names no commit is refused rather than read as a clean scan', () => {
  const result = verify(['--only', 'commit-signoff', '--commit-range', 'HEAD..HEAD']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /HEAD\.\.HEAD names no commit/);
  assert.match(result.stderr, /repair: name the commits to read/);
});

test('a caller range that is a git option is refused rather than read as a range', () => {
  const result = verify(['--only', 'commit-signoff', '--commit-range', '--all']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--all names a git option, not a range of commits/);
  assert.match(result.stderr, /repair: pass the commits to read/);
});

test('verify AC-8: a default range that reads no commit fails both commit stages and names the flag', (t) => {
  const { dir, unsigned } = singleBranchClone(t);
  assert.equal(gitIn(dir, ['rev-parse', 'HEAD']), unsigned, 'the fixture head is the unsigned tip');
  for (const stage of ['public-text', 'commit-signoff']) {
    const result = verifyIn(dir, ['--only', stage]);
    assert.equal(result.status, 1, `${stage} must not read as a clean scan: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, new RegExp(`^verify: FAILED at ${stage} `, 'm'));
    assert.match(result.stderr, /tried origin\/HEAD, origin\/main, main/);
    assert.match(result.stderr, /--commit-range/);
  }
});

test('verify AC-8: a checkout standing on its base branch reads no commit and fails closed', (t) => {
  const dir = cloneOfMain(t);
  assert.equal(
    gitIn(dir, ['rev-parse', 'HEAD']),
    gitIn(dir, ['rev-parse', 'origin/main']),
    'the fixture head is its own base, so no base sits behind it',
  );
  const result = verifyIn(dir, ['--only', 'commit-signoff']);
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /^verify: FAILED at commit-signoff /m);
  assert.match(result.stderr, /tried origin\/HEAD, origin\/main, main/);
});

test('verify AC-8: a checkout with no base branch at all reads no commit and fails closed', (t) => {
  const dir = checkoutWithNoBase(t);
  const result = verifyIn(dir, ['--only', 'public-text']);
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /^verify: FAILED at public-text /m);
  assert.match(result.stderr, /tried origin\/HEAD, origin\/main, main/);
  assert.match(result.stderr, /--commit-range/);
});

test('verify AC-5: a single-branch clone with an unsigned tip never passes the commit stage', (t) => {
  const { dir, unsigned } = singleBranchClone(t);
  const defaulted = verifyIn(dir, ['--only', 'commit-signoff']);
  assert.equal(defaulted.status, 1, 'a self-pointing default base must not vouch for the tip');
  const named = verifyIn(dir, ['--only', 'commit-signoff', '--commit-range', 'HEAD~1..HEAD']);
  assert.equal(named.status, 1);
  assert.match(named.stderr, new RegExp(`${unsigned.slice(0, 12)}: missing Signed-off-by trailer`));
});

test('a clone whose default base is its own branch still reads the commits under review', (t) => {
  const { dir, unsigned } = clonePointingAtItself(t);
  const result = verifyIn(dir, ['--only', 'commit-signoff']);
  assert.equal(result.status, 1, `an unsigned commit must not read as clean: ${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /verify: FAILED at commit-signoff/);
  assert.match(result.stderr, new RegExp(`${unsigned.slice(0, 12)}: missing Signed-off-by trailer`));
});

test('a range CI exports for the checkout under test never reaches a fixture checkout', (t) => {
  const head = gitIn(REPO_ROOT, ['rev-parse', 'HEAD']);
  const outer = `${gitIn(REPO_ROOT, ['rev-parse', 'HEAD~1'])}..${head}`;
  const saved = process.env.VERIFY_COMMIT_RANGE;
  process.env.VERIFY_COMMIT_RANGE = outer;
  t.after(() => {
    if (saved === undefined) delete process.env.VERIFY_COMMIT_RANGE;
    else process.env.VERIFY_COMMIT_RANGE = saved;
  });
  const { dir, unsigned } = clonePointingAtItself(t);
  const result = verifyIn(dir, ['--only', 'commit-signoff']);
  assert.equal(result.status, 1, `the fixture's own unsigned tip must be read: ${result.stdout}${result.stderr}`);
  assert.match(result.stderr, new RegExp(`${unsigned.slice(0, 12)}: missing Signed-off-by trailer`));
  const baseless = verifyIn(checkoutWithNoBase(t), ['--only', 'public-text']);
  assert.equal(baseless.status, 1, `${baseless.stdout}${baseless.stderr}`);
  assert.match(baseless.stderr, /tried origin\/HEAD, origin\/main, main/);
});

test('Merge sign-off AC-1: an unsigned merge commit of two or three parents is not read for a trailer', (t) => {
  const { dir, commit } = signoffCheckout(t);
  const base = commit(signed('chore: start the history'));
  const main = commit(signed('feat: a change on the main line'), base);
  const side = commit(signed('fix: a change on a side branch'), base);
  const merge = commit('Merge pull request #1 from someone/side', main, side);
  const docs = commit(signed('docs: a change on a second branch'), base);
  const tests = commit(signed('test: a change on a third branch'), base);
  const octopus = commit('Merge branches into the main line', merge, docs, tests);
  const range = `${base}..${octopus}`;

  const scanner = requireSignoffIn(dir, range);
  assert.equal(scanner.status, 0, `${scanner.stdout}${scanner.stderr}`);
  assert.equal(scanner.stdout, '');

  const result = verifyIn(dir, ['--only', 'commit-signoff', '--commit-range', range]);
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(
    result.stdout,
    new RegExp(`^verify: commit-signoff ok — 4 non-merge commits in ${range} signed off, 2 merge commits skipped$`, 'm'),
  );
});

test('Merge sign-off AC-2: an unsigned commit a merge brings in, or an unsigned root commit, still fails', (t) => {
  const { dir, commit } = signoffCheckout(t);
  const base = commit(signed('chore: start the history'));
  const main = commit(signed('feat: a change on the main line'), base);
  const unsigned = commit('fix: an unsigned change on a side branch', base);
  const merge = commit('Merge pull request #2 from someone/side', main, unsigned);
  const range = `${base}..${merge}`;

  for (const result of [
    requireSignoffIn(dir, range),
    verifyIn(dir, ['--only', 'commit-signoff', '--commit-range', range]),
  ]) {
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(result.status, 1, output);
    assert.match(output, new RegExp(`${unsigned.slice(0, 12)}: missing Signed-off-by trailer`));
    assert.doesNotMatch(output, new RegExp(`${merge.slice(0, 12)}: missing`));
  }

  const root = commit('chore: an unsigned root commit');
  for (const result of [
    requireSignoffIn(dir, root),
    verifyIn(dir, ['--only', 'commit-signoff', '--commit-range', root]),
  ]) {
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(result.status, 1, output);
    assert.match(output, new RegExp(`${root.slice(0, 12)}: missing Signed-off-by trailer`));
  }

  // Git keeps one copy of a parent named twice, so this commit has one parent and is no merge
  const twice = commit('fix: an unsigned commit that names its parent twice', base, base);
  assert.equal(gitIn(dir, ['rev-list', '--parents', '-n', '1', twice]), `${twice} ${base}`);
  // Text in a message shaped like a parent list must never read as one
  const shaped = commit(`fix: an unsigned commit\x02${'a'.repeat(40)} ${'b'.repeat(40)}`, base);
  for (const unsignedTip of [twice, shaped]) {
    const result = requireSignoffIn(dir, `${base}..${unsignedTip}`);
    assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
    assert.match(result.stdout, new RegExp(`^${unsignedTip.slice(0, 12)}: missing Signed-off-by trailer$`, 'm'));
  }
});

test('Merge sign-off AC-3: a range of merge commits alone passes, and the commits below a merge are still read', (t) => {
  const { dir, commit } = signoffCheckout(t);
  const start = commit(signed('chore: start the history'));
  const release = commit(signed('feat: a change on the release branch'), start);
  const merged = commit('Merge pull request #3 from someone/release', start, release);
  const mergesOnly = `${release}..${merged}`;

  const scanner = requireSignoffIn(dir, mergesOnly);
  assert.equal(scanner.status, 0, `${scanner.stdout}${scanner.stderr}`);
  assert.equal(scanner.stdout, '');
  const result = verifyIn(dir, ['--only', 'commit-signoff', '--commit-range', mergesOnly]);
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(
    result.stdout,
    new RegExp(`^verify: commit-signoff ok — 0 non-merge commits in ${mergesOnly} signed off, 1 merge commit skipped$`, 'm'),
  );

  const unsigned = commit('feat: an unsigned change on the release branch', start);
  const mergedUnsigned = commit('Merge pull request #4 from someone/release', start, unsigned);
  for (const failed of [
    requireSignoffIn(dir, `${start}..${mergedUnsigned}`),
    verifyIn(dir, ['--only', 'commit-signoff', '--commit-range', `${start}..${mergedUnsigned}`]),
  ]) {
    const output = `${failed.stdout}${failed.stderr}`;
    assert.equal(failed.status, 1, output);
    assert.match(output, new RegExp(`${unsigned.slice(0, 12)}: missing Signed-off-by trailer`));
  }
});

test('Merge sign-off AC-4: the range CI exports for a push whose tip is an unsigned merge passes', (t) => {
  const { dir, commit } = signoffCheckout(t);
  const before = commit(signed('chore: start the history'));
  const change = commit(signed('fix: the change a pull request carries'), before);
  const after = commit('Merge pull request #5 from someone/change', before, change);
  const range = `${before}..${after}`;

  const result = verifyIn(dir, ['--only', 'commit-signoff'], { VERIFY_COMMIT_RANGE: range });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(
    result.stdout,
    new RegExp(`^verify: commit-signoff ok — 1 non-merge commit in ${range} signed off, 1 merge commit skipped$`, 'm'),
  );
});

/** The scanner's commit-message mode, run inside a fixture checkout. */
function scanCommitsIn(dir, range) {
  const result = spawnSync('python3', [join('.claude', 'hooks', 'comment-hygiene.py'), '--scan-commits', range], {
    cwd: dir,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** A commit whose message is the given bytes, for a message `-m` cannot carry. */
function commitBytes(dir, message, ...parents) {
  const tree = gitIn(dir, ['write-tree']);
  const result = spawnSync('git', ['commit-tree', tree, ...parents.flatMap((parent) => ['-p', parent]), '-F', '-'], {
    cwd: dir,
    input: message,
    env: { ...process.env, ...IDENTITY },
  });
  if (result.status !== 0) throw new Error(`git commit-tree failed: ${result.stderr}`);
  return result.stdout.toString().trim();
}

test('Repo process AC-3: the sign-off scan reads the stored commit, not its replacement', (t) => {
  const { dir, commit } = signoffCheckout(t);
  const base = commit(signed('chore: start the history'));
  const stored = commit('fix: an unsigned change', base);
  const replacement = commit(signed('fix: an unsigned change'), base);
  gitIn(dir, ['replace', stored, replacement]);

  const result = requireSignoffIn(dir, `${base}..${stored}`);
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.equal(result.stdout, `${stored.slice(0, 12)}: missing Signed-off-by trailer\n`);
});

test('Repo process AC-3: the message scan reads the stored message, not its replacement', (t) => {
  const { dir, commit } = signoffCheckout(t);
  const trailer = [['Generated', 'with'].join(' '), 'a helper'].join(' ');
  const base = commit(signed('chore: start the history'));
  const stored = commit(signed(`fix: a change\n\n${trailer}`), base);
  const replacement = commit(signed('fix: a change'), base);
  gitIn(dir, ['replace', stored, replacement]);

  const result = scanCommitsIn(dir, `${base}..${stored}`);
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, new RegExp(`^commit-log:\\d+: attribution trailer: ${trailer}$`, 'm'));
});

test('Repo process AC-3: a graft that gives a stored commit two parents does not make it a merge', (t) => {
  const { dir, commit } = signoffCheckout(t);
  const base = commit(signed('chore: start the history'));
  const other = commit(signed('feat: a change on another line'), base);
  const stored = commit('fix: an unsigned change with one parent', base);
  gitIn(dir, ['replace', '--graft', stored, base, other]);

  const result = requireSignoffIn(dir, `${base}..${stored}`);
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.equal(result.stdout, `${stored.slice(0, 12)}: missing Signed-off-by trailer\n`);
});

test('Repo process AC-4: a range of merges whose messages hold the old record separator passes', (t) => {
  const { dir, commit } = signoffCheckout(t);
  const base = commit(signed('chore: start the history'));
  const side = commit(signed('fix: a change on a side branch'), base);
  const merge = commit('Merge side\x02extra text', base, side);
  const second = commit(signed('docs: a change on a second branch'), base);
  const again = commit('Merge second\x02more text\x1e\x1f', merge, second);

  for (const range of [`${side}..${merge}`, `${side}..${again}`]) {
    const result = requireSignoffIn(dir, range);
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
  }
});

test('Repo process AC-4: control characters in a commit message do not move its record', (t) => {
  const { dir, commit } = signoffCheckout(t);
  const base = commit(signed('chore: start the history'));
  const message = 'fix: a change\x02 with \x1e and \x1f inside';
  const signedTip = commit(signed(message), base);
  const unsignedTip = commit(message, base);

  const clean = requireSignoffIn(dir, `${base}..${signedTip}`);
  assert.equal(clean.status, 0, `${clean.stdout}${clean.stderr}`);
  assert.equal(clean.stdout, '');

  const missing = requireSignoffIn(dir, `${base}..${unsignedTip}`);
  assert.equal(missing.status, 1, `${missing.stdout}${missing.stderr}`);
  assert.equal(missing.stdout, `${unsignedTip.slice(0, 12)}: missing Signed-off-by trailer\n`);
});

test('Repo process AC-4: a signed message with bytes that are not UTF-8 gives no hit', (t) => {
  const { dir, commit } = signoffCheckout(t);
  const base = commit(signed('chore: start the history'));
  const message = Buffer.concat([Buffer.from('fix: a change in '), Buffer.from([0xff, 0xfe]), Buffer.from(`\n\n${SIGNOFF}\n`)]);
  const tip = commitBytes(dir, message, base);

  const result = requireSignoffIn(dir, `${base}..${tip}`);
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.equal(result.stdout, '');
});

test('a range the caller exports is the one the command reads when no flag names one', () => {
  const result = verify(['--only', 'public-text'], { VERIFY_COMMIT_RANGE: 'no-such-base..HEAD' });
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /no-such-base\.\.HEAD is not a revision range git can read/);
});

test('the inventory CI runs adds no checklist of its own beside the command', () => {
  const workflow = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const steps = workflow.split(/\n\s+- name: /).slice(1);
  const running = steps.filter((step) => /\n\s+run:/.test(step));
  assert.equal(running.length, 2, 'the workflow grew a third step that runs something');
  assert.match(running[0], /VERIFY_COMMIT_RANGE/, 'the first running step must be the range the commits are read over');
  const commands = running[1]
    .split('\n')
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  assert.deepEqual(commands, ['run: npm run verify']);
});

test('the workflow runs for every branch a change is integrated through', () => {
  const workflow = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const contributing = readFileSync(join(REPO_ROOT, 'CONTRIBUTING.md'), 'utf8');
  for (const event of ['push', 'pull_request']) {
    const patterns = triggerBranches(workflow, event);
    assert.ok(patterns.includes('main'), `${event} must cover main`);
    assert.ok(
      patterns.some((pattern) => pattern.startsWith('release/')),
      `${event} must cover the release branches a change is integrated into`,
    );
    for (const pattern of patterns) {
      assert.ok(contributing.includes(pattern), `CONTRIBUTING.md never says CI runs for ${pattern}`);
    }
  }
});

test('a stage whose own input is missing is named rather than left as a stack trace', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'flowtrace-verify-input-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  installScript(dir);
  const result = spawnSync(process.execPath, [join(dir, 'scripts', 'verify.mjs'), '--only', 'suite'], {
    cwd: dir,
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^verify: FAILED at suite — the public contract suite$/m);
  assert.match(result.stderr, /package\.json/);
  assert.match(result.stderr, /^ {2}repair: .+$/m);
  assert.doesNotMatch(result.stderr, /^\s+at .+:\d+:\d+$/m, 'a stage report is not a stack trace');
});

test('the command still runs when the path to it is a symlinked spelling of the same file', (t) => {
  if (process.platform === 'win32') {
    t.skip('creating a symbolic link needs a POSIX system or elevated rights');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'flowtrace-verify-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = `${dir}-link`;
  symlinkSync(dir, link);
  t.after(() => rmSync(link, { force: true }));
  installScript(dir);
  const result = spawnSync(process.execPath, [join(link, 'scripts', 'verify.mjs'), '--only', 'suite'], {
    cwd: link,
    encoding: 'utf8',
  });
  assert.equal(result.status, 1, `a check that never ran must not read as a pass: ${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /^verify: FAILED at suite/m);
});

test('an unexpected failure inside a stage is still reported as that stage', () => {
  const stage = { id: 'suite', title: 'the public contract suite' };
  const report = reportFailure(stage, stageFailure(stage, new TypeError('boom')), []);
  assert.match(report, /^verify: FAILED at suite — the public contract suite$/m);
  assert.match(report, /^ {2}exit: did not run$/m);
  assert.match(report, /^ {4}\| boom$/m);
  assert.match(report, /^ {2}repair: .+$/m);
});

test('the contributor document names every stage the command runs', () => {
  const contributing = readFileSync(join(REPO_ROOT, 'CONTRIBUTING.md'), 'utf8');
  for (const stage of STAGES) {
    assert.match(contributing, new RegExp(`\`${stage.id}\``), `${stage.id} is not named in CONTRIBUTING.md`);
  }
});

test('every stage that needs no suite run passes in this checkout', () => {
  // The outer run names the commits under review, so this checkout is read over that same range
  // rather than over one the command would pick for itself
  const outer = process.env.VERIFY_COMMIT_RANGE;
  const result = verify(
    ['--only', 'fixture-prefixes,cli-smoke,machine-paths,public-text,commit-signoff,docs,config,package'],
    outer ? { VERIFY_COMMIT_RANGE: outer } : undefined,
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /^verify: package ok — \d+ files, \d+ kB unpacked, .+\.tgz$/m);
  assert.match(result.stdout, /^verify: ok — 8 stages — \d+ files in .+\.tgz$/m);
});

const SYNTHETIC_REGISTRY = { projects: { lantern: 'ZQX' } };
const EXCLUDED_FIXTURE_ID = [SYNTHETIC_REGISTRY.projects.lantern, '0042'].join('-');
const FIXTURE_REPAIR = /unapproved fixture prefix/;

function writeTrackedFixture(dir, path, value) {
  const segments = path.split('/');
  const parent = join(dir, ...segments.slice(0, -1));
  mkdirSync(parent, { recursive: true });
  writeFileSync(join(parent, segments.at(-1)), value);
  gitIn(dir, ['--literal-pathspecs', 'add', '--', path]);
}

function verifyFixtures(dir, env) {
  return verifyIn(dir, ['--only', 'fixture-prefixes'], env);
}

function expectFixtureRefusal(result, location, message = FIXTURE_REPAIR) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /^verify: FAILED at fixture-prefixes/m);
  assert.match(result.stderr, message);
  assert.ok(result.stderr.includes(location), result.stderr);
  assert.ok(!(result.stdout + result.stderr).includes(EXCLUDED_FIXTURE_ID), result.stdout + result.stderr);
}

test('Fixture prefix policy AC-1: test text, configuration, snapshots, examples and paths are scanned independently', async (t) => {
  const text = 'fixture header\r\nvalue ' + EXCLUDED_FIXTURE_ID + ' sentinel prose';
  const seeds = [
    ['selftest/example.test.js', 'const reference = "' + EXCLUDED_FIXTURE_ID + '";', '"selftest/example.test.js":1'],
    ['lantern.example.json', JSON.stringify({ fixture: EXCLUDED_FIXTURE_ID }), '"lantern.example.json":1'],
    ['selftest/corpus/lantern/route.snap', text, '"selftest/corpus/lantern/route.snap":2'],
    ['docs/guide.md', text, '"docs/guide.md":2'],
    ['examples/lantern/payload', text, '"examples/lantern/payload":2'],
    ['docs/odd \tline\n' + EXCLUDED_FIXTURE_ID + '.md', 'fixture', '"docs/odd \\tline\\n[redacted].md" component 2'],
    ['examples/' + EXCLUDED_FIXTURE_ID + '/data.json', '{}', '"examples/[redacted]/data.json" component 2'],
  ];
  for (const [index, [path, content, location]] of seeds.entries()) {
    await t.test('surface ' + (index + 1), (subtest) => {
      const dir = checkoutWithNoBase(subtest);
      writeTrackedFixture(dir, path, content);
      const result = verifyFixtures(dir);
      expectFixtureRefusal(result, location);
      assert.doesNotMatch(result.stdout + result.stderr, /sentinel prose/);
    });
  }
});

test('Fixture prefix policy AC-1: token widths and ASCII boundaries govern each occurrence', (t) => {
  const dir = checkoutWithNoBase(t);
  const twoLetters = ['ZQ', '1'].join('-');
  const fiveLetters = ['ZQXTY', '123456'].join('-');
  const outsideGrammar = ['a' + EXCLUDED_FIXTURE_ID, EXCLUDED_FIXTURE_ID + 'b', fiveLetters + '7'];
  writeTrackedFixture(dir, 'docs/boundaries.md',
    outsideGrammar.join(' ') + '\n(' + twoLetters + ')_' + fiveLetters + '\n');
  const result = verifyFixtures(dir);
  expectFixtureRefusal(result, '"docs/boundaries.md":2');
  assert.equal(result.stderr.split('"docs/boundaries.md":2').length - 1, 2);
  assert.ok(!result.stderr.includes('"docs/boundaries.md":1'));
  assert.ok(!result.stderr.includes(twoLetters));
  assert.ok(!result.stderr.includes(fiveLetters));
});

test('Fixture prefix policy AC-2: fictional prefixes and exact text exceptions pass in their own scope', (t) => {
  const dir = checkoutWithNoBase(t);
  for (const prefix of ['ACME', 'BT', 'TC']) {
    const fictional = [prefix, '0001'].join('-');
    writeTrackedFixture(dir, 'examples/' + fictional + '/data', fictional);
  }
  writeTrackedFixture(dir, 'docs/standards.md', 'UTF-8 and LGPL-2.1');
  writeTrackedFixture(dir, 'selftest/selector.test.js', 'AC-1 and AC-999');
  writeTrackedFixture(dir, 'selftest/corpus/lantern/README.md', 'AC-3');
  assert.equal(verifyFixtures(dir).status, 0);

  const nearbyEncoding = ['UTF', '80'].join('-');
  const nearbyLicense = ['LGPL', '2.10'].join('-');
  const paddedLabel = ['AC', '001'].join('-');
  writeTrackedFixture(dir, 'docs/standards.md', 'UTF-8 ' + nearbyEncoding + ' ' + nearbyLicense);
  writeTrackedFixture(dir, 'selftest/selector.test.js', 'AC-1 ' + paddedLabel);
  writeTrackedFixture(dir, 'selftest/corpus/lantern/' + ['AC', '3'].join('-') + '/payload', 'ACME-0001');
  writeTrackedFixture(dir, 'docs/' + ['UTF', '8'].join('-') + '.md', 'ACME-0001');
  writeTrackedFixture(dir, 'docs/selector.md', 'AC-1');
  const result = verifyFixtures(dir);
  for (const location of [
    '"docs/standards.md":1',
    '"selftest/selector.test.js":1',
    '"selftest/corpus/lantern/[redacted]/payload" component 4',
    '"docs/[redacted].md" component 2',
    '"docs/selector.md":1',
  ]) {
    expectFixtureRefusal(result, location);
  }
  assert.equal((result.stderr.match(/unapproved fixture prefix/g) ?? []).length, 6);
});

function fixtureFaultEnv(dir, source) {
  const preload = join(dir, 'fixture-fault.mjs');
  writeFileSync(preload, "import { syncBuiltinESMExports } from 'node:module';\n" + source + '\nsyncBuiltinESMExports();\n');
  return { NODE_OPTIONS: '--import=' + pathToFileURL(preload).href };
}

test('Fixture prefix policy AC-3: Git failures and malformed output refuse incomplete inspection', (t) => {
  const dir = checkoutWithNoBase(t);
  const inventory = '100644 ' + '1'.repeat(40) + ' 0\tdocs/ledger.md';
  const traversing = '100644 ' + '1'.repeat(40) + ' 0\tdocs/../ledger.md\0';
  const corrupt = [
    Buffer.from(inventory),
    Buffer.from(traversing),
    Buffer.from(inventory + '\0' + inventory + '\0'),
    Buffer.from('not an index entry\0'),
    Buffer.concat([Buffer.from(inventory), Buffer.from([255, 0])]),
  ];
  for (const bytes of corrupt) {
    const env = fixtureFaultEnv(dir,
      "import childProcess from 'node:child_process';\n" +
      'childProcess.spawnSync = () => ({ status: 0, stdout: Buffer.from(' +
      JSON.stringify([...bytes]) + ') });');
    expectFixtureRefusal(verifyFixtures(dir, env), 'fixture scan incomplete', /fixture scan incomplete/);
  }
  const failure = fixtureFaultEnv(dir,
    "import childProcess from 'node:child_process';\n" +
    'childProcess.spawnSync = () => ({ status: 2, stderr: ' + JSON.stringify(EXCLUDED_FIXTURE_ID) + ' });');
  expectFixtureRefusal(verifyFixtures(dir, failure), 'tracked paths', /fixture scan incomplete/);
  expectFixtureRefusal(verifyFixtures(dir, { PATH: dir }), 'tracked paths', /fixture scan incomplete/);
});

test('Fixture prefix policy AC-3: missing, unreadable and undecodable files refuse with safe locations', (t) => {
  const dir = checkoutWithNoBase(t);
  const file = 'docs/ledger.md';
  writeTrackedFixture(dir, file, 'clean');
  const readFailure = fixtureFaultEnv(dir, [
    "import fs from 'node:fs';",
    'const open = fs.openSync;',
    'const read = fs.readFileSync;',
    'let fixtureFd;',
    'fs.openSync = (path, ...args) => {',
    '  const fd = open(path, ...args);',
    "  if (typeof path === 'string' && path.endsWith('/docs/ledger.md')) fixtureFd = fd;",
    '  return fd;',
    '};',
    'fs.readFileSync = (path, ...args) => {',
    '  if (typeof path === "number" && path === fixtureFd) throw new Error(' +
      JSON.stringify(EXCLUDED_FIXTURE_ID) + ');',
    '  return read(path, ...args);',
    '};',
  ].join('\n'));
  expectFixtureRefusal(verifyFixtures(dir, readFailure), '"docs/ledger.md"', /fixture scan incomplete/);

  writeFileSync(join(dir, file), Buffer.from([255]));
  expectFixtureRefusal(verifyFixtures(dir), '"docs/ledger.md"', /fixture scan incomplete/);

  rmSync(join(dir, file));
  expectFixtureRefusal(verifyFixtures(dir), '"docs/ledger.md"', /fixture scan incomplete/);
});

test('Fixture prefix policy AC-3: an unmerged synthetic fixture refuses incomplete inspection', (t) => {
  const dir = checkoutWithNoBase(t);
  const file = 'docs/ledger.md';
  writeTrackedFixture(dir, file, 'clean');
  const blob = gitIn(dir, ['rev-parse', ':' + file]);
  gitIn(dir, ['update-index', '--force-remove', '--', file]);
  const conflict = spawnSync('git', ['update-index', '--index-info'], {
    cwd: dir,
    input: '100644 ' + blob + ' 2\t' + file + '\n',
    encoding: 'utf8',
  });
  assert.equal(conflict.status, 0, conflict.stderr);
  expectFixtureRefusal(verifyFixtures(dir), '"docs/ledger.md"', /fixture scan incomplete/);
});

test('Fixture prefix policy AC-3: tracked and working-tree symlinks are refused before content is read', (t) => {
  const dir = checkoutWithNoBase(t);
  const file = 'docs/ledger.md';
  const outside = join(dir, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'ledger.md'), EXCLUDED_FIXTURE_ID);
  writeTrackedFixture(dir, file, 'clean');

  rmSync(join(dir, file));
  symlinkSync(join(outside, 'ledger.md'), join(dir, file));
  expectFixtureRefusal(verifyFixtures(dir), '"docs/ledger.md"', /fixture scan incomplete/);
  gitIn(dir, ['add', '--', file]);
  expectFixtureRefusal(verifyFixtures(dir), '"docs/ledger.md"', /fixture scan incomplete/);

  rmSync(join(dir, file));
  writeTrackedFixture(dir, file, 'clean');
  rmSync(join(dir, 'docs'), { recursive: true });
  symlinkSync(outside, join(dir, 'docs'));
  const ancestor = verifyFixtures(dir);
  expectFixtureRefusal(ancestor, '"docs/ledger.md"', /fixture scan incomplete/);
  assert.doesNotMatch(ancestor.stderr, FIXTURE_REPAIR);

  gitIn(dir, ['update-index', '--force-remove', '--', file]);
  gitIn(dir, ['add', '--', 'docs']);
  expectFixtureRefusal(verifyFixtures(dir), '"docs"', /fixture scan incomplete/);
});

test('Fixture prefix policy AC-3: a linked checkout scans its own index and current bytes', (t) => {
  const dir = checkoutWithNoBase(t);
  const linked = join(dir, 'linked-worktree');
  const file = 'docs/-odd \tname\nledger.md';
  writeTrackedFixture(dir, file, 'clean');
  gitIn(dir, ['commit', '-q', '-m', 'docs: add a sample'], IDENTITY);
  gitIn(dir, ['worktree', 'add', '--detach', linked, 'HEAD']);
  installScript(linked);
  writeTrackedFixture(linked, 'docs/local-example.md', 'clean');
  writeFileSync(join(linked, file), EXCLUDED_FIXTURE_ID);
  writeFileSync(join(linked, 'docs/local-example.md'), EXCLUDED_FIXTURE_ID);
  assert.equal(verifyFixtures(dir).status, 0);
  const result = verifyFixtures(linked);
  expectFixtureRefusal(result, '"docs/-odd \\tname\\nledger.md":1');
  expectFixtureRefusal(result, '"docs/local-example.md":1');
});

test('Fixture prefix policy AC-4: default verification and the stage selector refuse the same fixture', (t) => {
  const dir = checkoutWithNoBase(t);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    type: 'module',
    scripts: { test: 'node --test selftest/*.test.js', verify: 'node scripts/verify.mjs' },
  }));
  writeTrackedFixture(dir, 'selftest/smoke.test.js', "import test from 'node:test';\ntest('smoke', () => {});\n");
  writeTrackedFixture(dir, 'docs/ledger.md', EXCLUDED_FIXTURE_ID);

  const location = '"docs/ledger.md":1';
  const { NODE_TEST_CONTEXT: _runner, ...env } = commandEnv();
  const result = spawnSync('npm', ['run', 'verify'], { cwd: dir, encoding: 'utf8', env });
  if (result.error) throw result.error;
  assert.match(result.stdout, /^verify: suite ok/m, result.stdout + result.stderr);
  expectFixtureRefusal(result, location);
  const selected = verifyFixtures(dir);
  expectFixtureRefusal(selected, location);
  assert.equal(selected.stdout, '');
  assert.equal(selected.stderr.split('\n')[0], result.stderr.split('\n')[0]);
});

test('Fixture prefix policy AC-5: comment allowances and external configuration cannot change the result', (t) => {
  const dir = checkoutWithNoBase(t);
  const home = mkdtempSync(join(tmpdir(), 'flowtrace-fixture-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeTrackedFixture(dir, 'docs/ledger.md', EXCLUDED_FIXTURE_ID);
  const env = { HOME: home };
  const cleanPolicy = verifyFixtures(dir, env);
  expectFixtureRefusal(cleanPolicy, '"docs/ledger.md":1');

  writeTrackedFixture(dir, '.claude/hooks/comment-hygiene.allow', SYNTHETIC_REGISTRY.projects.lantern);
  assert.deepEqual(verifyFixtures(dir, env), cleanPolicy);

  mkdirSync(join(home, '.config'));
  writeFileSync(join(home, '.config', 'fixture-registry.json'), JSON.stringify(SYNTHETIC_REGISTRY));
  assert.deepEqual(verifyFixtures(dir, env), cleanPolicy);
});
