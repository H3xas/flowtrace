/**
 * `trace --starts <file>` walks many starts in one process and writes one JSON array. A
 * resolved record is the single-start `trace "<start>" --json` record plus `start`. Two pages
 * of the worked example's mobile app share one class name, so that name is ambiguous.
 */
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { REPO_ROOT, runCli } from './helpers.js';

const CONFIG = 'flowtrace.config.json';
const TWIN_A = 'src/app/features/twin-a/twin.page.ts';
const TWIN_B = 'src/app/features/twin-b/twin.page.ts';
const ROUTE = 'POST orders/v1/checkout';

let example;

function twinPage(selector) {
  return [
    "import { Component } from '@angular/core';",
    "import { ReservationService } from '../reservations/reservation.service';",
    '',
    '@Component({',
    `  selector: '${selector}',`,
    "  templateUrl: './twin.page.html',",
    '})',
    'export class TwinPage {',
    '  constructor(private reservations: ReservationService) {}',
    '',
    '  hold() {',
    "    this.reservations.reserve('p2');",
    '  }',
    '}',
    '',
  ].join('\n');
}

before(() => {
  const dir = mkdtempSync(join(tmpdir(), 'flowtrace-starts-'));
  example = join(dir, 'demo-shop');
  cpSync(join(REPO_ROOT, 'examples', 'demo-shop'), example, {
    recursive: true,
    filter: (source) => !source.split(/[\\/]/).includes('out'),
  });
  for (const [file, selector] of [[TWIN_A, 'app-twin-a'], [TWIN_B, 'app-twin-b']]) {
    const target = join(example, 'mobile', file);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, twinPage(selector));
    writeFileSync(join(target, '..', 'twin.page.html'), '<ion-content>\n  <ion-button (click)="hold()">Hold</ion-button>\n</ion-content>\n');
  }
  const extracted = runCli(['extract', '--config', CONFIG], { cwd: example });
  assert.equal(extracted.status, 0, extracted.stderr);
});

after(() => {
  if (example) rmSync(join(example, '..'), { recursive: true, force: true });
});

function cli(args) {
  return runCli([...args, '--config', CONFIG], { cwd: example });
}

function startsFile(name, lines) {
  const path = join(example, name);
  writeFileSync(path, `${lines.join('\n')}\n`);
  return path;
}

function batch(file, extra = []) {
  const run = cli(['trace', '--starts', file, ...extra]);
  return { ...run, records: run.status === 0 || run.status === 4 || run.status === 2 ? JSON.parse(run.stdout || 'null') : null };
}

function single(start, extra = []) {
  const run = cli(['trace', start, '--json', ...extra]);
  assert.ok([0, 4].includes(run.status), `trace ${start} ${extra.join(' ')}: ${run.stderr}`);
  return JSON.parse(run.stdout);
}

test('Verb output AC-5: an ambiguous start gives an ambiguous record and the single-name form keeps its envelope', () => {
  const lone = cli(['trace', 'TwinPage', '--json']);
  assert.equal(lone.status, 2);
  const envelope = JSON.parse(lone.stdout);
  assert.equal(envelope.status, 'ambiguous');
  assert.equal(envelope.candidates.length, 2);

  const file = startsFile('mixed.txt', [
    '# starts of the worked example',
    'ReservationPage',
    '',
    `TwinPage\t${TWIN_B}`,
    'TwinPage',
    `TwinPage\tsrc/app/features/none/twin.page.ts`,
    'NoSuchStartAnywhere',
  ]);
  const run = batch(file);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.records.map((record) => record.start), ['ReservationPage', 'TwinPage', 'TwinPage', 'TwinPage', 'NoSuchStartAnywhere']);
  assert.deepEqual(run.records[0], { start: 'ReservationPage', ...single('ReservationPage') });
  assert.equal(run.records[1].root.file, TWIN_B);
  assert.equal(run.records[1].root.ref, 'TwinPage');
  assert.deepEqual(run.records[2], { start: 'TwinPage', status: 'ambiguous', ambiguous: envelope.candidates });
  assert.equal(run.records[3].status, 'unresolved');
  assert.equal(run.records[4].status, 'unresolved');
  assert.equal(run.records[4].reason, 'no-declaration');
});

test('Verb output AC-5: --start-match first walks the first sorted candidate and all walks each in order', () => {
  const file = startsFile('twin.txt', ['TwinPage']);
  const lone = JSON.parse(cli(['trace', 'TwinPage', '--json']).stdout);
  const order = lone.candidates.map((label) => (label.includes(TWIN_A) ? TWIN_A : TWIN_B));
  assert.deepEqual(order, [TWIN_A, TWIN_B], 'the candidate list is sorted');

  const first = batch(file, ['--start-match', 'first']);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.records.length, 1);
  assert.equal(first.records[0].start, 'TwinPage');
  assert.equal(first.records[0].root.file, order[0]);

  const all = batch(file, ['--start-match', 'all']);
  assert.equal(all.status, 0, all.stderr);
  assert.deepEqual(all.records.map((record) => record.root.file), order);
  assert.deepEqual(all.records[0], first.records[0]);
  const second = batch(startsFile('twin-b.txt', [`TwinPage\t${order[1]}`])).records[0];
  assert.deepEqual(all.records[1], second);
});

test('Verb output AC-6: two runs of one --starts command give byte-identical stdout', () => {
  const file = startsFile('repeat.txt', ['ReservationPage', ROUTE, 'TwinPage', 'NoSuchStartAnywhere']);
  for (const extra of [[], ['--start-match', 'all', '--seeds']]) {
    const one = cli(['trace', '--starts', file, ...extra]);
    const two = cli(['trace', '--starts', file, ...extra]);
    assert.equal(one.status, 0, one.stderr);
    assert.equal(one.stdout, two.stdout);
  }
});

test('Verb output AC-7: each walk option means what it means for a single start, and --json changes nothing', () => {
  const starts = ['ReservationPage', ROUTE];
  const file = startsFile('options.txt', starts);
  for (const extra of [[], ['--seeds'], ['--expand'], ['--depth', '2'], ['--max-nodes', '6'], ['--unscoped'], ['--graph']]) {
    const run = batch(file, extra);
    assert.equal(run.status, 0, `${extra.join(' ')}: ${run.stderr}`);
    assert.deepEqual(
      run.records,
      starts.map((start) => ({ start, ...single(start, extra) })),
      extra.join(' ') || 'no option',
    );
    assert.equal(cli(['trace', '--starts', file, '--json', ...extra]).stdout, run.stdout, `${extra.join(' ')}: --json`);
  }
  const scoped = batch(file, ['--repo', 'mobile']);
  assert.equal(scoped.status, 0, scoped.stderr);
  assert.deepEqual(scoped.records[0], { start: 'ReservationPage', ...single('ReservationPage', ['--repo', 'mobile']) });
  assert.equal(scoped.records[1].status, 'unresolved', 'a route start outside --repo resolves to nothing');
});

test('Verb output AC-7: exits follow --area, and an ambiguous start never changes the exit', () => {
  const unresolved = startsFile('unresolved.txt', ['ReservationPage', 'NoSuchStartAnywhere']);
  assert.equal(batch(unresolved).status, 0);
  const strict = batch(unresolved, ['--require-complete']);
  assert.equal(strict.status, 2, strict.stderr);
  assert.equal(strict.records.length, 2);

  assert.equal(batch(startsFile('ambiguous-only.txt', ['TwinPage']), ['--require-complete']).status, 0);
  const withAmbiguous = batch(startsFile('ambiguous.txt', ['ReservationPage', 'TwinPage']), ['--require-complete']);
  const without = batch(startsFile('plain.txt', ['ReservationPage']), ['--require-complete']);
  assert.equal(withAmbiguous.status, without.status, 'an ambiguous start adds nothing to the exit');

  const budget = startsFile('budget.txt', [ROUTE]);
  const cut = single(ROUTE, ['--max-nodes', '1']);
  assert.notEqual(cut.status.traversal, 'complete', 'a one-node budget leaves the walk incomplete');
  const failed = batch(budget, ['--max-nodes', '1', '--require-complete']);
  assert.equal(failed.status, 4, failed.stderr);
  assert.match(failed.stderr, new RegExp(ROUTE.replace(/[/]/g, '\\/')));
  assert.equal(batch(startsFile('both.txt', [ROUTE, 'NoSuchStartAnywhere']), ['--max-nodes', '1', '--require-complete']).status, 2);
});

test('Verb output AC-7: --starts with a start, --area, --from-handler, --cover-overlay, --mermaid or --html is a usage error', () => {
  const file = startsFile('usage.txt', ['ReservationPage']);
  const area = startsFile('usage-area.txt', [ROUTE]);
  for (const extra of [
    ['ReservationPage'],
    ['--area', area],
    ['--from-handler', 'reserve'],
    ['--cover-overlay', '--mermaid'],
    ['--mermaid'],
    ['--html', join(example, 'starts.html')],
  ]) {
    const run = cli(['trace', '--starts', file, ...extra]);
    assert.equal(run.status, 2, `${extra.join(' ')}: ${run.stderr}`);
    assert.equal(run.stdout, '', extra.join(' '));
  }
  const loose = cli(['trace', 'ReservationPage', '--start-match', 'first']);
  assert.equal(loose.status, 2);
  assert.match(loose.stderr, /--start-match requires --starts/);
  const bad = cli(['trace', '--starts', file, '--start-match', 'some']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--start-match takes first or all/);
  const none = cli(['trace']);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /trace requires a start, --area <file> or --starts <file>/);
});

test('Verb output AC-4: a starts file with CRLF line ends gives the records of the same file with LF line ends', () => {
  const lines = ['# starts', 'ReservationPage', '', ROUTE, `TwinPage\t${TWIN_B}`];
  const lf = batch(startsFile('lf-ends.txt', lines));
  const crlfFile = join(example, 'crlf-ends.txt');
  writeFileSync(crlfFile, `${lines.join('\r\n')}\r\n`);
  const crlf = batch(crlfFile);
  assert.equal(lf.status, 0, lf.stderr);
  assert.equal(crlf.status, 0, crlf.stderr);
  assert.equal(crlf.stdout, lf.stdout);
  assert.deepEqual(crlf.records.map((record) => record.start), ['ReservationPage', ROUTE, 'TwinPage']);
  assert.equal(crlf.records[2].root.file, TWIN_B);
});

test('Verb output AC-7: --starts without a file, or followed by an option, is a usage error', () => {
  for (const args of [['trace', '--starts'], ['trace', '--starts', '--seeds']]) {
    const run = cli(args);
    assert.equal(run.status, 2, `${args.join(' ')}: ${run.stderr}`);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, /--starts requires a file/);
  }
});

// The expected files and lines are the ones the fixture sources are written at, not read back
// from the facts, so a wrong extraction or a wrong resolution cannot agree with itself.
const WEB_STARTS = [
  { start: 'LazyDetailsPanel', ref: 'DetailsPanel', file: 'src/DetailsPanel.tsx', line: 1 },
  { start: 'StartPanel', ref: 'StartPanel', file: 'src/StartPanel.tsx', line: 4 },
  { start: 'DetailsPanel', ref: 'DetailsPanel', file: 'src/DetailsPanel.tsx', line: 1 },
];

test('Verb output AC-4: extracted web starts resolve to their declarations', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'flowtrace-starts-web-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(REPO_ROOT, 'selftest', 'corpus', 'trace-starts-web'), join(dir, 'trace-starts-web'), { recursive: true });
  writeFileSync(
    join(dir, CONFIG),
    JSON.stringify({ out: 'out', repos: [{ id: 'trace-starts-web', kind: 'web', root: 'trace-starts-web' }] }, null, 2),
  );
  const run = (args) => runCli([...args, '--config', CONFIG], { cwd: dir });
  const extracted = run(['extract']);
  assert.equal(extracted.status, 0, extracted.stderr);

  const components = JSON.parse(readFileSync(join(dir, 'out', 'facts', 'trace-starts-web.json'), 'utf8')).facts.filter(
    (fact) => fact.type === 'component',
  );
  const declared = (name) => components.find((fact) => fact.name === name);
  assert.deepEqual(
    ['DetailsPanel', 'StartPanel'].map((name) => [name, declared(name).file, declared(name).line]),
    [['DetailsPanel', 'src/DetailsPanel.tsx', 1], ['StartPanel', 'src/StartPanel.tsx', 4]],
  );
  // A lazy binding stands for the component it loads only in a repository that holds a route
  // tree, which is why the fixture routes both panels.
  assert.equal(declared('LazyDetailsPanel').lazy, './DetailsPanel');
  assert.equal(declared('LazyDetailsPanel').lazyFile, 'src/DetailsPanel.tsx');
  assert.equal(declared('LazyDetailsPanel').lazyName, 'DetailsPanel');

  const starts = join(dir, 'web-starts.txt');
  writeFileSync(starts, `${WEB_STARTS.map((entry) => entry.start).join('\n')}\n`);
  const batched = run(['trace', '--starts', starts]);
  assert.equal(batched.status, 0, batched.stderr);
  const records = JSON.parse(batched.stdout);
  assert.deepEqual(records.map((record) => record.start), WEB_STARTS.map((entry) => entry.start), 'one record per start, in input order');
  WEB_STARTS.forEach((expected, position) => {
    const record = records[position];
    assert.equal(record.status.traversal, 'complete', expected.start);
    assert.deepEqual(
      { repo: record.root.repo, ref: record.root.ref, file: record.root.file, line: record.root.line },
      { repo: 'trace-starts-web', ref: expected.ref, file: expected.file, line: expected.line },
      `${expected.start} roots at its declaration`,
    );
    const alone = run(['trace', expected.start, '--json']);
    assert.equal(alone.status, 0, alone.stderr);
    assert.deepEqual(record, { start: expected.start, ...JSON.parse(alone.stdout) }, `${expected.start} equals its single-start record`);
  });
});

test('Verb output AC-7: trace --area keeps its exits', () => {
  const area = startsFile('area.txt', [ROUTE, 'GET no/v1/such-route']);
  const loose = cli(['trace', '--area', area]);
  assert.equal(loose.status, 0, loose.stderr);
  const strict = cli(['trace', '--area', area, '--require-complete']);
  assert.equal(strict.status, 2);
  const records = JSON.parse(strict.stdout);
  assert.equal(records[1].key, 'GET no/v1/such-route');
  assert.ok(records[1].error);
  assert.ok(readFileSync(area, 'utf8').length > 0);
});
