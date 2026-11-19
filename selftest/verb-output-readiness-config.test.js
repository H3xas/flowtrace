/**
 * `readiness.areas` in the configuration names the area inventory `readiness` reads when no
 * `--areas` is given. A relative value is read from the configuration file's folder, not
 * from the folder the command runs in.
 */
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { validateConfig } from '../lib/config.js';
import { REPO_ROOT, runCli } from './helpers.js';

const INVENTORY = 'inventory/areas.txt';

let example;
let base;
let elsewhere;

function writeConfig(name, extra) {
  const path = join(example, name);
  writeFileSync(path, `${JSON.stringify({ ...base, ...extra }, null, 2)}\n`);
  return path;
}

function readiness(config, extra = []) {
  return runCli(['readiness', '--json', '--config', config, ...extra], { cwd: elsewhere });
}

before(() => {
  const dir = mkdtempSync(join(tmpdir(), 'flowtrace-readiness-config-'));
  example = join(dir, 'demo-shop');
  elsewhere = join(dir, 'elsewhere');
  mkdirSync(elsewhere);
  cpSync(join(REPO_ROOT, 'examples', 'demo-shop'), example, {
    recursive: true,
    filter: (source) => !source.split(/[\\/]/).includes('out'),
  });
  base = JSON.parse(readFileSync(join(example, 'flowtrace.config.json'), 'utf8'));
  mkdirSync(join(example, 'inventory'));
  writeFileSync(join(example, INVENTORY), '# every component of the worked example\nshop,**\n');
  const extracted = runCli(['extract', '--config', 'flowtrace.config.json'], { cwd: example });
  assert.equal(extracted.status, 0, extracted.stderr);
});

after(() => {
  if (example) rmSync(join(example, '..'), { recursive: true, force: true });
});

test('Verb output AC-12: a relative readiness.areas resolves against the configuration folder', () => {
  const file = join(example, 'with-key.json');
  const config = validateConfig({ ...base, readiness: { areas: INVENTORY } }, { baseDir: example, file });
  assert.equal(config.readiness.areas, join(example, INVENTORY));
  assert.equal(validateConfig(base, { baseDir: example, file }).readiness, null);
});

test('Verb output AC-12: readiness reads the configured inventory, and an explicit --areas wins', () => {
  const keyed = writeConfig('with-key.json', { readiness: { areas: INVENTORY } });
  const fromKey = readiness(keyed);
  assert.equal(fromKey.status, 0, fromKey.stderr);
  const fromFlag = readiness(join(example, 'flowtrace.config.json'), ['--areas', join(example, INVENTORY)]);
  assert.equal(fromFlag.status, 0, fromFlag.stderr);
  assert.equal(fromKey.stdout, fromFlag.stdout);
  assert.ok(JSON.parse(fromKey.stdout).areas.length > 0);

  const missingKey = writeConfig('with-missing-key.json', { readiness: { areas: 'inventory/none.txt' } });
  const flagWins = readiness(missingKey, ['--areas', join(example, INVENTORY)]);
  assert.equal(flagWins.status, 0, flagWins.stderr);
  assert.equal(flagWins.stdout, fromFlag.stdout);
});

test('Verb output AC-12: with neither the key nor --areas, readiness keeps its usage error', () => {
  const run = readiness(join(example, 'flowtrace.config.json'));
  assert.equal(run.status, 2);
  assert.equal(run.stdout, '');
  assert.match(run.stderr, /readiness requires --areas <file>/);
});

test('Verb output AC-12: a configured inventory that does not exist fails as a missing --areas file does', () => {
  const missingKey = writeConfig('with-missing-key.json', { readiness: { areas: 'inventory/none.txt' } });
  const fromKey = readiness(missingKey);
  const fromFlag = readiness(join(example, 'flowtrace.config.json'), ['--areas', join(example, 'inventory', 'none.txt')]);
  assert.notEqual(fromFlag.status, 0);
  assert.equal(fromKey.status, fromFlag.status);
  assert.equal(fromKey.stderr, fromFlag.stderr);
  assert.match(fromKey.stderr, /no inventory file at /);
});

test('Verb output AC-12: a readiness.areas that is not a non-empty string is refused as other invalid keys are', () => {
  const invalidSplit = writeConfig('bad-split.json', { split: { ticketPrefix: '' } });
  const reference = readiness(invalidSplit);
  assert.match(reference.stderr, /config .*bad-split\.json: /);
  for (const [name, readinessValue, message] of [
    ['bad-empty.json', { areas: '' }, '"readiness.areas" must be a non-empty string'],
    ['bad-number.json', { areas: 3 }, '"readiness.areas" must be a non-empty string'],
    ['bad-blank.json', { areas: '   ' }, '"readiness.areas" must be a non-empty string'],
    ['bad-shape.json', 'inventory/areas.txt', '"readiness" must be an object'],
    ['bad-field.json', { areas: INVENTORY, sheet: 'x' }, 'readiness'],
  ]) {
    const path = writeConfig(name, { readiness: readinessValue });
    const run = readiness(path);
    assert.equal(run.status, reference.status, `${name}: ${run.stderr}`);
    assert.equal(run.stdout, '');
    assert.ok(run.stderr.includes(`config ${path}: `), `${name}: ${run.stderr}`);
    assert.ok(run.stderr.includes(message), `${name}: ${run.stderr}`);
  }
});
