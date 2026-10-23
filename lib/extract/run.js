/**
 * The repository loop of `extract`: each configured repository is parsed by its extractor,
 * joined with its Playwright titles and its external provider, stamped and written, in
 * configuration order. The log and warning lines keep that order.
 */
import { join as joinPath } from 'node:path';
import { mkdirSync } from 'node:fs';

import { factsDigest, factsHeader, loadFactsProvider, mergeFacts, validateFacts } from '../facts.js';
import { createObservation, planScopes } from '../git-state.js';
import * as pwTitles from './pw-titles.js';

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * Extracts `repos` into `<config.out>/facts`. `loadExtractor(repo)` gives the extractor of a
 * repository; `log`, `warn`, `display` and `writeJson` are the CLI's own output helpers.
 * `listing` holds options for the title listing of each repository configured with titles.
 */
export async function runExtraction(config, repos, {
  loadExtractor, log, warn, display, writeJson, generatedFrom, controlEvidence, listing = {},
}) {
  const factsDir = joinPath(config.out, 'facts');
  mkdirSync(factsDir, { recursive: true });
  const observation = createObservation();
  planScopes(observation, repos);
  // Each listing runs while the repositories before its own parse; its result is read at the
  // title join of its repository, so the output order stays the order of the configuration.
  const listings = new Map();
  for (const repo of repos) {
    if (repo.titles) listings.set(repo, pwTitles.startTitleListing(repo.root, { preloadDir: config.out, ...listing }));
  }
  try {
    await extractEach(config, repos, listings, factsDir, observation, { loadExtractor, log, warn, display, writeJson, generatedFrom, controlEvidence });
  } finally {
    for (const handle of listings.values()) handle.cancel();
  }
}

async function extractEach(config, repos, listings, factsDir, observation, {
  loadExtractor, log, warn, display, writeJson, generatedFrom, controlEvidence,
}) {
  for (const repo of repos) {
    const extract = await loadExtractor(repo);
    let facts = await extract(repo.root, {
      exclude: repo.exclude,
      featureRoots: repo.featureRoots,
      cypress: repo.cypress,
      srcSubpath: repo.srcSubpath,
      cypressSubpath: repo.cypressSubpath,
      httpClients: repo.httpClients,
      caseIdCalls: config.caseId ? config.caseId.calls : [],
      testEnvironment: config.testEnvironment || null,
      backendCalls: config.backend,
      email: config.email,
      templates: repo.templates,
      workerPatterns: config.workerPatterns,
      entryPoints: config.entryPoints,
    });
    let count;
    try {
      count = validateFacts(facts);
    } catch (error) {
      throw new Error(`repo "${repo.id}": ${error.message}`);
    }
    // A route kept with an argument the extractor could not read matches no request, so its
    // site is said once here rather than discovered later as a route nothing reaches.
    const unresolved = new Set();
    for (const item of facts) {
      if (item.type !== 'route' || !item.unresolvedArgument) continue;
      const site = `${item.file}:${item.unresolvedArgument.line}: unresolved route argument ${item.unresolvedArgument.text}`;
      if (unresolved.has(site)) continue;
      unresolved.add(site);
      warn(`flowtrace: extract ${repo.id}: ${site}`);
    }
    // Title enrichment is opt-in per playwright repository and never fatal: a collector
    // that cannot run leaves the facts as they are, says why on stderr, and records the
    // reason in the header so a `raw` title can be explained later.
    let titles = null;
    let titleNote = '';
    if (repo.titles) {
      const collected = await listings.get(repo).result();
      if (collected.status === 'ok') {
        // A spec file the join cannot prove resolves nothing rather than a shifted set, so
        // the count of refused files is carried too: without it a suite whose listing no
        // longer lines up with its source reads exactly like a suite with no titles.
        const refusals = [];
        const extra = pwTitles.titleFacts(facts, collected.titlesByLine, refusals, config.caseId ? config.caseId.calls : [], { root: repo.root });
        facts.push(...extra);
        titles = { status: 'ok', facts: extra.length, refused: refusals.length };
        titleNote = `, ${plural(extra.length, 'title')}`;
        if (refusals.length > 0) {
          warn(`flowtrace: titles ${repo.id}: ${plural(refusals.length, 'spec file')} resolved no title, first ${refusals[0].spec}: ${refusals[0].reason}`);
          titleNote += `, ${plural(refusals.length, 'spec file')} unresolved`;
        }
      } else {
        warn(`flowtrace: titles ${repo.id}: ${collected.reason}`);
        titles = { status: 'failed', reason: collected.reason };
        titleNote = ', titles unavailable';
      }
    }
    // An external provider is opt-in per repository and, unlike the title collector,
    // fatal when it fails: a fact set silently missing what was configured would be a
    // number nobody could point at a fact for. Every fact it supplies is stamped with its
    // provenance; the extractor's own carry none, which is how a reader tells them apart.
    let provider = null;
    let countNote = plural(count, 'fact');
    if (repo.factsProvider) {
      let loaded;
      try {
        loaded = loadFactsProvider(repo, repo.factsProvider);
      } catch (error) {
        throw new Error(`repo "${repo.id}": ${error.message}`);
      }
      const { merge } = repo.factsProvider;
      const providerDigest = factsDigest(loaded.facts);
      const merged = mergeFacts(facts, loaded.facts, { mode: merge, producer: loaded.producer, version: loaded.version });
      facts = merged.facts;
      provider = {
        producer: loaded.producer,
        version: loaded.version,
        source: loaded.source,
        merge,
        supplied: merged.supplied,
        kept: merged.kept,
        replaced: merged.replaced,
        comparison: merged.comparison,
        digest: providerDigest,
      };
      countNote =
        merge === 'regex-only-with-diff'
          ? `${plural(facts.length, 'fact')} (${loaded.producer} compared, ${merge})`
          : `${plural(facts.length, 'fact')} (${count - merged.replaced} extracted, ${merged.kept} from ${loaded.producer}, ${merge})`;
    }
    const target = joinPath(factsDir, `${repo.id}.json`);
    writeJson(
      target,
      factsHeader({
        repo: repo.id, kind: repo.kind, root: repo.root, generatedFrom, facts, titles, provider,
        controlEvidence: controlEvidence(repo), entry: repo, observation,
      }),
    );
    log(`extract ${repo.id} (${repo.kind}): ${countNote}${titleNote} -> ${display(target)}`);
  }
}
