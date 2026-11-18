#!/usr/bin/env node
/**
 * A code index with the `batch` verb, for the batch tests. It leaves the concurrent scout
 * fixture's own stub as it is: an ordinary lookup runs that stub in this process, and a batch
 * line runs it as a child, so each answer is the fixture stub's answer.
 *
 * `FLOWTRACE_STUB_BATCH` picks how `batch` behaves:
 *
 * | value | batch |
 * |---|---|
 * | unset | the fixture stub's answer to an unknown command, as a build without the verb gives |
 * | `on` | one record for each line, or the switch refusal when `SCOUT_EXPERIMENTAL` lacks `batch` |
 * | `refuse` | the switch refusal |
 * | `signal`, `timeout` | the first record, then a stop by a signal or a hang |
 * | `missing` | no record for the even lines |
 * | `extra` | each record, and one that names no input line |
 * | `garbled` | text that is not JSON for line 1 |
 * | `duplicate` | two records for line 1 |
 * | `unusable` | a record for line 1 with another `argv` |
 * | `oversize` | line 1 with `FLOWTRACE_STUB_BATCH_OUT` and `FLOWTRACE_STUB_BATCH_ERR` characters of `FLOWTRACE_STUB_BATCH_CHAR` as its output |
 *
 * Each batch line is written to `FLOWTRACE_STUB_LOG` in the shape the fixture stub writes for
 * one lookup. Each process this stub starts as, batch or single, is written to the file beside
 * it that ends in `-batch.log`, with its lines and its `SCOUT_EXPERIMENTAL` value.
 */
import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_STUB = join(HERE, '..', 'buoy-signals', 'scout', 'scout-stub.mjs');
const args = process.argv.slice(2);
const mode = process.env.FLOWTRACE_STUB_BATCH || '';
const started = Date.now();
const stubLog = process.env.FLOWTRACE_STUB_LOG || '';
const processLog = stubLog ? stubLog.replace(/(\.log)?$/, '-batch.log') : '';

function logProcess(lines) {
  if (!processLog) return;
  appendFileSync(processLog, `${JSON.stringify({
    pid: process.pid,
    cwd: process.cwd(),
    args,
    lines,
    experimental: process.env.SCOUT_EXPERIMENTAL ?? null,
    start: started,
    end: Date.now(),
  })}\n`);
}

// A pipe write is asynchronous on some platforms, so each write is awaited before the next
// step, and the process ends by itself instead of by `process.exit`.
const write = (value) => new Promise((done) => {
  process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value)}\n`, done);
});

async function batch() {
  const input = await new Promise((done) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
  });
  const lines = input.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
  const names = String(process.env.SCOUT_EXPERIMENTAL || '').split(',').map((name) => name.trim());
  if (mode === 'refuse' || !names.includes('batch')) {
    logProcess(lines);
    await new Promise((done) => process.stderr.write('devscout batch: batch is Experimental; set SCOUT_EXPERIMENTAL=batch to use it\n', done));
    process.exitCode = 2;
    return;
  }

  const childEnv = { ...process.env };
  delete childEnv.FLOWTRACE_STUB_LOG;
  for (const [index, argv] of lines.entries()) {
    const line = index + 1;
    const lineStart = Date.now();
    const run = spawnSync(process.execPath, [FIXTURE_STUB, ...argv], {
      cwd: process.cwd(), env: childEnv, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
    });
    if (stubLog) {
      appendFileSync(stubLog, `${JSON.stringify({ pid: process.pid, cwd: process.cwd(), args: argv, start: lineStart, end: Date.now() })}\n`);
    }
    const record = { schema_version: 1, line, argv, exit: run.status, stdout: run.stdout, stderr: run.stderr };
    if (line === 1 && mode === 'oversize') {
      const char = process.env.FLOWTRACE_STUB_BATCH_CHAR || 'x';
      record.stdout = char.repeat(Number(process.env.FLOWTRACE_STUB_BATCH_OUT || 0));
      record.stderr = char.repeat(Number(process.env.FLOWTRACE_STUB_BATCH_ERR || 0));
    }
    if (mode === 'missing' && line % 2 === 0) continue;
    if (line === 1 && mode === 'garbled') {
      await write('{"schema_version":1,"line":1,');
    } else if (line === 1 && mode === 'unusable') {
      await write({ ...record, argv: [...argv, '--other'] });
    } else {
      await write(record);
      if (line === 1 && mode === 'duplicate') await write(record);
    }
    if (line === 1 && (mode === 'signal' || mode === 'timeout')) {
      logProcess(lines);
      if (mode === 'signal') process.kill(process.pid, 'SIGKILL');
      // Held for good, so only the caller's timeout ends it.
      setInterval(() => {}, 1000);
      await new Promise(() => {});
    }
  }
  if (mode === 'extra') await write({ schema_version: 1, line: lines.length + 1, argv: ['refs', 'Nothing', '--out'], exit: 0, stdout: '', stderr: '' });
  logProcess(lines);
}

if (args[0] !== 'batch' || mode === '') {
  // The fixture stub ends the process itself, so the entry is written as the process exits.
  process.on('exit', () => logProcess(null));
  await import(FIXTURE_STUB);
} else {
  await batch();
}
