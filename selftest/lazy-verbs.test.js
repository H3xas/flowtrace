/**
 * The CLI loads the modules of a verb only when that verb runs. A recorder preload logs the
 * file of each module that a run resolves, so a test can name the exact set of modules that
 * one invocation loads. The compile cache and the single-file bundle must keep each output.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import module from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

import { bundle } from '../scripts/build-sea.mjs';
import { CLI, REPO_ROOT, copyCorpus, extract } from './helpers.js';

const LIB = join(REPO_ROOT, 'lib');
const DYNAMIC_REFUSAL = 'Unsupported dynamic import: only a literal relative specifier is bundled';

function scratch(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), `flowtrace-lazy-${prefix}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(args, { cwd = REPO_ROOT, env = {}, node = [] } = {}) {
  const childEnv = { ...process.env, ...env };
  for (const [name, value] of Object.entries(childEnv)) if (value === undefined) delete childEnv[name];
  const result = spawnSync(process.execPath, [...node, ...args], { cwd, encoding: 'utf8', env: childEnv });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** A preload that appends the file URL of each module the run resolves to `FLOWTRACE_LOAD_LOG`. */
function recorder(dir) {
  const hooks = join(dir, 'hooks.mjs');
  writeFileSync(
    hooks,
    [
      "import { appendFileSync } from 'node:fs';",
      'export async function resolve(specifier, context, nextResolve) {',
      '  const resolved = await nextResolve(specifier, context);',
      "  if (resolved.url.startsWith('file:')) appendFileSync(process.env.FLOWTRACE_LOAD_LOG, `${resolved.url}\\n`);",
      '  return resolved;',
      '}',
      '',
    ].join('\n'),
  );
  const preload = join(dir, 'recorder.mjs');
  writeFileSync(
    preload,
    `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(hooks).href)});\n`,
  );
  return preload;
}

function libPath(file) {
  return relative(REPO_ROOT, file).split(sep).join('/');
}

/** The `lib/` modules that one CLI run loads, sorted. */
function loadedModules(t, args, cwd) {
  const dir = scratch(t, 'loads');
  const log = join(dir, 'loads.txt');
  writeFileSync(log, '');
  const result = run([CLI, ...args], {
    cwd,
    env: { FLOWTRACE_LOAD_LOG: log },
    node: ['--import', pathToFileURL(recorder(dir)).href],
  });
  assert.equal(result.status, 0, result.stderr);
  const files = readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((url) => fileURLToPath(url))
    .filter((file) => file.startsWith(LIB + sep));
  return [...new Set(files.map(libPath))].sort();
}

/** `files` and every module that they import statically, sorted. */
function staticClosure(...files) {
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/^import\s+(?:[^'";]+?\s+from\s+)?['"](\.[^'"]+)['"]/gm)) {
      walk(resolve(dirname(file), match[1]));
    }
  };
  for (const file of files) walk(join(REPO_ROOT, file));
  return [...seen].map(libPath).sort();
}

const START_SET = staticClosure('lib/config.js', 'lib/facts.js');

function extractedCorpus(t) {
  const dir = copyCorpus(t);
  extract(dir);
  return dir;
}

test('Lazy verb loading AC-33: --help loads only the start set', (t) => {
  assert.deepEqual(loadedModules(t, ['--help'], REPO_ROOT), START_SET);
});

test('Lazy verb loading AC-33: join loads only the start set and the join modules', (t) => {
  const dir = extractedCorpus(t);
  const expected = [...new Set([...START_SET, ...staticClosure('lib/join.js')])].sort();
  assert.deepEqual(loadedModules(t, ['join', '--config', 'gizmo.config.json'], dir), expected);
});

/** The CLI source with comments and string contents replaced by spaces of the same length. */
function codeOnly(source) {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, (text) =>
    /^['"]/.test(text) ? `${text[0]}${' '.repeat(text.length - 2)}${text[0]}` : ' '.repeat(text.length),
  );
}

test('Lazy verb loading AC-33: the CLI imports only the start set statically, and each verb branch imports its modules by a literal specifier', () => {
  const source = readFileSync(CLI, 'utf8');
  const code = codeOnly(source);

  const staticLocal = [...source.matchAll(/^import\s+[^'";]+?\s+from\s+'(\.[^']+)';/gm)].map((match) => match[1]);
  assert.deepEqual(staticLocal.sort(), ['../lib/config.js', '../lib/facts.js']);

  const dynamicAt = [...code.matchAll(/(?<![.\w$])import\s*\(/g)].map((match) => match.index);
  assert.ok(dynamicAt.length > 0);
  for (const at of dynamicAt) {
    assert.match(source.slice(at), /^import\('\.\.?\/[^'`$]+\.js'\)/, source.slice(at, at + 60));
  }

  const dispatchStart = code.indexOf('  try {\n    if (options.command === ');
  assert.ok(dispatchStart > 0, 'the dispatch block is found');
  const dispatch = source.slice(dispatchStart, code.indexOf('\n  } catch (error) {', dispatchStart));
  const branches = dispatch.split(/\n    if \(options\.command === /).slice(1);
  assert.ok(branches.length >= 20, `${branches.length} dispatch branches`);
  for (const branch of branches) {
    const body = branch.slice(0, branch.indexOf('\n    }'));
    assert.match(body, /import\('\.\.\/lib\/[^']+\.js'\)/, `the branch ${branch.slice(0, 40)} imports its modules`);
  }
});

const HAS_COMPILE_CACHE = typeof module.enableCompileCache === 'function';

/** A run of `join` with the compile cache variables cleared and `TMPDIR` set to `temp`. */
function joinWithTemp(dir, temp, { env = {}, node = [] } = {}) {
  return run([CLI, 'join', '--config', 'gizmo.config.json'], {
    cwd: dir,
    node,
    env: { NODE_COMPILE_CACHE: undefined, NODE_DISABLE_COMPILE_CACHE: undefined, TMPDIR: temp, ...env },
  });
}

function filled(dir) {
  return existsSync(dir) && readdirSync(dir, { recursive: true }).length > 0;
}

test('Lazy verb loading AC-34: the compile cache fills the default folder and the folder NODE_COMPILE_CACHE names, when Node has one', (t) => {
  const dir = extractedCorpus(t);
  const temp = scratch(t, 'temp');
  const result = joinWithTemp(dir, temp);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(filled(join(temp, 'node-compile-cache')), HAS_COMPILE_CACHE, 'the default folder under TMPDIR');

  const named = join(scratch(t, 'named'), 'cache');
  const withNamed = joinWithTemp(dir, scratch(t, 'temp'), { env: { NODE_COMPILE_CACHE: named } });
  assert.equal(withNamed.status, 0, withNamed.stderr);
  assert.equal(filled(named), HAS_COMPILE_CACHE, 'the folder NODE_COMPILE_CACHE names');
  assert.deepEqual(withNamed, result);
});

test('Lazy verb loading AC-34: NODE_DISABLE_COMPILE_CACHE leaves the cache folder empty', (t) => {
  const dir = extractedCorpus(t);
  const temp = scratch(t, 'temp');
  const result = joinWithTemp(dir, temp, { env: { NODE_DISABLE_COMPILE_CACHE: '1' } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(filled(join(temp, 'node-compile-cache')), false);
});

test('Lazy verb loading AC-34: without module.enableCompileCache the output is the same and no cache is written', (t) => {
  const dir = extractedCorpus(t);
  const preloadDir = scratch(t, 'preload');
  const preload = join(preloadDir, 'no-compile-cache.mjs');
  writeFileSync(preload, "import module from 'node:module';\ndelete module.enableCompileCache;\n");

  const plain = joinWithTemp(dir, scratch(t, 'temp'));
  const flowPlain = readFileSync(join(dir, 'out', 'flow.json'), 'utf8');
  const temp = scratch(t, 'temp');
  const without = joinWithTemp(dir, temp, { node: ['--import', pathToFileURL(preload).href] });

  assert.equal(without.status, 0, without.stderr);
  assert.deepEqual(without, plain);
  assert.equal(readFileSync(join(dir, 'out', 'flow.json'), 'utf8'), flowPlain);
  assert.equal(existsSync(join(temp, 'node-compile-cache')), false);
});

function writeFiles(dir, files) {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
}

test('Lazy verb loading AC-35: the bundler inlines a literal relative import() and leaves import text in strings and comments alone', (t) => {
  const dir = scratch(t, 'literal');
  writeFiles(dir, {
    'entry.js': [
      '// import(name) in a comment stays a comment',
      "const text = 'import(name) in a string stays a string';",
      "import('./lazy.js').then((lazy) => console.log(`${lazy.value} ${text.length}`));",
      '',
    ].join('\n'),
    'lazy.js': "export const value = 'lazy';\n",
  });
  const out = join(dir, 'out', 'bundle.cjs');
  const { modules } = bundle(join(dir, 'entry.js'), out);
  assert.ok(modules.some((m) => m.path === join(dir, 'lazy.js')), 'the imported module is inlined');

  const direct = run([join(dir, 'entry.js')]);
  assert.equal(direct.status, 0, direct.stderr);
  rmSync(join(dir, 'lazy.js'));
  const bundled = run([out]);
  assert.equal(bundled.status, 0, bundled.stderr);
  assert.equal(bundled.stdout, direct.stdout);
});

const REFUSED_DYNAMIC = [
  ['a computed specifier', "const name = './lazy.js';\nimport(name);\n"],
  ['a template specifier', 'import(`./lazy.js`);\n'],
  ['a builtin specifier', "import('node:fs');\n"],
  ['a package specifier', "import('some-package');\n"],
];

for (const [kind, source] of REFUSED_DYNAMIC) {
  test(`Lazy verb loading AC-35: the bundler refuses ${kind} in import() and writes no bundle`, (t) => {
    const dir = scratch(t, 'refused');
    writeFiles(dir, { 'entry.js': source, 'lazy.js': "export const value = 'lazy';\n" });
    const out = join(dir, 'out', 'bundle.cjs');
    assert.throws(() => bundle(join(dir, 'entry.js'), out), (error) => {
      assert.ok(error.message.startsWith(DYNAMIC_REFUSAL), error.message);
      return true;
    });
    assert.equal(existsSync(out), false);
  });
}

test('Lazy verb loading AC-35: the CLI bundle gives the same --help and join output as the Node run', (t) => {
  const out = join(scratch(t, 'cli'), 'bundle.cjs');
  bundle(CLI, out);

  assert.deepEqual(run([out, '--help']), run([CLI, '--help']));

  const dir = extractedCorpus(t);
  const direct = run([CLI, 'join', '--config', 'gizmo.config.json'], { cwd: dir });
  assert.equal(direct.status, 0, direct.stderr);
  const flowDirect = readFileSync(join(dir, 'out', 'flow.json'), 'utf8');
  const bundled = run([out, 'join', '--config', 'gizmo.config.json'], { cwd: dir });
  assert.deepEqual(bundled, direct);
  assert.equal(readFileSync(join(dir, 'out', 'flow.json'), 'utf8'), flowDirect);
});
