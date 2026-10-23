/**
 * The command reference is the help text, and the help text and the changelog state each
 * change of the verb output contracts in words a reader can find.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { REPO_ROOT, runCli } from './helpers.js';

function helpText() {
  const help = runCli(['--help'], { cwd: REPO_ROOT });
  assert.equal(help.status, 0, help.stderr);
  return help.stdout;
}

function section(help, start, end) {
  const from = help.indexOf(`\n${start}`);
  const to = help.indexOf(`\n${end}`, from + 1);
  assert.ok(from >= 0 && to > from, start);
  return help.slice(from, to).replace(/\s+/g, ' ');
}

// An entry lives in a fragment file until the release folds it into `## Unreleased`, so both
// places count as the changelog.
function unreleased() {
  const changelog = readFileSync(join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
  const start = changelog.indexOf('## Unreleased');
  const head = start >= 0 ? changelog.slice(start, changelog.indexOf('\n## ', start + 1)) : '';
  const dir = join(REPO_ROOT, 'changes', 'changelog');
  let fragments = '';
  try {
    fragments = readdirSync(dir).filter((name) => name.endsWith('.md')).sort()
      .map((name) => readFileSync(join(dir, name), 'utf8')).join('\n');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return `${head}\n${fragments}`.replace(/\s+/g, ' ');
}

test('Verb output AC-18: docs/cli.md is the help text', () => {
  const reference = readFileSync(join(REPO_ROOT, 'docs', 'cli.md'), 'utf8');
  assert.ok(reference.includes(helpText().trimEnd()), 'docs/cli.md holds the help text');
  execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'docs-check.mjs')], { cwd: REPO_ROOT, stdio: 'pipe' });
});

test('Verb output AC-18: the help states the JSON default, --starts, the next commands and --version', () => {
  const help = helpText();
  const flat = help.replace(/\s+/g, ' ');
  assert.ok(flat.includes('--version print the package version and exit 0'), 'global --version');

  const trace = section(help, 'trace <start>', 'span "<route key>"');
  for (const topic of [
    'JSON output is never folded',
    'nodes.length equals stats.nodes',
    'edges.length equals stats.edges',
    'trace --starts <file> [--start-match first|all]',
    'loads the facts and builds the trace index once',
    '<start><TAB><file>',
    '--start-match first walks the first candidate',
    '--start-match all gives one record for each candidate',
    'status: "ambiguous"',
    'an ambiguous start never changes the exit',
  ]) {
    assert.ok(trace.includes(topic), `trace help: ${topic}`);
  }

  const cover = section(help, 'cover --area', 'scope --area');
  const scope = section(help, 'scope --area', 'affected [--diff');
  const affected = section(help, 'affected [--diff', '\n');
  for (const [name, text, rules] of [
    ['cover', cover, ['seed-none', 'readiness-areas']],
    ['scope', scope, ['no-automation']],
    ['affected', affected, ['uncovered-routes', 'whole-suite', 'baseline']],
  ]) {
    assert.ok(text.includes('"next: flowtrace <args>"'), `${name} help: the next line`);
    for (const rule of rules) assert.ok(text.includes(`rule ${rule}`), `${name} help: rule ${rule}`);
  }
  assert.ok(cover.includes('next: [{ argv, rule }]'), 'cover help: the next array');
  assert.ok(scope.includes(', next }'), 'scope help: the next member');
  assert.ok(affected.includes('widened, next }'), 'affected help: the next member');
  assert.ok(affected.includes('the lines go to stderr'), 'affected help: the one-line modes');
});

test('Verb output AC-18: the changelog has one entry for each change, the JSON fold named as a changed default', () => {
  const text = unreleased();
  for (const topic of [
    'Changed default: trace JSON output',
    'read changed paths from `git diff -z`',
    '`flowtrace --version` prints the package version',
    '`readiness.areas`',
    '`trace --starts <file>` walks many starts',
    '`next: flowtrace <args>`',
  ]) {
    assert.ok(text.includes(topic), `changelog: ${topic}`);
  }
});
