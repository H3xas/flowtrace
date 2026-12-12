import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';

const ROOTS = new Set(['selftest', 'examples', 'bench', 'areas', 'docs']);
const FICTIONAL_PREFIXES = new Set(['ACME', 'BT', 'TC']);
const TRACKER = /(?<![A-Za-z0-9])([A-Z]{2,5})-([0-9]{1,6})(?![A-Za-z0-9])/g;
const INDEX_FIELDS = /^([0-7]{6}) (?:[0-9a-f]{40}|[0-9a-f]{64}) ([0-3])$/;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function inScope(components) {
  const name = components[0];
  if (ROOTS.has(name)) return true;
  return components.length === 1 && (/\.(?:md|markdown)$/i.test(name) || name.includes('.example.'));
}

function trackedFixtures(root) {
  const listed = spawnSync('git', ['ls-files', '--stage', '-z'], {
    cwd: root,
    maxBuffer: Infinity,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (listed.error || listed.status !== 0) throw new Error('Git inventory failed');

  const records = UTF8.decode(listed.stdout).split('\0');
  if (records.pop() !== '') throw new Error('Truncated Git inventory');

  const fixtures = new Map();
  for (const record of records) {
    const tab = record.indexOf('\t');
    const fields = tab < 0 ? null : INDEX_FIELDS.exec(record.slice(0, tab));
    const path = record.slice(tab + 1);
    const components = path.split('/');
    if (!fields || components.some((part) => part === '' || part === '.' || part === '..')
      || (sep === '\\' && /[:\\]/.test(path))) {
      throw new Error('Invalid Git inventory');
    }
    if (!inScope(components)) continue;
    const [, mode, stage] = fields;
    if (stage !== '0' || (mode !== '100644' && mode !== '100755') || fixtures.has(path)) {
      return { fixtures, incomplete: displayPath(path) };
    }
    fixtures.set(path, components);
  }
  return { fixtures, incomplete: null };
}

function readFixture(root, components) {
  let directory = root;
  for (const part of components.slice(0, -1)) {
    directory = join(directory, part);
    if (!lstatSync(directory).isDirectory()) throw new Error('Invalid fixture directory');
  }
  const path = join(directory, components.at(-1));
  if (!lstatSync(path).isFile()) throw new Error('Invalid fixture file');

  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('Invalid fixture descriptor');
    return UTF8.decode(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

function displayPath(path) {
  const redacted = path.replace(TRACKER, (token, prefix) =>
    FICTIONAL_PREFIXES.has(prefix) ? token : '[redacted]');
  // JSON escapes C0 controls. Escape formatting characters that terminals can render invisibly too.
  return JSON.stringify(redacted).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (ch) => {
    return '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0');
  });
}

function allowsTextMatch(match, line, shortLabels) {
  const [token, prefix, digits] = match;
  if (FICTIONAL_PREFIXES.has(prefix)) return true;
  if (shortLabels && prefix === 'AC' && /^[1-9][0-9]{0,2}$/.test(digits)) return true;

  const tail = line.slice(match.index + token.length);
  if (token === 'UTF-8') return !/^\.[0-9]/.test(tail);
  return token === 'LGPL-2' && /^\.1(?![A-Za-z0-9]|\.[0-9])/.test(tail);
}

function fixtureProblems(path, components, content) {
  const problems = [];
  for (const [index, component] of components.entries()) {
    for (const [, prefix] of component.matchAll(TRACKER)) {
      if (!FICTIONAL_PREFIXES.has(prefix)) {
        problems.push(displayPath(path) + ' component ' + (index + 1) + ': unapproved fixture prefix');
      }
    }
  }

  const shortLabels = path.startsWith('selftest/') && (
    path.endsWith('.test.js') || (path.startsWith('selftest/corpus/') && path.endsWith('/README.md'))
  );
  for (const [index, line] of content.split(/\r\n|[\n\r\u2028\u2029]/).entries()) {
    for (const match of line.matchAll(TRACKER)) {
      if (!allowsTextMatch(match, line, shortLabels)) {
        problems.push(displayPath(path) + ':' + (index + 1) + ': unapproved fixture prefix');
      }
    }
  }
  return problems;
}

/**
 * Scan checked-out fixture text and paths from the checkout's tracked index.
 * Return safe locations for policy violations or incomplete inspection.
 */
export function scanFixturePrefixes(root) {
  let inventory;
  try {
    inventory = trackedFixtures(root);
  } catch {
    return { incomplete: 'fixture scan incomplete: tracked paths' };
  }
  if (inventory.incomplete !== null) {
    return { incomplete: 'fixture scan incomplete: ' + inventory.incomplete };
  }

  const problems = [];
  for (const [path, components] of inventory.fixtures) {
    let content;
    try {
      content = readFixture(root, components);
    } catch {
      return { incomplete: 'fixture scan incomplete: ' + displayPath(path) };
    }
    for (const problem of fixtureProblems(path, components, content)) problems.push(problem);
  }
  return { inspected: inventory.fixtures.size, problems };
}
