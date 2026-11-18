#!/usr/bin/env node
/**
 * Writes `expected/<query>.<json|text>/{status,stdout,stderr}` for every query of `cases.mjs`,
 * with a reference CLI for both the extract and the query.
 *
 *   node pin.mjs --cli /path/to/bin/flowtrace.js
 *
 * The eShopOnWeb query is pinned only when a clone is present (see `cases.mjs`).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { COMPLETE, STOPPED, prepare, query, variants } from './cases.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const at = process.argv.indexOf('--cli');
const cli = resolve(at === -1 ? join(HERE, '..', '..', '..', 'bin', 'flowtrace.js') : process.argv[at + 1]);

for (const item of [...COMPLETE, ...STOPPED]) {
  const dir = mkdtempSync(join(tmpdir(), 'flowtrace-routes-of-pin-'));
  try {
    if (!prepare(item, cli, dir)) {
      process.stderr.write(`skipped ${item.name}: no clone of its corpus\n`);
      continue;
    }
    for (const variant of variants([item])) {
      const result = query(variant, cli, dir);
      const target = join(HERE, 'expected', variant.id);
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, 'status'), `${result.status}\n`);
      writeFileSync(join(target, 'stdout'), result.stdout.split(dir).join('<ROOT>'));
      writeFileSync(join(target, 'stderr'), result.stderr.split(dir).join('<ROOT>'));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
