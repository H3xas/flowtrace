/**
 * One `scout batch` process for the lookups of one root.
 *
 * Each stdin line is the JSON argument list of one lookup. Each stdout line is one record:
 * `{ schema_version: 1, line, argv, exit, stdout, stderr }`, the exit status and output of
 * the single call with the same arguments. A record is valid only when it is one JSON object
 * of that shape whose `line` names an input line and whose `argv` equals that line, and no
 * other record names the same line. A lookup with no valid record has no answer here, and its
 * caller runs it as a single process.
 */
import { spawn } from 'node:child_process';

/** Adds `batch` to a comma-separated `SCOUT_EXPERIMENTAL` list that lacks it. */
export function withBatchSwitch(value) {
  const names = String(value ?? '').split(',').map((name) => name.trim()).filter(Boolean);
  if (names.includes('batch')) return String(value);
  return names.length === 0 ? 'batch' : `${value},batch`;
}

function sameArgs(left, right) {
  return Array.isArray(left) && left.length === right.length && left.every((arg, index) => arg === right[index]);
}

function validRecord(value, argvs) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.schema_version !== 1 || !Number.isInteger(value.line) || value.line < 1 || value.line > argvs.length) return null;
  if (!sameArgs(value.argv, argvs[value.line - 1])) return null;
  if (!Number.isInteger(value.exit) || typeof value.stdout !== 'string' || typeof value.stderr !== 'string') return null;
  return value;
}

/**
 * The result of one lookup from its record, in the shape of a single lookup's result. Output
 * above `maxBuffer`, counted over both streams as a single lookup counts it, is the overflow
 * result of a single lookup.
 */
function recordResult(record, maxBuffer) {
  if (Buffer.byteLength(record.stdout, 'utf8') + Buffer.byteLength(record.stderr, 'utf8') > maxBuffer) {
    const error = new Error(`lookup wrote more than ${maxBuffer} bytes`);
    error.code = 'ENOBUFS';
    return { status: null, signal: 'SIGTERM', error, stdout: '', stderr: '' };
  }
  return { status: record.exit, signal: null, error: null, stdout: record.stdout, stderr: record.stderr };
}

/**
 * Runs `argvs` as one batch of `bin` in `cwd`. Gives `{ results, refused }`: `results[i]` is
 * the single-lookup result of `argvs[i]`, or `null` when no valid record answered it, and
 * `refused` is true when no line got a valid record. `timeout` is the time of one lookup; the
 * batch gets it once for each line. A stdout line longer than `maxLine` bytes is not read.
 */
export function runBatchAsync(bin, argvs, {
  cwd, env, timeout, maxBuffer, maxLine = 2 * maxBuffer + 1024 * 1024, setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  return new Promise((settle) => {
    // Each line is read when it ends, and only its valid record is kept, so a child that
    // writes without end holds at most one record for each input line.
    const found = new Map();
    const take = (line) => {
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      const record = validRecord(parsed, argvs);
      if (record) found.set(record.line, found.has(record.line) ? null : record);
    };
    let pending = [];
    let pendingBytes = 0;
    let oversize = false;
    let done = false;
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer !== null) clearTimer(timer);
      if (!oversize && pendingBytes > 0) take(Buffer.concat(pending).toString('utf8'));
      const results = argvs.map((args, index) => {
        const record = found.get(index + 1);
        return record ? recordResult(record, maxBuffer) : null;
      });
      settle({ results, refused: results.every((result) => result === null) });
    };
    let child;
    try {
      child = spawn(bin, ['batch'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      finish();
      return;
    }
    timer = setTimer(() => child.kill('SIGTERM'), timeout * argvs.length);
    child.stdout.on('data', (chunk) => {
      let start = 0;
      for (;;) {
        const end = chunk.indexOf(10, start);
        const part = end === -1 ? chunk.subarray(start) : chunk.subarray(start, end);
        if (!oversize) {
          pendingBytes += part.length;
          if (pendingBytes > maxLine) {
            oversize = true;
            pending = [];
          } else {
            pending.push(part);
          }
        }
        if (end === -1) return;
        if (!oversize) take(Buffer.concat(pending).toString('utf8'));
        pending = [];
        pendingBytes = 0;
        oversize = false;
        start = end + 1;
      }
    });
    // The batch's own stderr carries no record; it is read only so the child never blocks on it.
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.on('error', finish);
    child.on('close', finish);
    child.stdin.end(argvs.map((args) => `${JSON.stringify(args)}\n`).join(''));
  });
}
