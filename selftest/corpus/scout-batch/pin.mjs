#!/usr/bin/env node
/**
 * Writes `expected/answers.json`: the answers a reference commit's scout wrapper gives, one
 * lookup at a time, for the lookups the batch tests ask, and its answer to a lookup that
 * wrote more than the output limit. The batch tests hold their answers against this file.
 *
 *   node pin.mjs --cli /path/to/bin/flowtrace.js
 *
 * The wrapper is read from `lib/scout.js` beside the given CLI. The stub binary is the one
 * beside this file, as a build without the batch verb.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ASKED, OVERFLOW_NAME } from './cases.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const at = process.argv.indexOf('--cli');
const cli = resolve(at === -1 ? join(HERE, '..', '..', '..', 'bin', 'flowtrace.js') : process.argv[at + 1]);
const { createScout } = await import(pathToFileURL(join(dirname(cli), '..', 'lib', 'scout.js')).href);
const { shape } = await import(pathToFileURL(join(HERE, '..', 'buoy-signals', 'pinned.mjs')).href);

const STUB = join(HERE, 'batch-stub.mjs');
const root = mkdtempSync(join(tmpdir(), 'flowtrace-batch-pin-'));
for (const name of Object.keys(process.env)) if (name.startsWith('FLOWTRACE_STUB_')) delete process.env[name];
try {
  const repo = { id: 'r0', kind: 'backend', root, scout: true };
  const answers = {};
  for (const name of ASKED) {
    const scout = createScout({ bin: STUB, repos: [repo], concurrency: 1 });
    answers[name] = await scout.passes((lookups) => shape(lookups.outbound(root, name)));
  }
  const overflow = createScout({
    bin: STUB,
    repos: [repo],
    concurrency: 1,
    runAsync: async () => ({ status: null, signal: 'SIGTERM', error: Object.assign(new Error('over'), { code: 'ENOBUFS' }), stdout: '', stderr: '' }),
  });
  answers[OVERFLOW_NAME] = await overflow.passes((lookups) => shape(lookups.outbound(root, 'HarborBridge')));
  mkdirSync(join(HERE, 'expected'), { recursive: true });
  writeFileSync(join(HERE, 'expected', 'answers.json'), `${JSON.stringify(answers, null, 2)}\n`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
