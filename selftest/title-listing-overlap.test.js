import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';

import { runExtraction } from '../lib/extract/run.js';
import * as playwrightExtractor from '../lib/extract/playwright.js';
import { collectTitles, startTitleListing } from '../lib/extract/pw-titles.js';
import * as cases from './corpus/title-listing/cases.mjs';
import { CLI, REPO_ROOT } from './helpers.js';

const PINS = join(REPO_ROOT, 'selftest', 'corpus', 'title-listing', 'expected');
const pinned = (name) => JSON.parse(readFileSync(join(PINS, `${name}.json`), 'utf8'));

function fixtureFor(t, options) {
  const dir = cases.fixture(options);
  t.after(() => cases.remove(dir));
  return dir;
}

/** Runs the extract loop in this process and gives what the CLI would print and write. */
async function extractInProcess(dir, config, { loadExtractor, listing, generatedFrom = 'flowtrace test' }) {
  const out = { stdout: '', stderr: '', files: {} };
  await runExtraction(config, config.repos, {
    loadExtractor,
    listing,
    log: (line) => { out.stdout += `${line}\n`; },
    warn: (line) => { out.stderr += `${line}\n`; },
    display: (target) => relative(dir, target),
    writeJson: (target, value) => { out.files[relative(join(dir, 'out', 'facts'), target)] = JSON.parse(JSON.stringify(value)); },
    generatedFrom,
    controlEvidence: () => undefined,
  });
  return out;
}

test('Title listing overlap AC-14: the listing starts before the first extractor and ends after a later one starts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'flowtrace-titles-order-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const suite = cases.fixture();
  t.after(() => cases.remove(suite));
  const log = join(dir, 'events.log');
  writeFileSync(log, '');
  const event = (name) => appendFileSync(log, `${JSON.stringify({ event: name })}\n`);
  const config = {
    out: join(dir, 'out'),
    repos: [
      { id: 'alpha', kind: 'web', root: join(dir, 'alpha') },
      { id: 'beta', kind: 'playwright', root: join(suite, 'suite'), titles: true },
    ],
  };
  // The first extractor starts its work only once the listing runs. A listing that starts
  // later than the extractors never runs, and the guard ends that wait.
  const listingRuns = async () => {
    for (let waited = 0; waited < 20000; waited += 20) {
      if (readFileSync(log, 'utf8').includes('"listing-start"')) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    event('extract-guard');
  };
  const extractor = (id) => async () => {
    if (id === 'alpha') await listingRuns();
    event(`extract-start ${id}`);
    await new Promise((resolve) => setImmediate(resolve));
    event(`extract-end ${id}`);
    return [];
  };
  let listingFiles = null;
  const listing = {
    env: { ...process.env, [cases.MODE_ENV]: 'order', [cases.EVENT_LOG_ENV]: log },
  };
  const result = await extractInProcess(dir, config, {
    loadExtractor: (repo) => {
      if (repo.id === 'beta' && listingFiles === null) listingFiles = existsSync(join(config.out, '.pw-list'));
      return extractor(repo.id);
    },
    listing,
  });

  const events = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line).event);
  assert.ok(!events.includes('listing-guard'), `the listing saw the second extractor start: ${events.join(', ')}`);
  assert.ok(!events.includes('extract-guard'), `the listing ran while the first extractor waited: ${events.join(', ')}`);
  const at = (name) => events.indexOf(name);
  assert.ok(at('listing-start') !== -1 && at('listing-start') < at('extract-start alpha'), events.join(', '));
  assert.ok(at('extract-start beta') !== -1 && at('extract-start beta') < at('listing-end'), events.join(', '));
  assert.equal(listingFiles, true, 'the listing output goes to a file under the out folder');
  assert.equal(existsSync(join(config.out, '.pw-list')), false, 'the title join removes the listing files');
  assert.equal(result.stderr, '');
  assert.deepEqual(result.files['beta.json'].titles, { status: 'ok', facts: 0, refused: 0 });
});

test('Title listing overlap AC-15: extract writes the fact files, stdout, stderr and exit of the base commit', async (t) => {
  const runs = pinned('cli');
  for (const [name, { mode, installed }] of Object.entries(cases.CLI_CASES)) {
    await t.test(name, (st) => {
      const dir = fixtureFor(st, { installed });
      assert.deepEqual(cases.extractWith(CLI, dir, mode), runs[name]);
      assert.equal(existsSync(join(dir, 'out', '.pw-list')), false, 'no listing files stay behind');
    });
  }
});

test('Title listing overlap AC-15: a refused executable, a timeout and output above the limit keep the base reasons', async (t) => {
  const reasons = pinned('limits');
  const base = pinned('cli')['missing package'];
  const baseFacts = base.facts['suite.json'];
  for (const [name, limit] of Object.entries(cases.LIMIT_CASES)) {
    await t.test(name, async (st) => {
      const dir = fixtureFor(st);
      const reason = reasons[name].reason;
      const atRoot = (value) => JSON.parse(JSON.stringify(value).split('<ROOT>').join(dir).split('<NODE>').join(process.execPath));
      const expected = atRoot(reasons[name]);

      assert.deepEqual(collectTitles(join(dir, 'suite'), cases.limitOptions(dir, limit, spawnSync)), expected, 'collectTitles');
      const handle = startTitleListing(join(dir, 'suite'), {
        preloadDir: join(dir, 'out'),
        env: cases.limitEnv(limit.mode),
        isSingleExecutable: limit.isSingleExecutable || (() => false),
        timeout: limit.timeout,
        maxBuffer: limit.maxBuffer,
      });
      assert.deepEqual(await handle.result(), expected, 'startTitleListing');

      const config = JSON.parse(readFileSync(join(dir, cases.CONFIG), 'utf8'));
      config.out = join(dir, 'out');
      config.repos = config.repos.map((repo) => ({ ...repo, root: join(dir, repo.root) }));
      const result = await extractInProcess(dir, config, {
        loadExtractor: () => playwrightExtractor.extract,
        generatedFrom: baseFacts.generatedFrom,
        listing: {
          env: cases.limitEnv(limit.mode),
          isSingleExecutable: limit.isSingleExecutable || (() => false),
          timeout: limit.timeout,
          maxBuffer: limit.maxBuffer,
        },
      });
      assert.equal(result.stdout, base.stdout);
      assert.equal(result.stderr, atRoot(`flowtrace: titles suite: ${reason}\n`));
      const facts = { ...result.files['suite.json'], generatedAt: cases.GENERATED_AT };
      assert.deepEqual(facts, atRoot({ ...baseFacts, titles: { status: 'failed', reason } }));
      assert.equal(existsSync(join(dir, 'out', '.pw-list')), false, 'no listing files stay behind');
    });
  }
});
