/**
 * Scout answers kept between invocations.
 *
 * One file for each indexed root, `<out>/scout-cache/<first 32 hex of sha256(root)>.json`,
 * holds the classified answers of lookups made while the root's index had one published
 * generation. The key of an answer is the SHA-256 of the root, the lookup's argument list,
 * that generation, the scout binary's resolved path, size and modification time, and the
 * `SCOUT_*` values flowtrace does not force. The file stores only that hash, never an
 * environment value.
 *
 * Every rule fails closed: a root whose record cannot certify a published generation, a
 * binary that does not resolve, a lookup that is not an answer and a generation that moved
 * during the invocation keep nothing, and a file that cannot be read reads as empty. A kept
 * answer is the classified result a new lookup would give, so a verb prints and writes the
 * same with or without the cache.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync, constants, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

import { discoverRoot } from './git-state.js';
import { ANSWER_EXITS } from './scout.js';

/** The format version of a cache file; a file of any other version reads as empty. */
export const CACHE_FORMAT = 1;
/** The cache folder under the configured `out` directory. */
export const CACHE_DIR = 'scout-cache';

const RECORD_FORMAT = 'devscout-index-state';
const RECORD_VERSION = 2;
// flowtrace sets these for every lookup, so the value in its own environment never reaches scout.
const FORCED = new Set(['SCOUT_REGISTRY', 'SCOUT_CONTENT_DB']);
const INDEX_CHANGED = /index for .* changed while this query ran/;
// The values a classified answer carries beside its edges, which a reader may ask for.
const CARRIED = ['unavailable', 'reason', 'noMatch', 'counts', 'dropped', 'braked'];

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * The generation of the index of `root` as its published record states it, or `null` when the
 * record is missing, does not parse, has another format or version, is an in-progress marker
 * or names no generation. The record lives in the git common directory, so a root outside git
 * has none.
 */
export function publishedGeneration(root, discover = discoverRoot) {
  const found = discover(root);
  if (!found) return null;
  try {
    const record = JSON.parse(readFileSync(join(found.commonDir, 'scout', 'index-state.json'), 'utf8'));
    if (record && record.format === RECORD_FORMAT && record.version === RECORD_VERSION && record.state === 'published'
      && typeof record.generation === 'string' && record.generation !== '') {
      return record.generation;
    }
  } catch {
    // An unreadable record certifies nothing.
  }
  return null;
}

/**
 * The binary a lookup starts, as `{ path, size, mtimeMs }` of its real file, or `null` when it
 * does not resolve. A configured path is taken as it is, and a bare name is looked up on `PATH`
 * the way the start of the process looks it up.
 */
export function binaryIdentity(bin, env = process.env) {
  if (typeof bin !== 'string' || bin.trim() === '') return null;
  const candidates = [];
  if (bin.includes('/') || bin.includes('\\')) {
    // A relative path resolves against the working directory of each lookup, which is its root.
    if (!isAbsolute(bin)) return null;
    candidates.push(bin);
  } else {
    const windows = process.platform === 'win32';
    const extensions = windows ? ['', ...String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)] : [''];
    for (const dir of String(env.PATH || '').split(delimiter)) {
      if (dir === '') continue;
      for (const extension of extensions) candidates.push(join(dir, `${bin}${extension}`));
    }
  }
  for (const candidate of candidates) {
    try {
      const stat = statSync(candidate);
      if (!stat.isFile()) continue;
      if (process.platform !== 'win32') accessSync(candidate, constants.X_OK);
      return { path: realpathSync(candidate), size: stat.size, mtimeMs: stat.mtimeMs };
    } catch {
      // Not this candidate; the process start would try the next one too.
    }
  }
  return null;
}

function scoutValues(env) {
  return Object.keys(env)
    .filter((name) => name.startsWith('SCOUT_') && !FORCED.has(name))
    .sort()
    .map((name) => [name, String(env[name])]);
}

function encode(edges) {
  const value = { edges: JSON.parse(JSON.stringify(Array.from(edges))) };
  for (const name of CARRIED) if (edges[name] !== undefined) value[name] = edges[name];
  return value;
}

function decode(value) {
  const edges = JSON.parse(JSON.stringify(value.edges));
  for (const name of CARRIED) {
    if (value[name] !== undefined) Object.defineProperty(edges, name, { value: JSON.parse(JSON.stringify(value[name])), enumerable: false });
  }
  return edges;
}

/**
 * Whether one finished lookup is an answer its kind classifies, and so may be kept. The exits
 * come from the table the classifiers read, so a reply they accept is not refused here.
 * A kind absent from the table keeps nothing.
 */
function isAnswer(kind, result, edges) {
  if (!result || result.error || result.signal) return false;
  if (!(ANSWER_EXITS[kind] || []).includes(result.status)) return false;
  if (INDEX_CHANGED.test(String(result.stderr || ''))) return false;
  return !(edges && edges.unavailable);
}

/**
 * The cache of one invocation. `get` gives a kept answer or `undefined`; `keep` offers a
 * finished lookup with its raw result; `persist` writes each root that kept a new answer,
 * once, after the verb.
 */
export function createScoutCache({ outDir = 'out', bin, env = process.env, discover = discoverRoot } = {}) {
  const dir = join(resolve(outDir), CACHE_DIR);
  let identity;
  let values;
  const roots = new Map();

  function fileOf(root) {
    return join(dir, `${sha256(root).slice(0, 32)}.json`);
  }

  function readEntries(root, generation) {
    try {
      const stored = JSON.parse(readFileSync(fileOf(root), 'utf8'));
      if (stored && stored.format === CACHE_FORMAT && stored.root === root && stored.generation === generation
        && stored.entries && typeof stored.entries === 'object' && !Array.isArray(stored.entries)) {
        return new Map(Object.entries(stored.entries));
      }
    } catch {
      // A file that cannot be read is an empty cache, replaced at the next write.
    }
    return new Map();
  }

  function rootState(repoRoot) {
    const root = resolve(repoRoot);
    if (!roots.has(root)) roots.set(root, { root, generation: publishedGeneration(root, discover), stored: null, kept: new Map() });
    return roots.get(root);
  }

  function keyOf(state, args) {
    if (identity === undefined) {
      identity = binaryIdentity(bin, env);
      values = scoutValues(env);
    }
    if (!identity || !state.generation) return null;
    return sha256(JSON.stringify([state.root, args, state.generation, identity.path, identity.size, identity.mtimeMs, values]));
  }

  function get(kind, repoRoot, args) {
    const state = rootState(repoRoot);
    const key = keyOf(state, args);
    if (!key) return undefined;
    if (!state.stored) state.stored = readEntries(state.root, state.generation);
    const value = state.kept.get(key) || state.stored.get(key);
    if (!value || typeof value !== 'object' || !Array.isArray(value.edges)) return undefined;
    return decode(value);
  }

  function keep(kind, repoRoot, args, result, edges) {
    if (!isAnswer(kind, result, edges)) return;
    const state = rootState(repoRoot);
    const key = keyOf(state, args);
    if (key) state.kept.set(key, encode(edges));
  }

  function persist() {
    for (const state of roots.values()) {
      if (state.kept.size === 0) continue;
      // An index rebuilt during the invocation may have answered some lookups from each
      // generation, so none of them is kept.
      if (publishedGeneration(state.root, discover) !== state.generation) continue;
      const target = fileOf(state.root);
      const temporary = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        mkdirSync(dir, { recursive: true });
        const entries = readEntries(state.root, state.generation);
        for (const [key, value] of state.kept) entries.set(key, value);
        writeFileSync(temporary, `${JSON.stringify({
          format: CACHE_FORMAT, root: state.root, generation: state.generation, entries: Object.fromEntries(entries),
        })}\n`);
        renameSync(temporary, target);
      } catch {
        // The cache never changes what a verb prints, so a write that fails is dropped.
        rmSync(temporary, { force: true });
      }
    }
  }

  return { get, keep, persist };
}
