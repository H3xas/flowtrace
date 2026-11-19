/**
 * `trace --starts <file>`: many starts walked over one load of the facts and one trace index.
 *
 * Each start resolves and walks exactly as `trace "<start>" --json` does it, with the same
 * index the resolution built, so a batch record is the single-start record of that start. A
 * start that names more than one declaration is reported, never guessed, unless the caller
 * asks for the first candidate or for all of them.
 */

import { buildTraceIndex, resolveStart, trace as defaultTrace } from './trace.js';

/** Kinds whose start lists an inventory of what it holds unless the walk is expanded. */
export const INVENTORY_KINDS = new Set(['page', 'component', 'service']);

/**
 * One entry per start line, in file order. A blank line or a `#` comment is skipped, as an
 * `--area` file skips it. A tab ends the start, and the rest of the line is the
 * repository-relative file that declares the wanted candidate; that column is kept as written,
 * because a file name can start or end with a space.
 */
export function parseStartsFile(text) {
  const entries = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const tab = line.indexOf('\t');
    if (tab < 0) entries.push({ start: trimmed, file: null });
    else entries.push({ start: line.slice(0, tab).trim(), file: line.slice(tab + 1) });
  }
  return entries;
}

function unresolved(start, reason, message, frontier) {
  return { start, status: 'unresolved', reason, message, ...(frontier ? { frontier } : {}) };
}

/**
 * The outcome of each entry, in file order: `{ start, walked }` for a walk, or
 * `{ start, record }` for an ambiguous or unresolved start.
 *
 * `shared` holds the walk options every start takes (`depth`, `maxNodes`, `graph`, …), and
 * `pagesOf(node, index)` names the pages of a component start, as the single start reads them.
 */
export function traceStarts(factSets, entries, options = {}) {
  const {
    shared = {},
    seeds = false,
    expand = false,
    startMatch = null,
    pagesOf = null,
    buildIndex = buildTraceIndex,
    walk = defaultTrace,
  } = options;
  const index = buildIndex(factSets);
  const outcomes = [];
  for (const { start, file } of entries) {
    const resolved = resolveStart(factSets, start, {
      index,
      repo: shared.repo,
      repos: shared.repos,
      strictComponentNames: true,
    });
    if (resolved.error) {
      outcomes.push({ start, record: unresolved(start, resolved.reason || 'no-declaration', resolved.error, resolved.frontier) });
      continue;
    }
    let choices = resolved.node ? [{ label: null, node: resolved.node }] : resolved.choices || [];
    if (file !== null) {
      choices = choices.filter((choice) => choice.node && choice.node.file === file);
      if (choices.length === 0) {
        outcomes.push({ start, record: unresolved(start, 'no-declaration', `no candidate of "${start}" is declared in ${file}`) });
        continue;
      }
    }
    if (choices.length > 1 && !startMatch) {
      outcomes.push({ start, record: { start, status: 'ambiguous', ambiguous: choices.map((choice) => choice.label) } });
      continue;
    }
    const picked = choices.length > 1 && startMatch === 'first' ? choices.slice(0, 1) : choices;
    for (const { label, node } of picked) {
      if (!node) {
        outcomes.push({ start, record: unresolved(start, 'no-declaration', `"${label}" names no component to walk`) });
        continue;
      }
      const walked = walk(factSets, start, {
        ...shared,
        index,
        startNode: node,
        seeds,
        inventory: !expand && INVENTORY_KINDS.has(node.kind),
        mobileEntries: true,
        pages: node.mount || !pagesOf ? null : pagesOf(node, index),
      });
      outcomes.push({ start, walked });
    }
  }
  return outcomes;
}
