/**
 * The fixture, tree states and verb runs that `pin.mjs` records with the CLI of the commit the
 * pins come from, and that the freshness tests replay with the current CLI.
 *
 * The fact files a case starts from are the ones that commit's `extract` wrote, so a replay
 * reads the header shape of that commit, not one rebuilt by hand. Every commit of the fixture
 * has fixed author, committer and date, so a tree gives the same sha on any machine.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const CONFIG = 'scoped.config.json';
export const AREA = 'area.txt';
// One fixed value for the extraction time, so a recorded fact file reads the same in a replay.
export const GENERATED_AT = '2026-01-01T00:00:00.000Z';

const FIXTURE_ENV = {
  GIT_AUTHOR_NAME: 'flowtrace selftest',
  GIT_AUTHOR_EMAIL: 'selftest@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'flowtrace selftest',
  GIT_COMMITTER_EMAIL: 'selftest@example.invalid',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};
const FIXTURE_GIT = ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];
const SAVE = ['com', 'mit'].join('');

const FILES = {
  '.gitignore': 'out/\n',
  'shop/src/app.ts': "export async function load() { return fetch('/api/shop/v1/items'); }\n",
  'shop/src/old.ts': 'export const old = 1;\n',
  'admin/src/app.ts': 'export const admin = 1;\n',
  'journeys/visit.cy.ts': "cy.visit('/shop');\n",
  'notes/readme.md': 'notes\n',
  [AREA]: 'GET shop/v1/items\n',
  [CONFIG]: `${JSON.stringify({
    out: 'out',
    repos: [
      { id: 'shop', kind: 'web', root: 'shop', cypressSubpath: '../journeys' },
      { id: 'admin', kind: 'web', root: 'admin' },
    ],
  }, null, 2)}\n`,
};

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...FIXTURE_ENV, ...extra };
  for (const key of Object.keys(env)) if (key.startsWith('FLOWTRACE_')) delete env[key];
  return env;
}

export function git(dir, ...args) {
  const result = spawnSync('git', [...FIXTURE_GIT, ...args], { cwd: dir, env: cleanEnv(), encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

export function write(dir, path, text) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

function save(dir, message) {
  git(dir, 'add', '-A');
  git(dir, SAVE, '-q', '-m', message);
}

/** A fresh fixture in a temp folder: two roots of one working tree, one commit. `null` git is a plain folder. */
export function fixture({ repository = true, unborn = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'flowtrace-scoped-pin-'));
  for (const [path, text] of Object.entries(FILES)) write(dir, path, text);
  if (repository) {
    git(dir, 'init', '-q');
    if (!unborn) save(dir, 'fixture');
  }
  return dir;
}

export function remove(dir) {
  rmSync(dir, { recursive: true, force: true });
}

/** A `git` on PATH that fails every `status` command and runs the real one otherwise. */
export function failingStatusGit() {
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const bin = mkdtempSync(join(tmpdir(), 'flowtrace-scoped-git-'));
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nfor arg in "$@"; do if [ "$arg" = status ]; then exit 128; fi; done\nexec "${real}" "$@"\n`);
  chmodSync(join(bin, 'git'), 0o755);
  return { PATH: `${bin}:${process.env.PATH}`, bin };
}

/** The extraction a case starts from: a clean tree, or a change already in a scope. */
export const EXTRACTIONS = {
  clean: () => {},
  dirty: (dir) => write(dir, 'shop/src/app.ts', '// changed before extract\n'),
};

/** The change after extraction. Each state starts from a fresh fixture. */
export const STATES = {
  'clean': () => {},
  'outside every scope': (dir) => write(dir, 'notes/readme.md', 'edited\n'),
  'inside a root': (dir) => write(dir, 'shop/src/app.ts', '// edited\n'),
  'folder outside the root': (dir) => write(dir, 'journeys/visit.cy.ts', '// edited\n'),
  'staged': (dir) => { write(dir, 'admin/src/app.ts', '// staged\n'); git(dir, 'add', 'admin/src/app.ts'); },
  'untracked': (dir) => write(dir, 'shop/src/new.ts', 'x\n'),
  'rename': (dir) => git(dir, 'mv', 'shop/src/old.ts', 'shop/src/renamed.ts'),
  'deletion': (dir) => unlinkSync(join(dir, 'shop/src/old.ts')),
  'head moved': (dir) => { write(dir, 'notes/readme.md', 'committed\n'); save(dir, 'move HEAD'); },
  'head moved, then edited': (dir) => {
    write(dir, 'notes/readme.md', 'committed\n');
    save(dir, 'move HEAD');
    write(dir, 'shop/src/app.ts', '// after the move\n');
  },
};

/** States whose answer does not change when git cannot read the status. */
export const HEAD_MOVED = ['head moved', 'head moved, then edited'];

export const VERBS = [
  ['scope', '--area', AREA, '--json'],
  ['scope', '--area', AREA],
  ['cover', '--area', AREA, '--json'],
  ['trace', '--area', AREA],
  ['affected', '--area', AREA, '--json'],
  ['check', '--area', AREA, '--json'],
];

function placeholder(dir, text) {
  return String(text || '').split(dir).join('<ROOT>');
}

/** Runs one verb with `cli` and gives its exit, stdout and stderr with the folder as `<ROOT>`. */
export function runVerb(cli, dir, args, env = {}) {
  const result = spawnSync(process.execPath, [cli, ...args, '--config', CONFIG], {
    cwd: dir, env: cleanEnv(env), encoding: 'utf8', maxBuffer: 1 << 26,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: placeholder(dir, result.stdout), stderr: placeholder(dir, result.stderr) };
}

/** The fact files `extract` wrote, each with the fixed extraction time, by file name. */
export function factFiles(dir) {
  const factsDir = join(dir, 'out', 'facts');
  const files = {};
  for (const name of readdirSync(factsDir).filter((file) => file.endsWith('.json')).sort()) {
    const parsed = JSON.parse(readFileSync(join(factsDir, name), 'utf8'));
    files[name] = { ...parsed, generatedAt: GENERATED_AT };
  }
  return files;
}

/** Writes recorded fact files into a fixture, as `extract` of the recording commit left them. */
export function placeFacts(dir, files) {
  const factsDir = join(dir, 'out', 'facts');
  rmSync(factsDir, { recursive: true, force: true });
  mkdirSync(factsDir, { recursive: true });
  for (const [name, set] of Object.entries(files)) writeFileSync(join(factsDir, name), `${JSON.stringify(set, null, 2)}\n`);
}
