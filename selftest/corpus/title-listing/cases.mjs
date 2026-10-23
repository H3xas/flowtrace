/**
 * Playwright title fixtures with a stub `@playwright/test` whose command line acts as
 * `FLOWTRACE_STUB_PW_MODE` says. `pin.mjs` records what one commit's CLI makes of each mode,
 * and the title listing tests replay the modes with the current CLI.
 *
 * A fixture is written to a temp folder outside git, so no git stamp enters a fact file, and
 * the stub package is written there too, because `node_modules/` is never tracked.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const CONFIG = 'titles.config.json';
export const MODE_ENV = 'FLOWTRACE_STUB_PW_MODE';
export const EVENT_LOG_ENV = 'FLOWTRACE_STUB_EVENT_LOG';
// One fixed value for the extraction time, so a recorded fact file reads the same in a replay.
export const GENERATED_AT = '2026-01-01T00:00:00.000Z';

const SPEC = [
  "import { test } from '@playwright/test';",
  '',
  "test('opens the cart', async () => {});",
  '',
  "for (const size of ['small', 'large']) {",
  '  test(`renders a ${size} card`, async () => {});',
  '}',
  '',
].join('\n');

/**
 * The stub command line. `ok` lists both declarations, `refused` lists one site too few,
 * `nonzero` exits 3 with a reason, `garbage` prints no JSON, `slow` outlives any test-only
 * timeout, `flood` prints more than any test-only limit and `order` waits for the second
 * repository's extractor before it lists.
 */
const STUB_CLI = `#!/usr/bin/env node
'use strict';
const { appendFileSync, readFileSync } = require('node:fs');
const mode = process.env.${MODE_ENV} || 'ok';
const log = process.env.${EVENT_LOG_ENV};
const event = (name) => { if (log) appendFileSync(log, JSON.stringify({ event: name }) + '\\n'); };
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const site = (title, line, column) => ({ title, file: 'tests/cart.spec.ts', line, column });
const listing = (specs) => JSON.stringify({ config: { rootDir: process.cwd() }, suites: [{ file: 'tests/cart.spec.ts', specs }] }, null, 2);
event('listing-start');
if (mode === 'order') {
  // The guard ends a wait that the extractor never answers; it is no pass condition.
  let seen = false;
  for (let waited = 0; waited < 20000 && !seen; waited += 20) {
    seen = readFileSync(log, 'utf8').includes('"extract-start beta"');
    if (!seen) sleep(20);
  }
  if (!seen) { event('listing-guard'); process.exit(1); }
}
if (mode === 'nonzero') { process.stderr.write('\\nError: no tests found in the configured project\\n'); process.exit(3); }
if (mode === 'garbage') { process.stdout.write('Listing tests:\\n  cart.spec.ts\\nTotal: 3 tests\\n'); process.exit(0); }
if (mode === 'slow') sleep(30000);
if (mode === 'flood') process.stdout.write('x'.repeat(4 * 1024 * 1024));
const specs = mode === 'refused'
  ? [site('opens the cart', 3, 1)]
  : [site('opens the cart', 3, 1), site('renders a small card', 6, 3), site('renders a large card', 6, 3)];
process.stdout.write(listing(mode === 'order' ? [] : specs) + '\\n');
event('listing-end');
`;

export function write(dir, path, text) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

/** A fixture with one titled Playwright suite, `suite`, with or without its installed package. */
export function fixture({ installed = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'flowtrace-titles-pin-'));
  write(dir, 'suite/tests/cart.spec.ts', SPEC);
  if (installed) {
    write(dir, 'suite/node_modules/@playwright/test/package.json', `${JSON.stringify({ name: '@playwright/test', version: '0.0.0', bin: { playwright: 'cli.js' } }, null, 2)}\n`);
    write(dir, 'suite/node_modules/@playwright/test/cli.js', STUB_CLI);
  }
  write(dir, CONFIG, `${JSON.stringify({ out: 'out', repos: [{ id: 'suite', kind: 'playwright', root: 'suite', titles: true }] }, null, 2)}\n`);
  return dir;
}

export function remove(dir) {
  rmSync(dir, { recursive: true, force: true });
}

/** The command-line cases: a stub mode, or a suite with no installed package. */
export const CLI_CASES = {
  'listing succeeds': { mode: 'ok' },
  'refused spec files': { mode: 'refused' },
  'missing package': { installed: false },
  'non-zero exit': { mode: 'nonzero' },
  'output that does not parse': { mode: 'garbage' },
};

/**
 * The cases a test-only value reaches: the single-file executable, a run longer than the
 * timeout and output above the limit. The reason text still names the production values.
 */
export const LIMIT_CASES = {
  'single executable': { mode: 'ok', isSingleExecutable: () => true },
  'timeout': { mode: 'slow', timeout: 400 },
  'output above the limit': { mode: 'flood', maxBuffer: 1024 * 1024 },
};

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of Object.keys(env)) if (key.startsWith('FLOWTRACE_') && !(key in extra)) delete env[key];
  return env;
}

/** The text with the fixture folder as `<ROOT>` and this Node as `<NODE>`. */
export function placeholders(dir, text) {
  return String(text ?? '').split(dir).join('<ROOT>').split(process.execPath).join('<NODE>');
}

/** Runs `extract` with `cli` and gives the exit, stdout, stderr and each fact file with the fixed extraction time. */
export function extractWith(cli, dir, mode) {
  const result = spawnSync(process.execPath, [cli, 'extract', '--config', CONFIG], {
    cwd: dir, encoding: 'utf8', env: cleanEnv(mode ? { [MODE_ENV]: mode } : {}),
  });
  if (result.error) throw result.error;
  const factsDir = join(dir, 'out', 'facts');
  const facts = {};
  for (const name of readdirSync(factsDir).sort()) {
    const parsed = JSON.parse(readFileSync(join(factsDir, name), 'utf8'));
    facts[name] = JSON.parse(placeholders(dir, JSON.stringify({ ...parsed, generatedAt: GENERATED_AT })));
  }
  return { status: result.status, stdout: placeholders(dir, result.stdout), stderr: placeholders(dir, result.stderr), facts };
}

/** The listing environment of a limit case. */
export function limitEnv(mode) {
  return cleanEnv({ [MODE_ENV]: mode });
}

/**
 * The `collectTitles` options of a limit case for `spawnSync`: the test-only timeout and limit
 * replace the production values in the call itself.
 */
export function limitOptions(dir, { mode, timeout, maxBuffer, isSingleExecutable = () => false }, spawnSync) {
  return {
    preloadDir: join(dir, 'out'),
    env: limitEnv(mode),
    isSingleExecutable,
    spawn: (command, args, options) => spawnSync(command, args, {
      ...options,
      ...(timeout ? { timeout } : {}),
      ...(maxBuffer ? { maxBuffer } : {}),
    }),
  };
}
