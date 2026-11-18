#!/usr/bin/env node
/**
 * Write the answers of one commit's CLI that the freshness tests compare against.
 *
 * Run it with the CLI of the commit the pins come from:
 *
 *   node pin.mjs --cli /path/to/bin/flowtrace.js [--out expected]
 *
 * `expected/<extraction>.json` holds the fact files that commit's `extract` wrote, and for
 * each tree state the exit, stdout and stderr of every verb run over them. A state whose HEAD
 * moved is also run with a `git` that fails every `status` command. `expected/extract.json`
 * holds the headers `extract` writes for a clean, a dirty, an unborn and a non-git fixture,
 * and the fact set identities `join --snapshot` writes for the clean fact files.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXTRACTIONS, GENERATED_AT, HEAD_MOVED, STATES, VERBS, factFiles, failingStatusGit, fixture, placeFacts, remove, runVerb,
} from './cases.mjs';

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

function extracted(prepare, options) {
  const dir = fixture(options);
  prepare(dir);
  const result = runVerb(CLI, dir, ['extract']);
  if (result.status !== 0) throw new Error(`extract exited ${result.status}: ${result.stderr}`);
  return dir;
}

function headers(dir) {
  return Object.fromEntries(Object.entries(factFiles(dir)).map(([name, { facts, ...header }]) => [name, header]));
}

function withRoot(dir, value) {
  return JSON.parse(JSON.stringify(value).split(dir).join('<ROOT>'));
}

const failing = failingStatusGit();
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

for (const [extraction, prepare] of Object.entries(EXTRACTIONS)) {
  const first = extracted(prepare);
  const facts = withRoot(first, factFiles(first));
  remove(first);
  const states = {};
  for (const [state, change] of Object.entries(STATES)) {
    const dir = fixture();
    prepare(dir);
    placeFacts(dir, JSON.parse(JSON.stringify(facts).split('<ROOT>').join(dir)));
    change(dir);
    const runs = VERBS.map((args) => ({ args, ...runVerb(CLI, dir, args) }));
    const unreadable = HEAD_MOVED.includes(state)
      ? VERBS.map((args) => ({ args, ...runVerb(CLI, dir, args, { PATH: failing.PATH }) }))
      : undefined;
    states[state] = unreadable ? { runs, unreadable } : { runs };
    remove(dir);
  }
  writeFileSync(join(OUT, `${extraction}.json`), `${JSON.stringify({ facts, states }, null, 2)}\n`);
}

const stamps = {};
for (const [label, prepare, options] of [
  ['clean', EXTRACTIONS.clean, {}],
  ['dirty', EXTRACTIONS.dirty, {}],
  ['unborn', () => {}, { unborn: true }],
  ['not a repository', () => {}, { repository: false }],
]) {
  const dir = extracted(prepare, options);
  stamps[label] = withRoot(dir, headers(dir));
  remove(dir);
}
const joined = extracted(EXTRACTIONS.clean);
placeFacts(joined, factFiles(joined));
const snapshot = runVerb(CLI, joined, ['join', '--snapshot', 'out/snapshot.json']);
if (snapshot.status !== 0) throw new Error(`join exited ${snapshot.status}: ${snapshot.stderr}`);
const identities = JSON.parse(readFileSync(join(joined, 'out', 'snapshot.json'), 'utf8')).factSets;
remove(joined);
remove(failing.bin);
writeFileSync(join(OUT, 'extract.json'), `${JSON.stringify({ generatedAt: GENERATED_AT, stamps, identities }, null, 2)}\n`);
