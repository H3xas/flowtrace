/**
 * Configuration loading and validation.
 *
 * Repository locations live only in `flowtrace.config.json`, which names machine-local
 * checkouts and is therefore meant to stay untracked. Every path in the file is resolved
 * relative to the file itself. Optional `aliases` carry caller-side route-prefix rewrites
 * the join step applies when a call finds no route; optional `scout.bin` and
 * per-repository `scout: true` enable the trace step's graph hops; optional `sinks.db`
 * overrides the file patterns that make a class a data sink; optional `caseId.calls`
 * names the call sites the Playwright extractor reads test-management case ids from;
 * optional `backend.mockCalls` and `backend.patchCalls` name the calls it reads as a full
 * mock or a patched response when it classifies a browser test's backend;
 * optional `workerPatterns` supplies the backend extractor with a worker-queue
 * framework's own registration, publish, consumer-base, saga-interface, topology-binding,
 * queue-prefix and config-read patterns, since only public idioms are built in, and the
 * trace step with the framework's own consumer entry-method names. Optional per-repository
 * `factsProvider` names an external fact document — a file, or a command that prints
 * one — and the mode its facts merge with the extraction under. Optional
 * `scope.gatePatterns` names the node-ref patterns `scope` reads as an authorization
 * point, defaulting to a built-in naming heuristic.
 *
 * `FLOWTRACE_SCOUT_BIN` in the environment supplies `scout.bin` when the file omits it,
 * so a shared configuration file never has to carry one machine's install path. A value
 * with no path separator is looked up on `PATH`.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { PROVIDER_MERGE_MODES } from './facts.js';
import { defaultConcurrency } from './scout.js';

export const CONFIG_FILENAME = 'flowtrace.config.json';
/** The `factsProvider` fields: exactly one of `file` or `command`, plus a required `merge`. */
export const FACTS_PROVIDER_FIELDS = Object.freeze(['file', 'command', 'merge']);
export const REPO_KINDS = Object.freeze(['backend', 'mobile', 'contracts', 'playwright', 'web', 'email-templates']);
export const REPO_ROLES = Object.freeze(['api', 'worker', 'contracts']);
/** Source subdirectory a `web` repository's extractor walks, relative to its root. */
export const DEFAULT_SRC_SUBPATH = 'src';
export const DEFAULT_DB_SINKS = Object.freeze(['/DataAccess/', 'Repository', 'ResourceService']);
export const DEFAULT_WRITE_PREFIXES = Object.freeze([
  'Insert', 'Update', 'Upsert', 'Set', 'Delete', 'Remove', 'Save', 'Clear',
  'Add', 'Create', 'Archive', 'Mark', 'Increment', 'Decrement', 'Push', 'Replace', 'Write',
]);
export const DEFAULT_READ_PREFIXES = Object.freeze([
  'Get', 'Find', 'Fetch', 'Load', 'Read', 'Exists', 'Count',
  'List', 'Query', 'Search', 'Any', 'Has', 'Is',
]);
/**
 * `scope`'s built-in `gatePatterns`: bare name fragments matched against a walked node's
 * `ref`. A naming heuristic, not a guarantee — it both misses an authorization point named
 * something else and over-reports a method whose name happens to contain one of these
 * words without enforcing anything. `docs/configuration.md` states the same caution.
 */
export const DEFAULT_GATE_PATTERNS = Object.freeze(['Authorize', 'Permission', 'Policy', 'Entitlement', 'Claims']);
/** The `scope` configuration object's only recognised field. */
export const SCOPE_FIELDS = Object.freeze(['gatePatterns']);

/** Environment variable that supplies `scout.bin` when the configuration file omits it. */
export const SCOUT_BIN_ENV = 'FLOWTRACE_SCOUT_BIN';

/** Environment variable that supplies `scout.concurrency` when the configuration file omits it. */
export const SCOUT_CONCURRENCY_ENV = 'FLOWTRACE_SCOUT_CONCURRENCY';

/**
 * The `workerPatterns` fields the backend extractor understands, plus
 * `consumerEntryMethods`, which the trace step reads. Every field is an array of
 * strings validated as regex sources, except `consumerEntryMethods` and `backgroundCalls`, which hold plain
 * method names and are validated as such, and `publishCalls`, whose entries are a verb's
 * regex source with an optional `/N` suffix (see below); `docs/configuration.md` describes
 * what each one matches and which capture groups the whole-regex fields must expose.
 */
export const WORKER_PATTERN_FIELDS = Object.freeze([
  'registrations', 'topologyBindings', 'queuePrefixConstants',
  'publishCalls', 'consumerBases', 'broadcastCalls', 'configReads', 'consumerEntryMethods',
  'messagePaths', 'messageSuffixes', 'sagaInterfaces', 'backgroundCalls',
]);

/** Fields that hold plain method names rather than regex sources. */
const METHOD_NAME_FIELDS = Object.freeze(['consumerEntryMethods', 'backgroundCalls']);

/** Entry kinds the extractor states on its own, so a configured kind may not take one. */
const BUILT_IN_ENTRY_KINDS = Object.freeze(['route', 'hub', 'actor']);
const ENTRY_POINT_FIELDS = Object.freeze(['kind', 'bases', 'methods']);
const IDENTIFIER_RE = /^[A-Za-z_]\w*$/;

function isIdentifierList(value) {
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && IDENTIFIER_RE.test(item));
}

/**
 * `entryPoints`: one refusal for every malformed shape, so a reader never has to learn which
 * part of an entry a message is about before fixing it.
 */
function validateEntryPoints(value, file) {
  if (value === undefined) return [];
  const wellFormed =
    Array.isArray(value) &&
    value.every(
      (item) =>
        item &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        Object.keys(item).length === ENTRY_POINT_FIELDS.length &&
        ENTRY_POINT_FIELDS.every((field) => Object.hasOwn(item, field)) &&
        typeof item.kind === 'string' &&
        /^[a-z0-9-]+$/.test(item.kind) &&
        !BUILT_IN_ENTRY_KINDS.includes(item.kind) &&
        isIdentifierList(item.bases) &&
        isIdentifierList(item.methods),
    );
  if (!wellFormed) {
    fail(
      file,
      `"entryPoints" must be an array of { "kind", "bases", "methods" } objects: kind a lowercase name of letters, digits and hyphens other than ${BUILT_IN_ENTRY_KINDS.join(', ')}, bases and methods non-empty arrays of identifiers`,
    );
  }
  return value.map((item) => ({ kind: item.kind, bases: [...item.bases], methods: [...item.methods] }));
}
export const MOBILE_CYPRESS_FIELDS = Object.freeze(['e2e', 'support']);
const SCAFFOLD_FIELDS = Object.freeze([
  'specRoot', 'specSuffix', 'workerRoot', 'importAliases', 'roles', 'contextFactory',
  'caseIdPlaceholder', 'poll', 'worker', 'clientClassTemplate', 'unresolvedRejectStatus', 'okStatus',
]);
const SCAFFOLD_STRING_FIELDS = Object.freeze([
  'specRoot', 'specSuffix', 'workerRoot', 'caseIdPlaceholder', 'clientClassTemplate',
]);
const SCAFFOLD_IMPORT_ALIAS_FIELDS = Object.freeze(['caseId', 'fixtures', 'utils', 'features', 'generated']);
const SCAFFOLD_ROLE_FIELDS = Object.freeze(['default', 'denied', 'member']);
const SCAFFOLD_CONTEXT_STRING_FIELDS = Object.freeze([
  'store', 'instanceVariable', 'method', 'as', 'api', 'variable',
]);
const SCAFFOLD_CONTEXT_FIELDS = Object.freeze([
  ...SCAFFOLD_CONTEXT_STRING_FIELDS, 'instance', 'fixtures',
]);
const SCAFFOLD_WORKER_FIELDS = Object.freeze(['module', 'client', 'method', 'builder']);
const SCAFFOLD_POLL_FIELDS = Object.freeze(['timeoutMs', 'intervalsMs']);

/**
 * A binary reference is either a path — resolved against the configuration file's own
 * directory so a relative one means the same thing from any working directory — or a bare
 * command name, which is left alone for a `PATH` lookup at spawn time.
 */
function resolveBinValue(value, baseDir) {
  return value.includes('/') || value.includes('\\') ? resolve(baseDir, value) : value;
}

function fail(file, message) {
  throw new Error(`config ${file}: ${message}`);
}

function requireString(value, field, file) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(file, `"${field}" must be a non-empty string`);
  }
  return value.trim();
}

function requireObject(value, field, file) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(file, `"${field}" must be an object`);
  }
  return value;
}

function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

function rejectUnknownFields(value, field, allowed, file) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail(file, `"${field}.${key}" is not a recognised field (expected one of ${allowed.join(', ')})`);
    }
  }
}

function validateStringFields(value, field, file) {
  const validated = {};
  for (const key of Object.keys(value)) {
    validated[key] = requireString(value[key], `${field}.${key}`, file);
  }
  return validated;
}

function validateScaffold(value, file) {
  if (value === undefined) return {};
  const raw = requireObject(value, 'scaffold', file);
  rejectUnknownFields(raw, 'scaffold', SCAFFOLD_FIELDS, file);
  const scaffold = {};

  for (const field of SCAFFOLD_STRING_FIELDS) {
    if (raw[field] !== undefined) scaffold[field] = requireString(raw[field], `scaffold.${field}`, file);
  }

  if (raw.importAliases !== undefined) {
    const aliases = requireObject(raw.importAliases, 'scaffold.importAliases', file);
    rejectUnknownFields(aliases, 'scaffold.importAliases', SCAFFOLD_IMPORT_ALIAS_FIELDS, file);
    scaffold.importAliases = validateStringFields(aliases, 'scaffold.importAliases', file);
  }

  if (raw.roles !== undefined) {
    const roles = requireObject(raw.roles, 'scaffold.roles', file);
    rejectUnknownFields(roles, 'scaffold.roles', SCAFFOLD_ROLE_FIELDS, file);
    scaffold.roles = validateStringFields(roles, 'scaffold.roles', file);
  }

  if (raw.contextFactory !== undefined) {
    const factory = requireObject(raw.contextFactory, 'scaffold.contextFactory', file);
    rejectUnknownFields(factory, 'scaffold.contextFactory', SCAFFOLD_CONTEXT_FIELDS, file);
    const validated = {};
    for (const field of SCAFFOLD_CONTEXT_STRING_FIELDS) {
      if (factory[field] !== undefined) {
        validated[field] = requireString(factory[field], `scaffold.contextFactory.${field}`, file);
      }
    }
    if (factory.instance !== undefined) {
      if (typeof factory.instance !== 'boolean') {
        fail(file, '"scaffold.contextFactory.instance" must be true or false');
      }
      validated.instance = factory.instance;
    }
    if (factory.fixtures !== undefined) {
      if (!Array.isArray(factory.fixtures) || factory.fixtures.some((entry) => typeof entry !== 'string')) {
        fail(file, '"scaffold.contextFactory.fixtures" must be an array of strings');
      }
      validated.fixtures = factory.fixtures.slice();
    }
    scaffold.contextFactory = validated;
  }

  if (raw.poll !== undefined) {
    const poll = requireObject(raw.poll, 'scaffold.poll', file);
    rejectUnknownFields(poll, 'scaffold.poll', SCAFFOLD_POLL_FIELDS, file);
    const validated = {};
    if (poll.timeoutMs !== undefined) {
      if (!isPositiveInteger(poll.timeoutMs)) {
        fail(file, '"scaffold.poll.timeoutMs" must be a positive integer');
      }
      validated.timeoutMs = poll.timeoutMs;
    }
    if (poll.intervalsMs !== undefined) {
      if (
        !Array.isArray(poll.intervalsMs) ||
        poll.intervalsMs.length === 0 ||
        poll.intervalsMs.some((interval) => !isPositiveInteger(interval))
      ) {
        fail(file, '"scaffold.poll.intervalsMs" must be a non-empty array of positive integers');
      }
      validated.intervalsMs = poll.intervalsMs.slice();
    }
    scaffold.poll = validated;
  }

  if (raw.worker !== undefined) {
    const worker = requireObject(raw.worker, 'scaffold.worker', file);
    rejectUnknownFields(worker, 'scaffold.worker', SCAFFOLD_WORKER_FIELDS, file);
    scaffold.worker = validateStringFields(worker, 'scaffold.worker', file);
  }

  if (raw.unresolvedRejectStatus !== undefined) {
    if (
      !Array.isArray(raw.unresolvedRejectStatus) ||
      raw.unresolvedRejectStatus.some((status) => typeof status !== 'number' || !Number.isFinite(status))
    ) {
      fail(file, '"scaffold.unresolvedRejectStatus" must be an array of numbers');
    }
    scaffold.unresolvedRejectStatus = raw.unresolvedRejectStatus.slice();
  }
  if (raw.okStatus !== undefined) {
    if (typeof raw.okStatus !== 'number' || !Number.isFinite(raw.okStatus)) {
      fail(file, '"scaffold.okStatus" must be a number');
    }
    scaffold.okStatus = raw.okStatus;
  }
  return scaffold;
}

/**
 * `scope.gatePatterns`: whole regexes matched against a walked node's `ref`, validated
 * the same way `workerPatterns`' regex-source fields are — a non-empty string that
 * compiles — and defaulting to `DEFAULT_GATE_PATTERNS` when the key is absent, so a run
 * that never configures one still reports something rather than `none` everywhere.
 */
/**
 * `readiness.areas`: the area inventory `readiness` reads when no `--areas` is given. A
 * relative value is read from the configuration file's folder, so the same file names the
 * same inventory from wherever the command runs.
 */
function validateReadiness(value, baseDir, file) {
  if (value === undefined) return null;
  const raw = requireObject(value, 'readiness', file);
  rejectUnknownFields(raw, 'readiness', ['areas'], file);
  if (raw.areas === undefined) return {};
  if (typeof raw.areas !== 'string' || raw.areas.trim() === '') {
    fail(file, '"readiness.areas" must be a non-empty string');
  }
  return { areas: resolve(baseDir, raw.areas) };
}

function validateScope(value, file) {
  if (value === undefined) return { gatePatterns: [...DEFAULT_GATE_PATTERNS] };
  const raw = requireObject(value, 'scope', file);
  rejectUnknownFields(raw, 'scope', SCOPE_FIELDS, file);
  if (raw.gatePatterns === undefined) return { gatePatterns: [...DEFAULT_GATE_PATTERNS] };
  if (
    !Array.isArray(raw.gatePatterns) ||
    raw.gatePatterns.some((entry) => typeof entry !== 'string' || entry.trim() === '')
  ) {
    fail(file, '"scope.gatePatterns" must be an array of non-empty strings');
  }
  const gatePatterns = raw.gatePatterns.map((entry) => {
    const source = entry.trim();
    try {
      new RegExp(source);
    } catch (error) {
      fail(file, `"scope.gatePatterns" entry ${JSON.stringify(source)} is not a valid regular expression (${error.message})`);
    }
    return source;
  });
  return { gatePatterns };
}

/** Resolve the configuration file path, honouring an explicit `--config` value. */
export function resolveConfigPath(explicitPath, cwd = process.cwd()) {
  const candidate = explicitPath
    ? resolve(cwd, explicitPath)
    : resolve(cwd, CONFIG_FILENAME);
  if (!existsSync(candidate)) {
    throw new Error(
      `config: no configuration file at ${candidate} — copy ${CONFIG_FILENAME.replace('.json', '.example.json')} and edit the roots, or pass --config <path>`,
    );
  }
  return candidate;
}

/** Validate a parsed configuration object and resolve its paths against `baseDir`. */
export function validateConfig(raw, { baseDir = process.cwd(), file = CONFIG_FILENAME, env = process.env } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail(file, 'the top level must be an object');
  }
  const out = requireString(raw.out, 'out', file);
  if (!Array.isArray(raw.repos) || raw.repos.length === 0) {
    fail(file, '"repos" must be a non-empty array');
  }
  let aliases = [];
  if (raw.aliases !== undefined) {
    if (!Array.isArray(raw.aliases)) fail(file, '"aliases" must be an array');
    aliases = raw.aliases.map((entry, index) => {
      const at = `aliases[${index}]`;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail(file, `"${at}" must be an object with "from" and "to"`);
      }
      return {
        from: requireString(entry.from, `${at}.from`, file),
        to: requireString(entry.to, `${at}.to`, file),
      };
    });
  }
  // `split` drafts commit subjects; a configured prefix goes in front of each one.
  let split = null;
  if (raw.split !== undefined) {
    const splitRaw = requireObject(raw.split, 'split', file);
    rejectUnknownFields(splitRaw, 'split', ['ticketPrefix'], file);
    split = {};
    if (splitRaw.ticketPrefix !== undefined) {
      const prefix = requireString(splitRaw.ticketPrefix, 'split.ticketPrefix', file);
      if (prefix.trim() === '' || /\s/.test(prefix)) {
        fail(file, '"split.ticketPrefix" must be a non-empty string without whitespace');
      }
      split.ticketPrefix = prefix;
    }
  }
  const readiness = validateReadiness(raw.readiness, baseDir, file);
  let scout = null;
  let fileConcurrency;
  if (raw.scout !== undefined) {
    if (!raw.scout || typeof raw.scout !== 'object' || Array.isArray(raw.scout)) {
      fail(file, '"scout" must be an object with "bin"');
    }
    if (raw.scout.concurrency !== undefined) {
      // JSON cannot tell `4.0` from `4`, so a whole number written with a fraction is the
      // same integer here. Any other spelling is refused rather than clamped: a limit
      // silently replaced by a default would hide the caller's mistake.
      if (!Number.isSafeInteger(raw.scout.concurrency) || raw.scout.concurrency < 1) {
        fail(file, '"scout.concurrency" must be an integer of at least 1');
      }
      fileConcurrency = raw.scout.concurrency;
    }
    scout = { bin: resolveBinValue(requireString(raw.scout.bin, 'scout.bin', file), baseDir) };
  } else if (typeof env[SCOUT_BIN_ENV] === 'string' && env[SCOUT_BIN_ENV].trim() !== '') {
    scout = { bin: resolveBinValue(env[SCOUT_BIN_ENV].trim(), baseDir) };
  }
  if (scout) {
    const fromEnv = env[SCOUT_CONCURRENCY_ENV];
    if (fileConcurrency !== undefined) {
      scout.concurrency = fileConcurrency;
    } else if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
      const text = fromEnv.trim();
      const value = Number(text);
      if (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(value) || value < 1) {
        fail(file, `"${SCOUT_CONCURRENCY_ENV}" must be a decimal integer of at least 1`);
      }
      scout.concurrency = value;
    } else {
      scout.concurrency = defaultConcurrency();
    }
  }

  const sinks = {
    db: [...DEFAULT_DB_SINKS],
    writePrefixes: [...DEFAULT_WRITE_PREFIXES],
    readPrefixes: [...DEFAULT_READ_PREFIXES],
  };
  if (raw.sinks !== undefined) {
    if (!raw.sinks || typeof raw.sinks !== 'object' || Array.isArray(raw.sinks)) {
      fail(file, '"sinks" must be an object');
    }
    for (const field of ['db', 'writePrefixes', 'readPrefixes']) {
      if (raw.sinks[field] === undefined) continue;
      if (!Array.isArray(raw.sinks[field]) || raw.sinks[field].some((value) => typeof value !== 'string')) {
        fail(file, `"sinks.${field}" must be an array of strings`);
      }
      sinks[field] = raw.sinks[field].slice();
    }
  }

  const caseId = { calls: [] };
  if (raw.caseId !== undefined) {
    if (!raw.caseId || typeof raw.caseId !== 'object' || Array.isArray(raw.caseId)) {
      fail(file, '"caseId" must be an object');
    }
    if (raw.caseId.calls !== undefined) {
      if (
        !Array.isArray(raw.caseId.calls) ||
        raw.caseId.calls.some((value) => typeof value !== 'string' || value.trim() === '')
      ) {
        fail(file, '"caseId.calls" must be an array of non-empty strings');
      }
      caseId.calls = raw.caseId.calls.map((value) => value.trim());
    }
  }

  // A guard condition reads only these values: a value taken from the process environment of
  // `extract` would make the same fact set depend on the shell that wrote it.
  let testEnvironment = null;
  if (raw.testEnvironment !== undefined) {
    const value = raw.testEnvironment;
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value).some((entry) => typeof entry !== 'string')) {
      fail(file, '"testEnvironment" must be an object of string values');
    }
    testEnvironment = Object.freeze({ ...value });
  }

  const backend = validateBackend(raw.backend, file);
  const email = validateEmail(raw.email, file);

  const scaffold = validateScaffold(raw.scaffold, file);
  const scope = validateScope(raw.scope, file);
  const entryPoints = validateEntryPoints(raw.entryPoints, file);

  const workerPatterns = Object.fromEntries(WORKER_PATTERN_FIELDS.map((field) => [field, []]));
  if (raw.workerPatterns !== undefined) {
    if (!raw.workerPatterns || typeof raw.workerPatterns !== 'object' || Array.isArray(raw.workerPatterns)) {
      fail(file, `"workerPatterns" must be an object with any of: ${WORKER_PATTERN_FIELDS.join(', ')}`);
    }
    for (const field of Object.keys(raw.workerPatterns)) {
      if (!WORKER_PATTERN_FIELDS.includes(field)) {
        fail(file, `"workerPatterns.${field}" is not a recognised field (expected one of ${WORKER_PATTERN_FIELDS.join(', ')})`);
      }
      const values = raw.workerPatterns[field];
      if (!Array.isArray(values) || values.some((value) => typeof value !== 'string' || value.trim() === '')) {
        fail(file, `"workerPatterns.${field}" must be an array of non-empty strings`);
      }
      workerPatterns[field] = values.map((value) => {
        const source = value.trim();
        if (METHOD_NAME_FIELDS.includes(field)) {
          if (!/^\w+$/.test(source)) {
            fail(file, `"workerPatterns.${field}" entry ${JSON.stringify(source)} is not a method name (letters, digits and underscores only)`);
          }
          return source;
        }
        // A `publishCalls` entry may name the 1-based index of its message argument after a
        // slash (`Defer/2`); a bare verb keeps meaning index 1. Only the verb half is a regex
        // source -- the index half is checked here and never reaches `new RegExp` below.
        let regexSource = source;
        if (field === 'publishCalls' && source.includes('/')) {
          const slash = source.indexOf('/');
          const verb = source.slice(0, slash);
          const index = source.slice(slash + 1);
          if (verb === '' || index.includes('/') || !/^[1-9]\d*$/.test(index)) {
            fail(file, `"workerPatterns.publishCalls" entry ${JSON.stringify(source)} is not a valid "Verb" or "Verb/N" form (N must be a positive integer)`);
          }
          regexSource = verb;
        }
        try {
          new RegExp(regexSource);
        } catch (error) {
          fail(file, `"workerPatterns.${field}" entry ${JSON.stringify(source)} is not a valid regular expression (${error.message})`);
        }
        return source;
      });
    }
  }

  const seen = new Set();
  const repos = raw.repos.map((entry, index) => {
    const at = `repos[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fail(file, `"${at}" must be an object`);
    }
    const id = requireString(entry.id, `${at}.id`, file);
    if (seen.has(id)) fail(file, `"${at}.id" duplicates an earlier repo id "${id}"`);
    seen.add(id);
    const kind = requireString(entry.kind, `${at}.kind`, file);
    if (!REPO_KINDS.includes(kind)) {
      fail(file, `"${at}.kind" must be one of ${REPO_KINDS.join(', ')} (got "${kind}")`);
    }
    const root = requireString(entry.root, `${at}.root`, file);
    let exclude = [];
    if (entry.exclude !== undefined) {
      if (!Array.isArray(entry.exclude) || entry.exclude.some((value) => typeof value !== 'string')) {
        fail(file, `"${at}.exclude" must be an array of strings`);
      }
      exclude = entry.exclude.slice();
    }
    if (entry.scout !== undefined && typeof entry.scout !== 'boolean') {
      fail(file, `"${at}.scout" must be true or false`);
    }
    if (entry.titles !== undefined) {
      if (typeof entry.titles !== 'boolean') fail(file, `"${at}.titles" must be true or false`);
      if (kind !== 'playwright') fail(file, `"${at}.titles" applies to a playwright repository only (kind "${kind}")`);
    }
    let role = [];
    if (entry.role !== undefined) {
      if (!Array.isArray(entry.role) || entry.role.some((value) => typeof value !== 'string')) {
        fail(file, `"${at}.role" must be an array of strings`);
      }
      const unknown = entry.role.find((value) => !REPO_ROLES.includes(value));
      if (unknown !== undefined) {
        fail(file, `"${at}.role" must contain only ${REPO_ROLES.join(', ')} (got "${unknown}")`);
      }
      role = entry.role.slice();
    }
    let srcSubpath = DEFAULT_SRC_SUBPATH;
    if (entry.srcSubpath !== undefined) {
      srcSubpath = requireString(entry.srcSubpath, `${at}.srcSubpath`, file);
    }
    let cypressSubpath = '';
    if (entry.cypressSubpath !== undefined) {
      cypressSubpath = requireString(entry.cypressSubpath, `${at}.cypressSubpath`, file);
    }
    let featureRoots = [];
    if (entry.featureRoots !== undefined) {
      if (!Array.isArray(entry.featureRoots) || entry.featureRoots.some((value) => typeof value !== 'string')) {
        fail(file, `"${at}.featureRoots" must be an array of strings`);
      }
      featureRoots = entry.featureRoots.slice();
    }
    let cypress = null;
    if (entry.cypress !== undefined) {
      if (!entry.cypress || typeof entry.cypress !== 'object' || Array.isArray(entry.cypress)) {
        fail(file, `"${at}.cypress" must be an object`);
      }
      cypress = {};
      for (const field of Object.keys(entry.cypress)) {
        if (!MOBILE_CYPRESS_FIELDS.includes(field)) {
          fail(file, `"${at}.cypress.${field}" is not a recognised field (expected one of ${MOBILE_CYPRESS_FIELDS.join(', ')})`);
        }
        cypress[field] = requireString(entry.cypress[field], `${at}.cypress.${field}`, file);
      }
    }
    let mounts = null;
    if (entry.mounts !== undefined) {
      if (kind !== 'web') fail(file, `"${at}.mounts" applies to a web repository only (kind "${kind}")`);
      const raw = requireObject(entry.mounts, `${at}.mounts`, file);
      mounts = {};
      for (const [component, path] of Object.entries(raw)) {
        if (typeof path !== 'string' || !path.startsWith('/')) {
          fail(file, `"${at}.mounts.${component}" must be a browser path starting with "/"`);
        }
        mounts[component] = path.length > 1 ? path.replace(/\/+$/, '') : path;
      }
    }
    let httpClients = null;
    if (entry.httpClients !== undefined) {
      if (kind !== 'web') fail(file, `"${at}.httpClients" applies to a web repository only (kind "${kind}")`);
      if (!Array.isArray(entry.httpClients) || entry.httpClients.some((name) => typeof name !== 'string' || !IDENTIFIER_NAME_RE.test(name))) {
        fail(file, `"${at}.httpClients" must be an array of JavaScript identifier names`);
      }
      httpClients = entry.httpClients.slice();
    }
    let templates = null;
    if (entry.templates !== undefined && kind !== 'email-templates') {
      fail(file, `"${at}.templates" applies to an email-templates repository only (kind "${kind}")`);
    }
    if (kind === 'email-templates') templates = validateTemplates(entry.templates, at, file);
    let routeAssumptions = null;
    if (entry.routeAssumptions !== undefined) {
      if (kind !== 'web') fail(file, `"${at}.routeAssumptions" applies to a web repository only (kind "${kind}")`);
      const raw = requireObject(entry.routeAssumptions, `${at}.routeAssumptions`, file);
      routeAssumptions = {};
      for (const [condition, value] of Object.entries(raw)) {
        if (typeof value !== 'boolean') fail(file, `"${at}.routeAssumptions" value for ${JSON.stringify(condition)} must be true or false`);
        routeAssumptions[condition.replace(/\s+/g, ' ').trim()] = value;
      }
    }
    let factsProvider = null;
    if (entry.factsProvider !== undefined) {
      const raw = requireObject(entry.factsProvider, `${at}.factsProvider`, file);
      rejectUnknownFields(raw, `${at}.factsProvider`, FACTS_PROVIDER_FIELDS, file);
      if ((raw.file === undefined) === (raw.command === undefined)) {
        fail(file, `"${at}.factsProvider" must name exactly one of "file" or "command"`);
      }
      // The mode is required on purpose: it changes every number downstream, and a
      // silent default would make two configurations with different intent look the same.
      if (raw.merge === undefined) {
        fail(file, `"${at}.factsProvider.merge" is required (one of ${PROVIDER_MERGE_MODES.join(', ')})`);
      }
      if (!PROVIDER_MERGE_MODES.includes(raw.merge)) {
        fail(file, `"${at}.factsProvider.merge" must be one of ${PROVIDER_MERGE_MODES.join(', ')} (got "${String(raw.merge)}")`);
      }
      if (raw.file !== undefined) {
        factsProvider = {
          source: 'file',
          file: resolve(baseDir, requireString(raw.file, `${at}.factsProvider.file`, file)),
          merge: raw.merge,
        };
      } else {
        if (
          !Array.isArray(raw.command) ||
          raw.command.length === 0 ||
          raw.command.some((value) => typeof value !== 'string' || value.trim() === '')
        ) {
          fail(file, `"${at}.factsProvider.command" must be a non-empty array of non-empty strings`);
        }
        const [bin, ...args] = raw.command.map((value) => value.trim());
        factsProvider = { source: 'command', command: [resolveBinValue(bin, baseDir), ...args], merge: raw.merge };
      }
    }
    const exceptionStatuses =
      entry.exceptionStatuses === undefined ? null : validateExceptionStatuses(entry.exceptionStatuses, kind, `${at} (${id})`, file);
    return {
      id, kind, root: resolve(baseDir, root), exclude, scout: entry.scout === true, titles: entry.titles === true, role,
      featureRoots, srcSubpath, cypressSubpath, cypress, factsProvider,
      ...(exceptionStatuses ? { exceptionStatuses } : {}),
      ...(mounts ? { mounts } : {}),
      ...(httpClients ? { httpClients } : {}),
      ...(routeAssumptions ? { routeAssumptions } : {}),
      ...(templates ? { templates } : {}),
    };
  });
  return { file, out: resolve(baseDir, out), repos, aliases, scout, sinks, caseId, testEnvironment, backend, email, workerPatterns, entryPoints, scaffold, split, scope, readiness };
}

const EXCEPTION_TYPE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The statuses a backend repository's own exception types answer when no catch and no
 * registered filter maps them. Every malformed value gets the one message, which names the
 * repository and the key, so a pack fixes the whole shape at once.
 */
function validateExceptionStatuses(value, kind, at, file) {
  const refuse = () =>
    fail(file, `${at}: exceptionStatuses must map a simple exception type name to an integer status from 400 to 599 on a backend repository`);
  if (kind !== 'backend' || !value || typeof value !== 'object' || Array.isArray(value)) refuse();
  const table = {};
  for (const [type, status] of Object.entries(value)) {
    if (!EXCEPTION_TYPE_RE.test(type) || !Number.isInteger(status) || status < 400 || status > 599) refuse();
    table[type] = status;
  }
  return table;
}

const BACKEND_FIELDS = Object.freeze(['mockCalls', 'patchCalls']);
/** A name a call can be written on: what `httpClients` lists is matched as a receiver. */
const IDENTIFIER_NAME_RE = /^[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*$/u;
const CALL_NAME_RE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const BACKEND_SHAPE =
  '"backend" must be an object with optional "mockCalls" and "patchCalls", each an array of call names ' +
  '(an identifier or a dotted chain of identifiers), with no name in both';

/**
 * The call names the Playwright extractor reads as a full mock or as a patch. Every malformed
 * value gets the one message: the key has no spelling that deserves a rule of its own, and a
 * second message would only invite a pack to satisfy one check at a time.
 */
function validateBackend(value, file) {
  const backend = { mockCalls: [], patchCalls: [] };
  if (value === undefined) return backend;
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(file, BACKEND_SHAPE);
  if (Object.keys(value).some((key) => !BACKEND_FIELDS.includes(key))) fail(file, BACKEND_SHAPE);
  for (const field of BACKEND_FIELDS) {
    if (value[field] === undefined) continue;
    const list = value[field];
    if (!Array.isArray(list) || list.some((name) => typeof name !== 'string' || !CALL_NAME_RE.test(name.trim()))) {
      fail(file, BACKEND_SHAPE);
    }
    backend[field] = [...new Set(list.map((name) => name.trim()))];
  }
  if (backend.mockCalls.some((name) => backend.patchCalls.includes(name))) fail(file, BACKEND_SHAPE);
  return backend;
}

const EMAIL_FIELDS = Object.freeze(['reads', 'senders']);
const MEMBER_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const EMAIL_SHAPE =
  '"email" must be an object with optional "reads" and "senders": "reads" an array of ' +
  '{ "call": <call name>, "subject": <argument index, or "<index>.<key>"> }, "senders" an array of { "member": <member name> }';

/** `1` or `"0.subject"`: the argument that holds a subject, and the object key inside it. */
function subjectPosition(value) {
  if (Number.isInteger(value) && value >= 0) return { index: value, key: null };
  if (typeof value !== 'string') return null;
  const match = /^(0|[1-9]\d*)\.([A-Za-z_$][\w$]*)$/.exec(value);
  return match ? { index: Number(match[1]), key: match[2] } : null;
}

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * The email reads and senders the extractors look for. Like `backend`, every malformed value
 * gets the one message. Without the key the lists are empty, and no extractor gives an email fact.
 */
function validateEmail(value, file) {
  const email = { reads: [], senders: [] };
  if (value === undefined) return email;
  if (!isPlainObject(value)) fail(file, EMAIL_SHAPE);
  if (Object.keys(value).some((key) => !EMAIL_FIELDS.includes(key))) fail(file, EMAIL_SHAPE);
  if (value.reads !== undefined) {
    if (!Array.isArray(value.reads)) fail(file, EMAIL_SHAPE);
    email.reads = value.reads.map((entry) => {
      if (!isPlainObject(entry) || Object.keys(entry).some((key) => key !== 'call' && key !== 'subject')) fail(file, EMAIL_SHAPE);
      if (typeof entry.call !== 'string' || !CALL_NAME_RE.test(entry.call.trim())) fail(file, EMAIL_SHAPE);
      const subject = subjectPosition(entry.subject);
      if (!subject) fail(file, EMAIL_SHAPE);
      return { call: entry.call.trim(), subject };
    });
  }
  if (value.senders !== undefined) {
    if (!Array.isArray(value.senders)) fail(file, EMAIL_SHAPE);
    email.senders = value.senders.map((entry) => {
      if (!isPlainObject(entry) || Object.keys(entry).some((key) => key !== 'member')) fail(file, EMAIL_SHAPE);
      if (typeof entry.member !== 'string' || !MEMBER_NAME_RE.test(entry.member.trim())) fail(file, EMAIL_SHAPE);
      return { member: entry.member.trim() };
    });
  }
  return email;
}

const TEMPLATES_FIELDS = Object.freeze(['files', 'id', 'subject']);
const SELECTOR_SEGMENT_RE = /^([A-Za-z_$][\w$-]*)(?:\[([A-Za-z_$][\w$-]*)=([^\]]*)\])?$/;
const templatesShape = (at) =>
  `"${at}.templates" must be an object with "files" (a non-empty array of glob strings), "id" and "subject" ` +
  '(each a selector: dotted keys, where a key may be followed by [field=value])';

/**
 * A selector such as `channels[kind=email].subject`: the keys to follow from the document root,
 * each with an optional filter that picks the one array element whose `field` equals `value`.
 * Returns null for a selector that does not parse.
 */
export function parseSelector(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  const segments = [];
  let depth = 0;
  let current = '';
  for (const ch of text.trim()) {
    if (ch === '[') depth += 1;
    if (ch === ']') depth -= 1;
    if (depth < 0 || depth > 1) return null;
    if (ch === '.' && depth === 0) {
      segments.push(current);
      current = '';
    } else current += ch;
  }
  if (depth !== 0) return null;
  segments.push(current);
  const parsed = [];
  for (const segment of segments) {
    const match = SELECTOR_SEGMENT_RE.exec(segment);
    if (!match) return null;
    parsed.push({ key: match[1], ...(match[2] ? { filter: { field: match[2], value: match[3] } } : {}) });
  }
  return parsed;
}

function validateTemplates(value, at, file) {
  const shape = templatesShape(at);
  if (!isPlainObject(value)) fail(file, shape);
  if (Object.keys(value).some((key) => !TEMPLATES_FIELDS.includes(key))) fail(file, shape);
  const { files } = value;
  if (!Array.isArray(files) || files.length === 0 || files.some((glob) => typeof glob !== 'string' || glob.trim() === '')) {
    fail(file, shape);
  }
  const id = parseSelector(value.id);
  const subject = parseSelector(value.subject);
  if (!id || !subject) fail(file, shape);
  return { files: files.map((glob) => glob.trim()), id: value.id.trim(), subject: value.subject.trim() };
}

/** Read, parse and validate the configuration file. */
export function loadConfig({ configPath, cwd = process.cwd(), env = process.env } = {}) {
  const file = resolveConfigPath(configPath, cwd);
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`config ${file}: not valid JSON (${error.message})`);
  }
  return validateConfig(raw, { baseDir: dirname(file), file, env });
}
