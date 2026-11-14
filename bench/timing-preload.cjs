'use strict';
/**
 * Preload for `bench/timing.mjs`: records every child process a verb starts, with its class
 * and its time from start to exit, and writes the records to the file
 * `FLOWTRACE_TIMING_LOG` names when the verb process exits.
 *
 * It only observes. It adds no listener to a child's streams and no `error` listener, because
 * either would change what the verb sees: a stream listener can consume data, and an `error`
 * listener turns a thrown spawn failure into a silent one. The verb's stdout, stderr, exit
 * status and written files stay as they are without the preload.
 */
const childProcess = require('node:child_process');
const { appendFileSync, realpathSync, statSync } = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const path = require('node:path');

const LOG = process.env.FLOWTRACE_TIMING_LOG;
const SCOUT = process.env.FLOWTRACE_TIMING_SCOUT_BIN || '';
const PLAYWRIGHT_ARG_RE = /node_modules[\\/](?:@playwright[\\/]test|playwright)[\\/]/;
const records = [];
// Node's own exec helpers call the exported start functions, so a call made while another
// wrapped call is on the stack is that same child and must not be counted twice.
let depth = 0;

function now() {
  return Number(process.hrtime.bigint()) / 1e6;
}

function realOrSelf(file) {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

function isFile(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The file a spawn of `command` runs, found the way the spawn finds it. */
function resolveCommand(command, options) {
  if (typeof command !== 'string' || command === '') return '';
  const cwd = (options && typeof options.cwd === 'string' && options.cwd) || process.cwd();
  if (command.includes('/') || command.includes('\\')) return realOrSelf(path.resolve(cwd, command));
  const env = (options && options.env) || process.env;
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? ['', ...String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext);
      if (isFile(candidate)) return realOrSelf(candidate);
    }
  }
  return command;
}

function isNodeCommand(command) {
  if (command === process.execPath) return true;
  const base = path.basename(String(command)).toLowerCase();
  return base === 'node' || base === 'node.exe';
}

/** One of `git`, `scout`, `playwright` or `other`. */
function classify(command, args, options) {
  const resolved = resolveCommand(command, options);
  const base = path.basename(resolved || String(command)).toLowerCase();
  if (base === 'git' || base === 'git.exe') return 'git';
  if (SCOUT !== '' && resolved === SCOUT) return 'scout';
  if (isNodeCommand(command) && Array.isArray(args) && args.some((arg) => PLAYWRIGHT_ARG_RE.test(String(arg)))) {
    return 'playwright';
  }
  return 'other';
}

/** Splits the overloaded `(file, args?, options?)` form of the start functions. */
function argsAndOptions(rest) {
  const args = Array.isArray(rest[0]) ? rest[0] : [];
  const options = Array.isArray(rest[0]) ? rest[1] : rest[0];
  return { args, options: options && typeof options === 'object' ? options : undefined };
}

/** The first word of a shell command line, enough to name the program it starts. */
function shellProgram(line) {
  const match = /^\s*(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(String(line));
  return match ? match[1] || match[2] || match[3] : '';
}

function record(fn, classOf) {
  const entry = { fn, class: classOf, startMs: now(), endMs: null };
  records.push(entry);
  return entry;
}

function wrapAsync(name, describe) {
  const original = childProcess[name];
  childProcess[name] = function wrapped(...callArgs) {
    if (depth > 0) return original.apply(this, callArgs);
    const { command, args, options } = describe(callArgs);
    const entry = record(name, classify(command, args, options));
    depth += 1;
    let child;
    try {
      child = original.apply(this, callArgs);
    } finally {
      depth -= 1;
    }
    const end = () => {
      if (entry.endMs === null) entry.endMs = now();
    };
    child.once('exit', end);
    child.once('close', end);
    return child;
  };
}

function wrapSync(name, describe) {
  const original = childProcess[name];
  childProcess[name] = function wrapped(...callArgs) {
    if (depth > 0) return original.apply(this, callArgs);
    const { command, args, options } = describe(callArgs);
    const entry = record(name, classify(command, args, options));
    depth += 1;
    try {
      return original.apply(this, callArgs);
    } finally {
      depth -= 1;
      entry.endMs = now();
    }
  };
}

const fileForm = ([file, ...rest]) => ({ command: file, ...argsAndOptions(rest) });
const shellForm = ([line, options]) => ({
  command: shellProgram(line),
  args: [],
  options: options && typeof options === 'object' ? options : undefined,
});
const forkForm = ([modulePath, ...rest]) => {
  const { args, options } = argsAndOptions(rest);
  return { command: process.execPath, args: [modulePath, ...args], options };
};

wrapAsync('spawn', fileForm);
wrapAsync('execFile', fileForm);
wrapAsync('exec', shellForm);
wrapAsync('fork', forkForm);
wrapSync('spawnSync', fileForm);
wrapSync('execFileSync', fileForm);
wrapSync('execSync', shellForm);
syncBuiltinESMExports();

process.on('exit', () => {
  if (!LOG) return;
  const at = now();
  const lines = records.map((entry) => JSON.stringify({
    fn: entry.fn,
    class: entry.class,
    ms: (entry.endMs === null ? at : entry.endMs) - entry.startMs,
    open: entry.endMs === null,
  }));
  try {
    appendFileSync(LOG, lines.length > 0 ? `${lines.join('\n')}\n` : '');
  } catch {
    // The verb's own exit status must not change because the timing log cannot be written.
  }
});
