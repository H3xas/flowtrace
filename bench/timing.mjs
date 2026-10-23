#!/usr/bin/env node
/**
 * Verb timing: runs each verb command line of a list against one configuration, one warm-up
 * and then `--runs` measured runs, and writes one JSON document with the median wall time of
 * each verb and the count and time of the child processes it started, by class.
 *
 *   node bench/timing.mjs --config <file> --verbs <file> --runs <n>
 *                         [--cli <bin/flowtrace.js>] [--cpu-prof <dir>] [--focus <fn,...>]
 *                         [--out <file>]
 *
 * The verbs file holds one command line for each line: the arguments after `flowtrace`, with
 * shell-style quotes. Blank lines and lines that start with `#` are ignored. Each run gets
 * `--config <file>` unless its line names `--config` itself, and runs with the configuration's
 * folder as its working directory. bench/README.md documents the fields and the protocol.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PRELOAD = join(HERE, 'timing-preload.cjs');
const DEFAULT_CLI = join(HERE, '..', 'bin', 'flowtrace.js');
const CLASSES = ['git', 'scout', 'playwright', 'other'];
const TOP = 10;
const MAX_OUTPUT = 1024 * 1024 * 1024;

const USAGE = `usage: node bench/timing.mjs --config <file> --verbs <file> --runs <n>
                            [--cli <path>] [--cpu-prof <dir>] [--focus <fn,...>] [--out <file>]`;

function fail(message) {
  process.stderr.write(`timing: ${message}\n${USAGE}\n`);
  process.exit(2);
}

export function parseArgs(argv) {
  const options = { runs: null, cli: DEFAULT_CLI, cpuProf: null, focus: [], out: null, config: null, verbs: null };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) fail(`${flag} needs a value`);
      index += 1;
      return next;
    };
    if (flag === '--config') options.config = resolve(value());
    else if (flag === '--verbs') options.verbs = resolve(value());
    else if (flag === '--runs') {
      const raw = value();
      if (!/^[0-9]+$/.test(raw) || Number(raw) < 1 || !Number.isSafeInteger(Number(raw))) fail('--runs needs a whole number of at least 1');
      options.runs = Number(raw);
    } else if (flag === '--cli') options.cli = resolve(value());
    else if (flag === '--cpu-prof') options.cpuProf = resolve(value());
    else if (flag === '--focus') options.focus = value().split(',').map((name) => name.trim()).filter(Boolean);
    else if (flag === '--out') options.out = resolve(value());
    else if (flag === '-h' || flag === '--help') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else fail(`unknown argument ${flag}`);
  }
  if (!options.config) fail('--config is required');
  if (!options.verbs) fail('--verbs is required');
  if (options.runs === null) fail('--runs is required');
  return options;
}

/** Splits one command line the way a POSIX shell splits words, quotes and backslashes included. */
export function splitCommandLine(line) {
  const words = [];
  let word = '';
  let inWord = false;
  let quote = '';
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote === "'") {
      if (char === "'") quote = '';
      else word += char;
    } else if (quote === '"') {
      if (char === '"') quote = '';
      else if (char === '\\' && index + 1 < line.length && '"\\$`'.includes(line[index + 1])) word += line[++index];
      else word += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
    } else if (char === '\\' && index + 1 < line.length) {
      word += line[++index];
      inWord = true;
    } else if (/\s/.test(char)) {
      if (inWord) words.push(word);
      word = '';
      inWord = false;
    } else {
      word += char;
      inWord = true;
    }
  }
  if (quote !== '') throw new Error(`unclosed ${quote} quote in: ${line}`);
  if (inWord) words.push(word);
  return words;
}

export function readVerbs(file) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((line) => ({ command: line, args: splitCommandLine(line) }));
}

export function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function isFile(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function realOrSelf(file) {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

/**
 * The scout binary the configuration names, resolved as `lib/config.js` and the spawn
 * resolve it: a path against the configuration folder, a bare name on `PATH`.
 */
export function resolveScoutBin(raw, configDir, env = process.env) {
  const value = raw && raw.scout && typeof raw.scout.bin === 'string' && raw.scout.bin.trim() !== ''
    ? raw.scout.bin.trim()
    : String(env.FLOWTRACE_SCOUT_BIN || '').trim();
  if (value === '') return '';
  if (value.includes('/') || value.includes('\\')) return realOrSelf(resolve(configDir, value));
  const exts = process.platform === 'win32' ? ['', ...String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';')] : [''];
  for (const dir of String(env.PATH || '').split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, value + ext);
      if (isFile(candidate)) return realOrSelf(candidate);
    }
  }
  return value;
}

function corpusIdentity(raw, configDir) {
  const repos = Array.isArray(raw.repos) ? raw.repos : [];
  return repos.map((repo) => {
    const root = resolve(configDir, String(repo.root ?? '.'));
    const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
    const head = result.status === 0 ? result.stdout.trim() : null;
    return { id: repo.id ?? null, root, head };
  });
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function readChildren(log) {
  const totals = Object.fromEntries(CLASSES.map((name) => [name, { count: 0, ms: 0 }]));
  let text = '';
  try {
    text = readFileSync(log, 'utf8');
  } catch {
    return totals;
  }
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const entry = JSON.parse(line);
    const bucket = totals[CLASSES.includes(entry.class) ? entry.class : 'other'];
    bucket.count += 1;
    bucket.ms += entry.ms;
  }
  return totals;
}

function runOnce({ cli, args, config, cwd, scoutBin, scratch, label, profileDir }) {
  const log = join(scratch, `${label}.jsonl`);
  rmSync(log, { force: true });
  const nodeArgs = ['--require', PRELOAD];
  if (profileDir) {
    mkdirSync(profileDir, { recursive: true });
    nodeArgs.push('--cpu-prof', `--cpu-prof-dir=${profileDir}`);
  }
  const verbArgs = args.includes('--config') ? args : [...args, '--config', config];
  const started = process.hrtime.bigint();
  const result = spawnSync(process.execPath, [...nodeArgs, cli, ...verbArgs], {
    cwd,
    env: { ...process.env, FLOWTRACE_TIMING_LOG: log, FLOWTRACE_TIMING_SCOUT_BIN: scoutBin },
    maxBuffer: MAX_OUTPUT,
  });
  const wallMs = Number(process.hrtime.bigint() - started) / 1e6;
  if (result.error) throw result.error;
  return {
    wallMs,
    exit: result.status,
    signal: result.signal,
    stdoutSha256: sha256(result.stdout),
    stdoutBytes: result.stdout.length,
    stderrSha256: sha256(result.stderr),
    children: readChildren(log),
  };
}

function frameKey(frame) {
  return `${frame.functionName || '(anonymous)'} ${frame.url || ''}:${(frame.lineNumber ?? -1) + 1}`;
}

/**
 * Self time for each function of one profile: the sum of the time deltas of the samples
 * that stopped in it. With `focus`, also the inclusive time of each named function: the
 * samples whose stack holds it, each sample counted once even through recursion.
 */
export function profileTimes(profile, focus = []) {
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map();
  for (const node of profile.nodes) for (const child of node.children || []) parent.set(child, node.id);
  const self = new Map();
  const inclusive = new Map(focus.map((name) => [name, 0]));
  const samples = profile.samples || [];
  const deltas = profile.timeDeltas || [];
  for (let index = 0; index < samples.length; index += 1) {
    const node = byId.get(samples[index]);
    if (!node) continue;
    const us = deltas[index] || 0;
    const key = frameKey(node.callFrame);
    self.set(key, (self.get(key) || 0) + us);
    if (focus.length > 0) {
      const seen = new Set();
      for (let id = node.id; id !== undefined; id = parent.get(id)) {
        const name = byId.get(id).callFrame.functionName;
        if (inclusive.has(name) && !seen.has(name)) {
          seen.add(name);
          inclusive.set(name, inclusive.get(name) + us);
        }
      }
    }
  }
  return { self, inclusive };
}

function profileSummary(dirs, focus) {
  const self = new Map();
  const inclusive = new Map(focus.map((name) => [name, 0]));
  let profiles = 0;
  for (const dir of dirs) {
    for (const name of readdirSync(dir).filter((file) => file.endsWith('.cpuprofile')).sort()) {
      const times = profileTimes(JSON.parse(readFileSync(join(dir, name), 'utf8')), focus);
      for (const [key, us] of times.self) self.set(key, (self.get(key) || 0) + us);
      for (const [key, us] of times.inclusive) inclusive.set(key, inclusive.get(key) + us);
      profiles += 1;
    }
  }
  const perRun = (us) => (profiles === 0 ? 0 : us / 1000 / profiles);
  const topSelf = [...self.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, TOP)
    .map(([fn, us]) => ({ fn, selfMs: perRun(us) }));
  const summary = { profiles, topSelf };
  if (focus.length > 0) summary.focus = focus.map((fn) => ({ fn, inclusiveMs: perRun(inclusive.get(fn)) }));
  return summary;
}

function slug(text) {
  return text.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'verb';
}

export function medians(runs) {
  const children = Object.fromEntries(CLASSES.map((name) => [name, {
    count: median(runs.map((run) => run.children[name].count)),
    ms: median(runs.map((run) => run.children[name].ms)),
  }]));
  return { wallMs: median(runs.map((run) => run.wallMs)), children };
}

export function main(argv) {
  const options = parseArgs(argv);
  const raw = JSON.parse(readFileSync(options.config, 'utf8'));
  const configDir = dirname(options.config);
  const verbs = readVerbs(options.verbs);
  const scoutBin = resolveScoutBin(raw, configDir);
  const scratch = mkdtempSync(join(tmpdir(), 'flowtrace-timing-'));
  const loadStart = loadavg();
  const corpus = corpusIdentity(raw, configDir);
  const results = [];
  try {
    verbs.forEach((verb, verbIndex) => {
      const label = `${String(verbIndex + 1).padStart(2, '0')}-${slug(verb.command)}`;
      const base = { cli: options.cli, args: verb.args, config: options.config, cwd: configDir, scoutBin, scratch };
      const warm = runOnce({ ...base, label: `${label}-warmup` });
      const runs = [];
      const profileDirs = [];
      for (let run = 1; run <= options.runs; run += 1) {
        const profileDir = options.cpuProf ? join(options.cpuProf, label, `run-${run}`) : null;
        if (profileDir) {
          rmSync(profileDir, { recursive: true, force: true });
          profileDirs.push(profileDir);
        }
        runs.push(runOnce({ ...base, label: `${label}-${run}`, profileDir }));
      }
      const entry = {
        command: verb.command,
        warmup: { wallMs: warm.wallMs, exit: warm.exit, signal: warm.signal },
        runs,
        exits: runs.map((run) => run.exit),
        failures: runs.filter((run) => run.exit !== 0 || run.signal !== null).length,
        median: medians(runs),
      };
      if (options.cpuProf) entry.profile = profileSummary(profileDirs, options.focus);
      results.push(entry);
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const document = {
    schemaVersion: 1,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cli: options.cli,
    config: options.config,
    runs: options.runs,
    scoutBin: scoutBin || null,
    corpus,
    loadAverage: { start: loadStart, end: loadavg() },
    verbs: results,
  };
  const text = `${JSON.stringify(document, null, 2)}\n`;
  if (options.out) {
    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out, text);
  } else {
    process.stdout.write(text);
  }
  return document;
}

if (process.argv[1] && basename(process.argv[1]) === basename(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2));
}
