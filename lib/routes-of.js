/**
 * Reverse reachability for fact-backed points. Resolution chooses one exact fact or
 * declaration, then reuses complete forward route walks to prove membership.
 */

import { buildEvidenceIndex, cover } from './cover.js';
import { isMatchableRoute, normalizeRoute, routeFactKey } from './normalize.js';
import { TimeBudgetStop } from './time-budget.js';
import { buildTraceIndex, factProvenanceKey, trace } from './trace.js';

export const ROUTES_OF_SCHEMA_VERSION = 2;
export const ROUTE_EVIDENCE_NOTE =
  'route evidence is attached to the route and does not prove that the resolved point executed';

const literalField = (type, field, category, comparison, anchor) =>
  Object.freeze({ type, field, category, comparison, anchor });

/** The complete public registry of strings accepted by literal resolution. */
export const SEARCHABLE_LITERAL_FIELDS = Object.freeze([
  literalField('route', 'template', 'route-template', 'route', 'node'),
  literalField('gateway_call', 'template', 'route-template', 'route', 'edge'),
  literalField('method_call', 'calledMethod', 'method-call-target', 'exact', 'edge'),
  literalField('publish', 'message', 'message-key', 'exact', 'edge'),
  literalField('consume', 'message', 'message-key', 'exact', 'edge'),
  literalField('cypress_test', 'test', 'spec-evidence', 'exact', 'evidence'),
  literalField('pw_test', 'test', 'spec-evidence', 'exact', 'evidence'),
]);

const LITERAL_RULES = new Map(
  SEARCHABLE_LITERAL_FIELDS.map((entry) => [`${entry.type}|${entry.field}`, entry]),
);

function compare(left, right) {
  return String(left || '').localeCompare(String(right || ''));
}

function normalizeFile(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function collectFacts(factSets) {
  const facts = [];
  for (const set of factSets || []) {
    for (const fact of set.facts || []) facts.push({ repo: set.repo, kind: set.kind, fact });
  }
  return facts.sort(
    (left, right) =>
      compare(left.repo, right.repo) ||
      compare(left.fact.file, right.fact.file) ||
      Number(left.fact.line) - Number(right.fact.line) ||
      compare(left.fact.type, right.fact.type),
  );
}

function candidateSort(left, right) {
  return (
    compare(left.repo, right.repo) ||
    compare(left.file, right.file) ||
    left.line - right.line ||
    compare(left.kind, right.kind) ||
    compare(left.ref, right.ref)
  );
}

function publicCandidate(candidate) {
  return {
    mode: candidate.mode,
    kind: candidate.kind,
    ref: candidate.ref,
    repo: candidate.repo,
    file: candidate.file,
    line: candidate.line,
  };
}

function declarationCandidate(repo, fact, mode) {
  const method = fact.type === 'effect_handler' ? fact.field : fact.method;
  return {
    mode,
    kind: 'method',
    ref: `${fact.class}.${method}`,
    repo,
    file: fact.file,
    line: fact.line,
    anchor: { kind: 'node', repo, class: fact.class, method, file: fact.file },
  };
}

function exactDeclarationCandidates(facts, input, repoFilter) {
  const match = /^(.*):([1-9][0-9]*)$/.exec(String(input || '').trim());
  if (!match) return [];
  const file = normalizeFile(match[1]);
  const line = Number(match[2]);
  const enclosing = [];
  for (const { repo, fact } of facts) {
    if (repoFilter && repo !== repoFilter) continue;
    if (normalizeFile(fact.file) !== file) continue;
    if (fact.type !== 'method_span' && fact.type !== 'effect_handler') continue;
    const endLine = Number(fact.endLine);
    if (line < fact.line || line > endLine) continue;
    enclosing.push({ repo, fact, width: endLine - fact.line });
  }
  if (enclosing.length === 0) return [];
  const narrowestByRepo = new Map();
  for (const entry of enclosing) {
    const current = narrowestByRepo.get(entry.repo);
    if (current === undefined || entry.width < current) narrowestByRepo.set(entry.repo, entry.width);
  }
  const candidates = enclosing
    .filter((entry) => entry.width === narrowestByRepo.get(entry.repo))
    .map(({ repo, fact }) => declarationCandidate(repo, fact, 'file'));
  const unique = new Map();
  for (const candidate of candidates) {
    const key = `${candidate.repo}|${candidate.file}|${candidate.line}|${candidate.ref}`;
    if (!unique.has(key)) unique.set(key, candidate);
  }
  return [...unique.values()].sort(candidateSort);
}

function symbolCandidates(facts, input, repoFilter) {
  const wanted = String(input || '').trim();
  const matches = [];
  const seen = new Set();
  for (const { repo, fact } of facts) {
    if (repoFilter && repo !== repoFilter) continue;
    if (fact.type !== 'method_span' && fact.type !== 'effect_handler') continue;
    const method = fact.type === 'effect_handler' ? fact.field : fact.method;
    if (wanted !== method && wanted !== `${fact.class}.${method}`) continue;
    const key = `${repo}|${fact.file}|${fact.line}|${fact.class}|${method}`;
    if (seen.has(key)) continue;
    seen.add(key);
    matches.push(declarationCandidate(repo, fact, 'symbol'));
  }
  return matches.sort(candidateSort);
}

function valuesOf(fact, field) {
  const value = fact[field];
  return Array.isArray(value) ? value : [value];
}

function literalEquals(rule, candidate, input) {
  if (typeof candidate !== 'string') return false;
  if (rule.comparison === 'route') return normalizeRoute(candidate) === normalizeRoute(input);
  return candidate === input;
}

function literalCandidate(repo, fact, rule, value) {
  const base = {
    mode: 'literal',
    kind: rule.category,
    ref: `${fact.type}.${rule.field}=${JSON.stringify(value)}`,
    repo,
    file: fact.file,
    line: fact.line,
  };
  if (rule.anchor === 'node') {
    return {
      ...base,
      anchor: { kind: 'node', repo, nodeKind: 'route', file: fact.file, line: fact.line },
    };
  }
  if (rule.anchor === 'evidence') {
    return {
      ...base,
      anchor: {
        kind: 'evidence',
        repo,
        spec: fact.spec,
        test: fact.test,
        file: fact.file,
        line: fact.line,
        factType: fact.type,
      },
    };
  }
  return {
    ...base,
    anchor: { kind: 'edge', key: factProvenanceKey(repo, fact) },
  };
}

function literalCandidates(facts, input, repoFilter) {
  const wanted = String(input || '');
  const candidates = [];
  const seen = new Set();
  for (const { repo, fact } of facts) {
    if (repoFilter && repo !== repoFilter) continue;
    if (fact.type === 'route' && !isMatchableRoute(fact)) continue;
    for (const [field, value] of Object.entries(fact)) {
      const rule = LITERAL_RULES.get(`${fact.type}|${field}`);
      if (!rule) continue;
      for (const item of valuesOf(fact, field)) {
        if (!literalEquals(rule, item, wanted)) continue;
        const candidate = literalCandidate(repo, fact, rule, item);
        const key = `${candidate.repo}|${candidate.file}|${candidate.line}|${candidate.ref}`;
        if (seen.has(key)) continue;
        seen.add(key);
        candidates.push(candidate);
      }
    }
  }
  return candidates.sort(candidateSort);
}

function finishResolution(input, mode, tried, candidates) {
  if (candidates.length === 0) return { status: 'unresolved', input, mode, tried };
  if (candidates.length > 1) {
    return {
      status: 'ambiguous',
      input,
      mode,
      tried,
      candidates,
    };
  }
  return { status: 'resolved', input, mode, tried, candidate: candidates[0] };
}

/** Resolve in file:line, method-symbol, literal order unless a mode is forced. */
export function resolvePoint(factSets, input, options = {}) {
  const facts = collectFacts(factSets);
  const forced = options.mode;
  const resolvers = {
    file: () => exactDeclarationCandidates(facts, input, options.repo),
    symbol: () => symbolCandidates(facts, input, options.repo),
    literal: () => literalCandidates(facts, input, options.repo),
  };
  const order = forced ? [forced] : ['file', 'symbol', 'literal'];
  const tried = [];
  for (const mode of order) {
    tried.push(mode);
    const candidates = resolvers[mode]();
    if (candidates.length > 0) return finishResolution(input, mode, tried, candidates);
  }
  return finishResolution(input, forced || 'auto', tried, []);
}

function routeEntries(factSets) {
  return collectFacts(factSets)
    .filter(({ fact }) => fact.type === 'route' && isMatchableRoute(fact))
    .map(({ repo, fact }) => ({ repo, fact, key: routeFactKey(fact) }))
    .sort(
      (left, right) =>
        compare(left.key, right.key) ||
        compare(left.repo, right.repo) ||
        compare(left.fact.file, right.fact.file) ||
        left.fact.line - right.fact.line,
    );
}

function nodeMatches(node, anchor) {
  if (anchor.nodeKind) {
    return (
      node.kind === anchor.nodeKind &&
      node.repo === anchor.repo &&
      normalizeFile(node.file) === normalizeFile(anchor.file) &&
      node.line === anchor.line
    );
  }
  const declarationNode =
    node.kind === 'method' ||
    node.kind === 'action' ||
    (node.kind === 'db' && (node.methods || []).includes(anchor.method));
  return (
    declarationNode &&
    node.repo === anchor.repo &&
    node.class === anchor.class &&
    (node.method === anchor.method || (node.kind === 'db' && (node.methods || []).includes(anchor.method))) &&
    normalizeFile(node.file) === normalizeFile(anchor.file)
  );
}

function parentIndex(walked) {
  const parents = new Map();
  for (const edge of walked.edges || []) parents.set(edge.to, edge);
  return parents;
}

function pathTo(walked, targetId, tick) {
  if (tick) tick();
  const nodes = new Map((walked.nodes || []).map((node) => [node.id, node]));
  const parents = parentIndex(walked);
  const path = [];
  let current = nodes.get(targetId);
  while (current) {
    path.push(current);
    const edge = parents.get(current.id);
    current = edge ? nodes.get(edge.from) : null;
  }
  return path.reverse();
}

function hopOf(node) {
  const repo = node.repo === 'bus' ? node.homeRepo || node.repo : node.repo;
  if (!repo || !node.file || !Number.isInteger(node.line)) return null;
  return {
    repo,
    kind: node.kind,
    ref: node.ref,
    file: node.file,
    line: node.line,
    via: node.via,
  };
}

function nodeWitness(walked, node, candidate, tick) {
  const hops = pathTo(walked, node.id, tick).map(hopOf);
  if (!hops.every(Boolean)) return null;
  hops[hops.length - 1] = {
    repo: candidate.repo,
    kind: candidate.kind,
    ref: candidate.ref,
    file: candidate.file,
    line: candidate.line,
    via: node.via,
  };
  return hops;
}

function edgeWitness(walked, edge, candidate, tick) {
  const nodes = new Map((walked.nodes || []).map((node) => [node.id, node]));
  const target = nodes.get(edge.to);
  if (!target) return null;
  const hops = pathTo(walked, target.id, tick).map(hopOf);
  if (!hops.every(Boolean)) return null;
  hops[hops.length - 1] = {
    repo: candidate.repo,
    kind: candidate.kind,
    ref: candidate.ref,
    file: candidate.file,
    line: candidate.line,
    via: edge.via,
  };
  return hops;
}

function evidenceWitness(walked, candidate) {
  const root = hopOf(walked.root);
  if (!root) return null;
  return [
    root,
    {
      repo: candidate.repo,
      kind: candidate.kind,
      ref: candidate.ref,
      file: candidate.file,
      line: candidate.line,
      via: 'evidence',
    },
  ];
}

function witnessSignature(hops) {
  return hops
    .map((hop) => `${hop.repo}|${hop.file}|${hop.line}|${hop.kind}|${hop.ref}|${hop.via}`)
    .join('>');
}

function matchingWitnesses(walked, candidate, route, evidenceIndex, { useEvidence = true, tick = null } = {}) {
  const witnesses = [];
  let missingProvenance = false;
  const add = (witness) => {
    if (witness) witnesses.push(witness);
    else missingProvenance = true;
  };
  if (candidate.anchor.kind === 'node') {
    for (const node of walked.nodes || []) {
      if (!nodeMatches(node, candidate.anchor)) continue;
      add(nodeWitness(walked, node, candidate, tick));
    }
  } else if (candidate.anchor.kind === 'edge') {
    for (const edge of walked.edges || []) {
      if (!(edge.evidence || []).some((entry) => entry.key === candidate.anchor.key)) continue;
      add(edgeWitness(walked, edge, candidate, tick));
    }
  } else if (useEvidence && route.key) {
    const evidence = evidenceIndex.byRoute.get(route.key) || [];
    const matched = evidence.some(
      (entry) =>
        entry.repo === candidate.anchor.repo &&
        entry.spec === candidate.anchor.spec &&
        entry.test === candidate.anchor.test,
    );
    if (matched) add(evidenceWitness(walked, candidate));
  }

  const unique = new Map();
  for (const witness of witnesses.filter(Boolean)) unique.set(witnessSignature(witness), witness);
  return {
    missingProvenance,
    witnesses: [...unique.values()].sort(
      (left, right) =>
        left.length - right.length || compare(witnessSignature(left), witnessSignature(right)),
    ),
  };
}

function routeCoverage(factSets, route, walked, options) {
  const report = cover(factSets, {
    area: 'routes-of',
    keys: [route.key],
    aliases: options.aliases,
    traceOptions: {
      aliases: options.aliases,
      sinks: options.sinks,
      consumerEntryMethods: options.consumerEntryMethods,
      repos: options.repos,
    },
    trace: () => walked,
  });
  const record = report.routes[0];
  return {
    state: record.state,
    levels: record.levels,
    parity: record.parity,
    evidence: record.evidence,
    seeds: record.seeds,
    always: record.always,
    seedsTruncated: record.seedsTruncated,
  };
}

function resolutionForOutput(resolution) {
  const base = {
    status: resolution.status,
    mode: resolution.mode,
    tried: resolution.tried,
  };
  if (resolution.candidate) base.candidate = publicCandidate(resolution.candidate);
  if (resolution.candidates) base.candidates = resolution.candidates.map(publicCandidate);
  return base;
}

/**
 * A gate's own walk, its filter method the start, kept per routes-of run: one filter applies
 * to many routes and its walk is the same for each.
 */
function gateWalker(factSets, index, options) {
  const memo = new Map();
  return (repo, gate) => {
    const key = `${repo}|${gate.class}|${gate.method}|${gate.file}|${gate.line}`;
    if (!memo.has(key)) {
      memo.set(
        key,
        trace(factSets, null, {
          index,
          startNode: { repo, kind: 'method', ref: `${gate.class}.${gate.method}`, file: gate.file, line: gate.line, class: gate.class, method: gate.method },
          exhaustive: true,
          maxNodes: options.maxNodes,
          seeds: true,
          gateWalk: true,
          aliases: options.aliases,
          sinks: options.sinks,
          consumerEntryMethods: options.consumerEntryMethods,
          repos: options.repos,
          ...(options.timeBudget ? { timeBudget: options.timeBudget } : {}),
        }),
      );
    }
    return memo.get(key);
  };
}

function walkIsComplete(walked) {
  return !walked.error && !walked.candidates && walked.stats?.complete === true;
}

/**
 * The witnesses through the route's gates: the route, one `gate` hop to the filter method,
 * then the path inside the filter's own walk. A gate the route is exempt from is skipped, as
 * the route walk skips it. `incomplete` names the first gate whose walk stopped.
 */
function gateWitnesses(route, walked, candidate, evidenceIndex, walkGate, tick) {
  const routeHop = hopOf(walked.root);
  const witnesses = [];
  let missingProvenance = false;
  for (const gate of walked.stats?.gates || []) {
    if (gate.exempt) continue;
    const gateWalked = walkGate(route.repo, gate);
    if (!walkIsComplete(gateWalked)) return { incomplete: gate, witnesses: [], missingProvenance };
    const found = matchingWitnesses(gateWalked, candidate, route, evidenceIndex, { useEvidence: false, tick });
    if (found.missingProvenance || !routeHop) missingProvenance = true;
    for (const hops of found.witnesses) {
      const [first, ...rest] = hops;
      witnesses.push([routeHop, { ...first, via: 'gate' }, ...rest]);
    }
  }
  return { incomplete: null, witnesses, missingProvenance };
}

/** Every `entry` fact of the backend fact sets, in a stable order. */
function entryStarts(factSets) {
  const entries = [];
  for (const set of factSets) {
    if (set.kind !== 'backend') continue;
    const spans = new Map();
    for (const fact of set.facts || []) {
      if (fact.type === 'method_span' && !spans.has(`${fact.class}.${fact.method}`)) spans.set(`${fact.class}.${fact.method}`, fact);
    }
    for (const fact of set.facts || []) {
      if (fact.type !== 'entry') continue;
      const owner = fact.declaringClass || fact.class;
      const span = spans.get(`${owner}.${fact.method}`);
      entries.push({ repo: set.repo, fact, owner, span: span || fact });
    }
  }
  return entries.sort(
    (left, right) =>
      compare(left.repo, right.repo) ||
      compare(left.fact.file, right.fact.file) ||
      left.fact.line - right.fact.line ||
      compare(left.fact.kind, right.fact.kind) ||
      compare(left.fact.class, right.fact.class) ||
      compare(left.fact.method, right.fact.method),
  );
}

/**
 * The witnesses of one completely walked route: its own paths to the point, else the paths
 * through its gates. `gate` names the first gate whose walk stopped.
 */
function routeWitnesses(route, walked, candidate, evidenceIndex, walkGate, tick) {
  let { witnesses, missingProvenance } = matchingWitnesses(walked, candidate, route, evidenceIndex, { tick });
  if (!missingProvenance && witnesses.length === 0) {
    const gated = gateWitnesses(route, walked, candidate, evidenceIndex, walkGate, tick);
    if (gated.incomplete) return { gate: gated.incomplete, witnesses: [], missingProvenance: false };
    ({ witnesses, missingProvenance } = gated);
    witnesses = [...new Map(witnesses.map((hops) => [witnessSignature(hops), hops])).values()].sort(
      (left, right) => left.length - right.length || compare(witnessSignature(left), witnessSignature(right)),
    );
  }
  return { gate: null, witnesses, missingProvenance };
}

/**
 * Return every entry route whose complete fact-only walk contains the resolved point.
 *
 * A walk that reaches its node safety budget makes the result `incomplete`, and the result
 * still lists the routes that complete walks prove. A matching path without
 * repository-relative provenance gives the older answer, which lists no route: the stopped
 * walks when any walk stopped, else the stopped gate walks, else the provenance gaps. With
 * `timeBudget`, a deadline stops the query, and the result lists the routes proven before it.
 */
export function routesOf(factSets, input, options = {}) {
  const resolution = resolvePoint(factSets, input, { mode: options.mode, repo: options.repo });
  const base = {
    schemaVersion: ROUTES_OF_SCHEMA_VERSION,
    query: {
      input,
      requestedMode: options.mode || 'auto',
      ...(options.repo ? { repo: options.repo } : {}),
    },
    resolution: resolutionForOutput(resolution),
  };
  if (resolution.status !== 'resolved') {
    return { ...base, verdict: resolution.status };
  }

  const budget = options.timeBudget || null;
  const tick = budget ? () => budget.tick('witness') : null;
  const walkOptions = {
    exhaustive: true,
    maxNodes: options.maxNodes,
    seeds: true,
    aliases: options.aliases,
    sinks: options.sinks,
    consumerEntryMethods: options.consumerEntryMethods,
    repos: options.repos,
    ...(budget ? { timeBudget: budget } : {}),
  };
  const index = buildTraceIndex(factSets);
  const evidenceIndex = buildEvidenceIndex(factSets, { aliases: options.aliases });
  const walkGate = gateWalker(factSets, index, options);
  const routes = routeEntries(factSets);
  const candidate = resolution.candidate;
  const provenanceGap = (item) => ({ ...item, reason: 'a matching path lacks repository-relative provenance' });

  // Kept apart so the older answer of a provenance gap can be rebuilt from them.
  const walkStops = [];
  const gateStops = [];
  const gaps = [];
  const proven = [];
  const entryMatches = [];
  let routesWalked = 0;
  let entriesWalked = 0;
  let settled = 0;
  let stop = null;
  try {
    for (const route of routes) {
      const where = { key: route.key, repo: route.repo, file: route.fact.file, line: route.fact.line };
      const walked = trace(factSets, null, {
        index,
        startNode: { repo: route.repo, kind: 'route', ref: route.key, file: route.fact.file, line: route.fact.line, route: route.fact },
        ...walkOptions,
      });
      if (!walkIsComplete(walked)) {
        walkStops.push({
          ...where,
          reason: walked.error || (walked.candidates ? 'ambiguous forward start' : 'forward walk reached its node safety budget'),
        });
        settled += 1;
        continue;
      }
      routesWalked += 1;
      const found = routeWitnesses(route, walked, candidate, evidenceIndex, walkGate, tick);
      settled += 1;
      if (found.gate) {
        gateStops.push({ ...where, reason: `gate walk of filter ${found.gate.filter} reached its node safety budget` });
      } else if (found.missingProvenance) {
        gaps.push(provenanceGap(where));
      } else if (found.witnesses.length > 0) {
        proven.push({
          route,
          walked,
          item: { ...where, witness: { hops: found.witnesses[0], additionalPaths: found.witnesses.length - 1 } },
        });
      }
    }

    for (const entry of entryStarts(factSets)) {
      const item = {
        kind: entry.fact.kind,
        class: entry.fact.class,
        method: entry.fact.method,
        repo: entry.repo,
        file: entry.fact.file,
        line: entry.fact.line,
      };
      const where = { key: `${item.kind} ${item.class}.${item.method}`, repo: item.repo, file: item.file, line: item.line };
      const walked = trace(factSets, null, {
        index,
        startNode: {
          repo: entry.repo,
          kind: 'method',
          ref: `${entry.owner}.${entry.fact.method}`,
          file: entry.span.file,
          line: entry.span.line,
          class: entry.owner,
          method: entry.fact.method,
        },
        ...walkOptions,
      });
      if (!walkIsComplete(walked)) {
        walkStops.push({
          ...where,
          reason: walked.error || (walked.candidates ? 'ambiguous forward start' : 'entry walk reached its node safety budget'),
        });
        continue;
      }
      entriesWalked += 1;
      const { witnesses, missingProvenance } = matchingWitnesses(walked, candidate, { key: null }, evidenceIndex, { useEvidence: false, tick });
      if (missingProvenance) gaps.push(provenanceGap(where));
      else if (witnesses.length > 0) entryMatches.push({ ...item, witness: { hops: witnesses[0], additionalPaths: witnesses.length - 1 } });
    }

    // A provenance gap gives the older answer, which lists no route, so its coverage is not needed.
    if (gaps.length === 0) {
      for (const { route, walked, item } of proven) {
        item.coverage = routeCoverage(factSets, route, walked, options);
        if (budget) budget.tick('coverage');
      }
    }
  } catch (error) {
    if (!(error instanceof TimeBudgetStop)) throw error;
    stop = error;
  }

  const routeItems = proven.map(({ item }) => item);
  if (stop) {
    const reasons = [...walkStops, ...gateStops, ...gaps];
    return {
      ...base,
      verdict: 'incomplete',
      completeness: {
        complete: false,
        routesWalked,
        routesIncomplete: reasons.length,
        entriesWalked,
        reasons,
        limit: { kind: 'time-budget', seconds: stop.seconds },
        routesUnexamined: routes.length - settled,
      },
      routes: routeItems,
      routeCount: routeItems.length,
    };
  }
  if (gaps.length > 0) {
    const reasons = walkStops.length > 0 ? walkStops : gateStops.length > 0 ? gateStops : gaps;
    return {
      ...base,
      verdict: 'incomplete',
      completeness: { complete: false, routesWalked, routesIncomplete: reasons.length, entriesWalked, reasons },
    };
  }
  const stopped = [...walkStops, ...gateStops];
  if (stopped.length > 0) {
    return {
      ...base,
      verdict: 'incomplete',
      completeness: {
        complete: false,
        routesWalked,
        routesIncomplete: stopped.length,
        entriesWalked,
        reasons: stopped,
        routesUnexamined: 0,
      },
      routes: routeItems,
      routeCount: routeItems.length,
    };
  }

  return {
    ...base,
    verdict: routeItems.length > 0 ? 'routes' : entryMatches.length > 0 ? 'entries' : 'empty',
    completeness: {
      complete: true,
      routesWalked,
      routesIncomplete: 0,
      entriesWalked,
    },
    routes: routeItems,
    routeCount: routeItems.length,
    entries: entryMatches,
    entryCount: entryMatches.length,
    note: ROUTE_EVIDENCE_NOTE,
  };
}

function location(item) {
  return `${item.repo}:${item.file}:${item.line}`;
}

function renderRoute(lines, route) {
  lines.push('', `${route.key} — ${location(route)}`);
  const extra = route.witness.additionalPaths;
  lines.push(`  witness: shortest of ${extra + 1} path${extra === 0 ? '' : 's'}`);
  for (const hop of route.witness.hops) {
    lines.push(`    ${hop.via} ${hop.kind} ${hop.ref} — ${location(hop)}`);
  }
  if (!route.coverage) {
    lines.push('  coverage: not finished before the stop');
    return;
  }
  lines.push(
    `  route evidence: ${route.coverage.state}; ${route.coverage.evidence.executing} executing, ${route.coverage.evidence.skipped} skipped`,
    `  evidence levels: route=${route.coverage.levels.route.state} · path=${route.coverage.levels.path.state} · disposition=${route.coverage.levels.disposition.state}`,
    `  parity: cypress=${route.coverage.parity.cypress} · playwright=${route.coverage.parity.playwright}`,
    `  seeds: ${route.coverage.seeds.length}${route.coverage.seedsTruncated ? ` (+${route.coverage.seedsTruncated} truncated)` : ''}`,
  );
  for (const entry of route.coverage.evidence.tests) {
    lines.push(`    evidence ${entry.label}${entry.skipped ? ' [skipped]' : ''} [${entry.match}]`);
  }
  for (const seed of route.coverage.seeds) {
    // The cover model spells a status outcome with its own arrow (`→ 400 BadRequest`);
    // sinks and reads do not, so the arrow is added only where none is present.
    const outcomes = [
      ...seed.sinks,
      ...(seed.reads > 0 ? [`reads ${seed.reads}`] : []),
      ...(seed.sinks.length === 0 && seed.response ? [seed.response] : []),
    ];
    const joined = outcomes.join(', ');
    const outcome = joined === '' ? '' : joined.startsWith('→') ? ` ${joined}` : ` → ${joined}`;
    lines.push(`    ${seed.id}${seed.key ? ` #${seed.key}` : ''} [${seed.state}/${seed.level}] ${seed.dispositions}${outcome}`);
    for (const evidence of seed.evidence) lines.push(`      evidence ${evidence}`);
    if (seed.evidenceMore > 0) lines.push(`      evidence +${seed.evidenceMore} more`);
  }
  for (const outcome of route.coverage.always) lines.push(`    always ${outcome}`);
}

/** Human rendering of the same model emitted by `--json`. */
export function renderRoutesOf(report) {
  if (report.verdict === 'unresolved') {
    return `unresolved point ${JSON.stringify(report.query.input)} (tried ${report.resolution.tried.join(' -> ')})`;
  }
  if (report.verdict === 'ambiguous') {
    const lines = [
      `ambiguous point ${JSON.stringify(report.query.input)} (${report.resolution.candidates.length} candidates):`,
    ];
    for (const candidate of report.resolution.candidates) {
      lines.push(`  ${candidate.ref} — ${location(candidate)}`);
    }
    return lines.join('\n');
  }
  const candidate = report.resolution.candidate;
  const resolved = `resolved ${report.resolution.mode} ${candidate.ref} — ${location(candidate)}`;
  if (report.verdict === 'incomplete') {
    const completeness = report.completeness;
    if (!report.routes) {
      const lines = [resolved, 'incomplete: no route set returned'];
      for (const reason of completeness.reasons) lines.push(`  ${reason.key} — ${location(reason)} — ${reason.reason}`);
      return lines.join('\n');
    }
    const lines = [
      resolved,
      completeness.limit
        ? `incomplete: stopped at the time budget of ${completeness.limit.seconds} s`
        : 'incomplete: a walk reached its node safety budget',
      `routes: ${report.routeCount} proven (${completeness.routesWalked} entry routes walked, ${completeness.routesIncomplete} incomplete, ${completeness.routesUnexamined} not examined)`,
    ];
    for (const reason of completeness.reasons) lines.push(`  ${reason.key} — ${location(reason)} — ${reason.reason}`);
    for (const route of report.routes) renderRoute(lines, route);
    return lines.join('\n');
  }

  const lines = [
    resolved,
    report.routeCount === 0
      ? `routes: 0 (resolved but unreachable from ${report.completeness.routesWalked} entry routes)`
      : `routes: ${report.routeCount} (complete across ${report.completeness.routesWalked} entry routes)`,
  ];
  if (report.completeness.entriesWalked > 0) {
    lines.push(`entries: ${report.entryCount} (complete across ${report.completeness.entriesWalked} entries)`);
  }
  for (const route of report.routes) renderRoute(lines, route);
  for (const entry of report.entries) {
    lines.push('', `${entry.kind} entry ${entry.class}.${entry.method} — ${location(entry)}`);
    const extra = entry.witness.additionalPaths;
    lines.push(`  witness: shortest of ${extra + 1} path${extra === 0 ? '' : 's'}`);
    for (const hop of entry.witness.hops) {
      lines.push(`    ${hop.via} ${hop.kind} ${hop.ref} — ${location(hop)}`);
    }
  }
  lines.push('', `note: ${report.note}`);
  return lines.join('\n');
}
