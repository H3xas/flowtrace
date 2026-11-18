#!/usr/bin/env node
/**
 * Write the title listing answers of one commit that the title listing tests compare against.
 *
 * Run it with the CLI of the commit the pins come from:
 *
 *   node pin.mjs --cli /path/to/bin/flowtrace.js [--out expected]
 *
 * `expected/cli.json` holds, for each command-line case, the exit, stdout, stderr and fact
 * files of that commit's `extract`. `expected/limits.json` holds the reason that commit's
 * `collectTitles` gives for the single-file executable, a timeout and output above the limit,
 * reached with test-only values.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CLI_CASES, LIMIT_CASES, extractWith, fixture, limitOptions, placeholders, remove } from './cases.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

function argument(flag) {
  const at = process.argv.indexOf(flag);
  return at === -1 ? null : process.argv[at + 1];
}

const cli = argument('--cli');
if (!cli) {
  process.stderr.write('usage: node pin.mjs --cli <bin/flowtrace.js> [--out <dir>]\n');
  process.exit(2);
}
const CLI = resolve(cli);
const OUT = resolve(argument('--out') || join(HERE, 'expected'));
const { collectTitles } = await import(pathToFileURL(join(dirname(CLI), '..', 'lib', 'extract', 'pw-titles.js')).href);

const cliRuns = {};
for (const [name, { mode, installed }] of Object.entries(CLI_CASES)) {
  const dir = fixture({ installed });
  try {
    cliRuns[name] = extractWith(CLI, dir, mode);
  } finally {
    remove(dir);
  }
}

const limits = {};
for (const [name, limit] of Object.entries(LIMIT_CASES)) {
  const dir = fixture();
  try {
    const result = collectTitles(join(dir, 'suite'), limitOptions(dir, limit, spawnSync));
    limits[name] = JSON.parse(placeholders(dir, JSON.stringify(result)));
  } finally {
    remove(dir);
  }
}

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, 'cli.json'), `${JSON.stringify(cliRuns, null, 2)}\n`);
writeFileSync(join(OUT, 'limits.json'), `${JSON.stringify(limits, null, 2)}\n`);
