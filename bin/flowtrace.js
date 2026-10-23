#!/usr/bin/env node
/**
 * flowtrace command line: extract | join | render | trace | routes-of | span | chains | surface |
 * skeleton | cover | scope | affected | scaffold | cases | readiness | split | check | calibrate | all.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join as joinPath, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import nodeModule from 'node:module';

import { loadConfig } from '../lib/config.js';
import {
  externalLocations, fact, factState, factsHeader, producerSummary, staleFactsWarnings, validateFacts,
} from '../lib/facts.js';

// Only the argument scan, the configuration load and the dispatch load at start. Each verb
// loads its own modules in its dispatch branch, so a command reads and compiles only what it
// runs. The compile cache turns on after the start set, so it holds only the verb modules.
if (typeof nodeModule.enableCompileCache === 'function' && !process.env.NODE_DISABLE_COMPILE_CACHE) {
  nodeModule.enableCompileCache();
}

// Set by the dispatch branch of the verb that runs.
let affectedModule, assertionSurfaceModule, calibrateModule, casesModule, chainsModule, checkModule,
    componentPagesModule, componentSpanModule, coverModule, decisionsModule, extractRunModule,
    joinDriftModule, joinExportModule, joinModule, nextVerbsModule, packetsModule, readinessModule,
    renderComponentSpanHtmlModule, renderCoverModule, renderGraphModule, renderModule,
    renderSpanHtmlModule, renderTreeHtmlModule, renderTreeModule, routesOfModule,
    runtimeCoverModule, scaffoldModule, scopeModule, scoutCacheModule, scoutModule, skeletonModule,
    spanModule, splitModule, traceModule, traceStartsModule, routeSlugFor, writeKeyedPage, countWalks, noticeLine,
    requireCompleteFailures, requireCompleteLines, walkFails, walkMark, walkMarkText,
    DEFAULT_TIME_BUDGET_SECONDS, createTimeBudget, sourceFlowOf, renderSourceFlowTrailer,
    sourceFlowLines, SOURCE_FLOW_LABEL, CONTROL_EVIDENCE_VERSION, packageVersion;

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const COMMANDS = new Set([
  'extract', 'join', 'render', 'trace', 'routes-of', 'span', 'chains', 'surface', 'skeleton', 'cover',
  'scope', 'affected', 'decisions', 'scaffold', 'cases', 'readiness', 'split', 'check', 'calibrate', 'all',
]);
const AREAS_DIR = joinPath(PACKAGE_ROOT, 'areas');
/** The repository kinds whose extractor writes control evidence on their call facts. */
const CONTROL_EVIDENCE_KINDS = new Set(['backend', 'web']);
const REVS_USAGE = 'decisions requires --revs <sha>[,<sha>...]: 7 to 40 hex characters each';
const USAGE = [
  'usage: flowtrace <command> [options]',
  '',
  'commands:',
  '  extract   read every configured repository and write out/facts/<repo>.json',
  '  join      join the fact sets into out/flow.json',
  '  render    write out/report.md and one out/flows/<route>.md per called route',
  '  trace     walk one start to its sinks and print the tree',
  '  routes-of list every entry route whose complete walk passes through one point',
  '  span      write one outcome-first HTML page for one entry route, for a QA reader',
  '  chains    list every fact-backed path from a web or mobile screen to one route',
  '  surface   derive where the state one entry route changes can be read back',
  '  skeleton  emit one spec skeleton from a derived assertion surface',
  '  cover     seed-level coverage of one area, from the existing test evidence',
  '  scope     list an area\'s whole route universe, before any edit',
  '  affected  turn a diff into the specs that must run',
  '  decisions list the units and decisions a set of revisions changed',
  '  scaffold  write a starting spec per route for the seeds no test reaches',
  '  cases     write a human-readable case sheet per route for the seeds no test reaches',
  '  readiness render an area inventory\'s readiness sheet from the existing facts',
  '  split     turn a branch diff into ordered, checked commit slices',
  '  check     fail the build on seed-coverage regression against a committed baseline',
  '  calibrate check a reader\'s verdicts against a golden set before trusting them',
  '  all       extract, then join, then render',
  '',
  'options:',
  '  --repo <id>      scope extraction or point/start resolution to one repository',
  '  --config <path>  use this configuration file instead of ./flowtrace.config.json',
  '  -h, --help       show this message',
  '  --version        print the package version and exit 0; it needs no configuration file',
  '                   and wins over a command and over --help',
  '',
  'extract [--repo <id>]',
  '  Reads every configured repository, or the one named, and writes out/facts/<repo>.json.',
  '  A playwright repository configured "titles": true also runs its own installed',
  '  Playwright in list mode and appends one pw_title fact per test declaration the',
  '  listing resolved, so a parameterised title renders as the titles it produces rather',
  '  than as its expression. The listing is joined to the source on (spec file,',
  '  declaration ordinal), never on a reported line, and a spec file whose two sides do',
  '  not line up resolves no title at all rather than a shifted one; the header counts',
  '  those files under "refused". When that collector cannot run, extraction still',
  '  succeeds: the reason goes to stderr and into the fact set\'s header, and no pw_title',
  '  fact is written.',
  '  A repository configured with a factsProvider also reads that provider\'s fact',
  '  document — a file, or the stdout of a command — validates every fact against the',
  '  schema, stamps each one provenance: { producer, version }, and merges it with the',
  '  extraction under the configured merge mode; the header records both producers and',
  '  how they compared. An invalid record refuses the whole run and names the record.',
  '  A C# route attribute whose argument has no single constant value keeps its route',
  '  fact with unresolvedArgument, and extract prints one stderr warning per route with',
  '  its file, line and argument text. Such a route never matches or joins a request.',
  '',
  'join [--snapshot <file>] [--export-edges <file>] | join --against <file> [--json]',
  '            [--fail-on <kinds>] [--allow-skipped] [--depth N] [--max-nodes N]',
  '            [--require-complete]',
  '  Joins the fact sets in out/facts into out/flow.json. --snapshot <file> additionally',
  '  writes one portable, versioned bundle of the current fact sets, the aliases and sink',
  '  patterns the join and the walk read, and every repository identity the facts carry',
  '  (schemaVersion 2, no timestamp: two runs over unchanged facts write the same bytes).',
  '  A fact set\x27s identity names its facts provider by producer, version, merge mode,',
  '  counts and a digest of the provider\x27s facts, never by the file or command it was read',
  '  from, and states headSha null when the facts carry no revision witness.',
  '  --against <file> compares that bundle with the current facts instead of writing',
  '  anything: both sides are derived with the same implementation and the current',
  '  configuration, and the report names what changed on the joined boundary — a joined',
  '  path added, removed or reshaped, a call newly without a route; a seed added, removed',
  '  or changed; an effect added or removed; an evidence level gained or lost. Identities',
  '  are semantic: a moved line, a renamed spec or a reordered declaration is not drift,',
  '  and identical states print an explicit no-drift line. --json emits the same findings',
  '  in a versioned, deterministically ordered shape (schemaVersion 1). Exit 0 whether or',
  '  not drift is found; --fail-on <kinds> (any, a family — path, seed, effect,',
  '  evidence — or a kind, comma-separated) exits 1 when a selected finding is present;',
  '  usage errors exit 2; a snapshot that cannot be read, is of another version or fails',
  '  its own digest exits 4 with no partial comparison. A route whose seed walk was',
  '  truncated at the 64-seed cap is listed under "skipped", its seed, effect and evidence',
  '  comparison never run; under --fail-on a non-empty "skipped" fails the gate on exit 5,',
  '  naming every such route and the cap that truncated it, since a clean report about a',
  '  boundary never compared is not honest. --allow-skipped restores the plain',
  '  exit-by-finding behaviour and is a usage error (exit 2) without --against. Without',
  '  --fail-on, "skipped" stays informational and never changes the exit code.',
  '  A route whose walk boundary (see check) on the snapshot side differs from the one on',
  '  the current side is skipped too. Its reason names the boundary records added and',
  '  removed, and its seeds, effects and evidence are not compared. A route with the same',
  '  boundary on both sides is compared and carries the walk mark. A skipped route whose',
  '  walk stopped carries the walk mark too, and if no finding is left, the last line names',
  '  the skipped routes that were not compared in place of "no drift". --depth N and',
  '  --max-nodes N bound the walks of both sides. The current side reads its freshness',
  '  against the configured repositories, as trace does. A --fail-on value with an item',
  '  that is empty after trimming (--fail-on "", --fail-on ",", --fail-on "path,") is a',
  '  usage error with exit 2. The message names the accepted families and kinds, and no',
  '  snapshot is read.',
  '',
  '  --export-edges <file> additionally writes the joined cross-repo edges for a code index',
  '  to import: one record per joined edge, exactly { kind, from, to, key } with both ends',
  '  as { repo, ref, file, line }, plus a provenance field naming the export it came from.',
  '  The envelope carries the producer, the format version, the configuration the join',
  '  read and every fact set\x27s identity once, under an id a facts change flips, so an',
  '  importer can drop or replace imported rows wholesale; factSetsWithoutEdges lists',
  '  every fact set no record names. Only joined edges export:',
  '  calls and tests matched to a route action, and the publishes, consumes and enqueues',
  '  edges of a message that has both a publisher and a matched consumer (the message end',
  '  carries repo "message" and no file or line, as the join states it, and is the only',
  '  code end exempt from the rule below). Records are sorted and deduplicated and no',
  '  timestamp is written, so two exports over unchanged facts are the same bytes. A joined',
  '  edge whose code end is missing repo, file or line refuses the whole export, naming the',
  '  edge\x27s kind and key: nothing is written, and a file already at the target path is left',
  '  untouched. Combines with --snapshot; refused with --against. All three formats are new',
  '  (the snapshot at schemaVersion 2, the drift report and the export at schemaVersion 1)',
  '  and may change between minor versions.',
  '',
  '  Test evidence joins as tests edges: a Cypress intercept, a Playwright API request and',
  '  a Playwright route stub each give one edge to the route they name, and each internal',
  '  edge carries its source. An entry that names no route goes to intercepts_without_route',
  '  with its source, and with reason "opaque" for an opaque stub, "no-path" for a',
  '  pattern with no path, "unresolved-base" for a request whose first segment is a value',
  '  the reader cannot read, or "ambiguous" with its candidates when two routes fit with',
  '  equal rank. An intercept or stub pattern reads as a glob, segment by segment: a',
  '  trailing * stays inside its segment and a ** takes one or more segments. A ${...} span',
  '  is a value, not a glob: alone in its segment it meets only a route parameter, and at',
  '  the end of literal text it stands for that route and a longer one. A Playwright',
  '  request template is read as before.',
  '',
  'routes-of <point> [--symbol | --literal] [--repo <id>] [--max-nodes N]',
  '          [--time-budget <seconds>] [--json]',
  '  Resolves <point> as repository-relative file:line, then exact method symbol, then',
  '  an exact allowlisted literal. --symbol and --literal force one mode and never fall',
  '  back. --repo scopes point resolution only; originating routes remain cross-repository.',
  '  A route that reaches the point only through a global filter has a witness whose',
  '  second hop is that filter, with via "gate". The walk also starts at each backend',
  '  entry with no route in front of it: a SignalR hub method, an actor message handler and',
  '  each entryPoints kind of the configuration. Entries that reach the point are listed',
  '  beside the routes, each with its kind, class, method, site and witness. The verdict',
  '  is routes when a route reaches the point, entries when only entries do, else empty.',
  '  A resolved point with no routes exits 0. Unresolved or ambiguous input exits 2 and',
  '  returns no route set. A forward walk, of a route, a gate or an entry, that reaches',
  '  its node safety budget makes the result incomplete, with exit 4: the result names',
  '  each stopped walk and lists the routes that complete walks reach, with no entries.',
  '  A matching path that lacks repository-relative provenance exits 4 and returns no',
  '  route set. --time-budget <seconds> limits the query to that many seconds from the',
  '  start of the process, default 60, and takes a whole number of at least 1. The query',
  '  counts its work: the nodes that its walks make, the witness paths that it builds',
  '  and the routes whose coverage it computes. It reads the clock once each 64 nodes',
  '  that a walk makes, once each 64 witness paths that it builds, and after the',
  '  coverage of each route. After the deadline, flowtrace does at most one check',
  '  interval of work in the current stage, then it writes the partial result. That',
  '  result is incomplete, exits 4, names the limit in completeness.limit, counts the',
  '  routes not examined in completeness.routesUnexamined and lists the routes proven',
  '  before the stop. A listed route whose coverage did not finish has no coverage.',
  '  JSON output is deterministic and carries schemaVersion 2, with entries, entryCount',
  '  and completeness.entriesWalked; neither renderer claims that route-level test',
  '  evidence proves execution of the resolved point.',
  '',
  'trace <start> [--depth N] [--max-nodes N] [--seeds] [--graph] [--json] [--expand]',
  '            [--expand-infra] [--no-fold] [--mermaid] [--html <file>] [--unscoped]',
  '            [--from-handler <selector>] [--cover-overlay] [--specs <list|file>]',
  '            [--view dependency|source-flow] [--require-complete]',
  'trace --area <file> [--require-complete]',
  'trace --starts <file> [--start-match first|all] [--seeds] [--graph] [--json] [--expand]',
  '            [--depth N] [--max-nodes N] [--repo <id>] [--unscoped] [--require-complete]',
  '  --view picks the projection. The default, dependency, groups the calls of each body by',
  '  callee and is not in call order; the line that opens its tree says so. source-flow prints',
  '  each call at its own call site, in the order the source supports, marks guards, loops,',
  '  awaits, launches and joins, and puts a call the facts cannot place in an unknown-order',
  '  group that names the reason. A shared call collapses to its own line; --expand-infra',
  '  prints its calls under it. It reads the call-site fields a backend or web extraction writes;',
  '  facts from an older extraction read as unknown order until the next extract. --json adds',
  '  the view and, under source-flow, a sourceFlow member carrying the same invocations.',
  '  --graph and --mermaid have no source-flow view and exit 2 with it.',
  '  <start> is a mobile class or selector, a route key ("POST orders/v1/checkout"),',
  '  a backend Class.Method, a backend class, a web component name, a web module-level',
  '  function (name or Owner.name, when nothing else matches), or a web page path',
  '  ("/catalog/collections/:collectionId", or a concrete "/catalog/collections/42"). A page',
  '  path is composed from the <Route> declarations the facts record: JSX-nested routes, a',
  '  component\'s own <Routes> under the route that renders it, a route array that component',
  '  or one it renders maps into <Route> elements, index routes, parameters, wildcards, lazy',
  '  imports and <Navigate> redirects, each segment a [mount] hop with its file:line. A route',
  '  array\'s entries carry the site each came from as well, in the mount chain\'s',
  '  entryFile/entryLine and on that hop, so the rendering .map and the entry it read are',
  '  both openable. A routed tree is mounted by source (a root render, a router basename), by',
  '  repos[].mounts, or else read from "/" and behind the prefix the library\'s own',
  '  navigate() literals agree on — both tagged "inferred mount". A route under a condition',
  '  carries it as a guard; routes in the two arms of one condition stay candidates unless',
  '  repos[].routeAssumptions supplies its value. A start that does not resolve exits 2 with',
  '  one reason — no-declaration, missing-mount, unsupported-expression or ambiguous — as a',
  '  "reason:" line on stderr, in a JSON envelope under --json and on the --html page; no',
  '  tree is drawn for it. Facts are read',
  '  from out/facts, never re-extracted. A page, component or service start prints a route',
  '  inventory; --expand walks every route in full. --expand-infra prints the shared-dependency and',
  '  code-index hops the tree collapses to one line; folding (below) still applies on top',
  '  of whatever --expand-infra leaves shown. --area reads a newline list of route keys',
  '  and emits one JSON array, one entry per key. A hop located at a line where an',
  '  externally supplied fact is stated prints [provider]; --json and --graph nodes carry',
  '  provider: true for the same hops.',
  '',
  '  --starts walks many starts in one process: it loads the facts and builds the trace index',
  '  once, then writes one JSON array with one record for each start, in file order. The file',
  '  holds one start per line, LF or CRLF; blank lines and # comments are skipped. A line',
  '  <start><TAB><file> walks the candidate that the repository-relative <file> declares. A',
  '  resolved record is the `trace "<start>" --json` record plus a start field, and with',
  '  --graph it is the `trace "<start>" --graph --json` record; --json changes nothing. A start',
  '  that names more than one declaration gives { start, status: "ambiguous", ambiguous:',
  '  [...] } with the sorted candidate list. --start-match first walks the first candidate of',
  '  that list, and --start-match all gives one record for each candidate, in that order. A',
  '  start that does not resolve, or a file that no candidate declares, gives { start, status:',
  '  "unresolved", reason, message }. The exit is 0. With --require-complete, an unresolved',
  '  start gives exit 2 and a failed walk gives exit 4, as --area does; an ambiguous start',
  '  never changes the exit. --starts with a start, --area, --from-handler, --cover-overlay,',
  '  --mermaid or --html is a usage error (exit 2), and so is --start-match without --starts.',
  '',
  '  Pages of a component: a web component start also prints one [mount] hop for each page',
  '  that shows it, as "page <browser path>" at the file:line of its route, with the source',
  '  of the mount. The page is the route whose element is the component, a route whose',
  '  element holds a render of it, or a page of a component that renders it. A component',
  '  that no route reaches prints a "no-page" hop. A render that two innermost routes hold',
  '  prints a "page-ambiguous" hop with both route sites as candidates. --json gives the',
  '  same pages as root.pages. These hops add no route, and the status and the exit code',
  '  do not change.',
  '',
  '  Route trees: when two route trees declare the same page path, the start resolves in',
  '  the tree that a mount declares (a root render, a router basename or repos[].mounts).',
  '  If no tree or more than one declared tree matches, the start exits 2 with reason',
  '  ambiguous and lists each candidate with its composed path and file:line. A page path',
  '  start also walks each component that the element of its route holds as a child.',
  '',
  '  Web component walk: a request that no handler and no entry reaches is listed too. The',
  '  facts of the component body and of render are one "body" hop. An arrow bound to a',
  '  local name is one "arrow <name>" hop at its file:line:column. A member that nothing',
  '  enters is one hop. An inline handler arrow prints at its arrow site, file:line:column,',
  '  and walks only the dispatches and calls inside it. A "dispatch(c(x))" handler names',
  '  the creator c. A creator with no effect_handler walks its own dispatches, calls and',
  '  requests on its dispatch hop. Each nested dispatch spends one level of --depth.',
  '',
  '  Entries: an entry line starts with its kind word, mount, update, unmount, effect or',
  '  event, for example "mount RegattaHeader.componentDidMount@12:3". A mobile page or',
  '  component start lists each lifecycle hook that sends a request as a mount, update or',
  '  unmount entry, and each template handler walks in a scope of its own. --from-handler',
  '  lists no hook.',
  '',
  '  Pipelines and filters: a backend loop over a step collection whose steps a DI factory',
  '  registers, a literal typeof(...) list or an injected IEnumerable<T> names is walked in',
  '  that order with no fan-out cap. Each step that can refuse the request (a stop-flag',
  '  write, a false or null return, a throw or a status return) adds one reject decision',
  '  with its status and file:line. A sentinel takes the status that the action\'s',
  '  conditional on the returned value gives; a form the walk cannot read keeps the outcome',
  '  with statusReason "status-unmapped". An authorization or action filter that applies to',
  '  the route, registered globally or set as an attribute on the action, its controller or',
  '  a base controller, adds one outcome per context.Result it assigns, and a global',
  '  filter\'s seeds carry gate.shared: true. A loop whose step list, order, stop rule or',
  '  step overload the walk cannot read prints "pipeline unresolved: <reason>", adds no step',
  '  outcome and keeps the name-sorted fan-out; the trailer counts both kinds. When only the',
  '  stop rule is unreadable, the steps are still walked in registration order. A stop can',
  '  be a block that ends in its jump: the statements before the jump run under each step\'s',
  '  reject, and a reject seed prints them as "before the reject". Each step after the',
  '  first of a loop that can stop is marked conditional.',
  '',
  '  More hops: a Map call on an IMapper field reaches the converters, resolvers and actions',
  '  of the matching Profile maps (via mapper). Work handed to a background queue is one',
  '  queue node whose children are the delegate\'s calls (via queued); the queue is found',
  '  by its cancellation-token delegate parameter or by workerPatterns.backgroundCalls. A',
  '  call through a dictionary built from an injected IEnumerable<I> reaches the method of',
  '  each implementation (via keyed_dispatch, inferred, marked "keyed <key> (inferred)"); a',
  '  constant key keeps the implementations whose key property returns it. A route that a',
  '  gateway route table forwards has one gateway hop after its action: the middleware, the',
  '  global and the named delegating handlers, then the downstream call as an http_out sink.',
  '',
  '  --from-handler <selector> restricts a mobile walk to the subtree rooted at one',
  '  `template_handler` hop, matched by its display form ("(click) onLike()"), the',
  '  compact "click:onLike", or the bare method name "onLike". Each form takes an optional',
  '  "@<line>" or "@<line>:<column>" suffix ("onLike@14") that keeps only the binding written',
  '  at that template site; a mobile binding has no column. Any other suffix is a usage',
  '  error. Several handlers matching the selector, or none, is exit 2 — the first case',
  '  lists what matched, one line for each binding site, the second lists every handler the',
  '  walk found. One handler bound at two or more sites is one node for each site, and each',
  '  such node names its site. Seeds, folding, --graph, --mermaid and --html all',
  '  run on the narrowed walk unchanged; the default walk is untouched without the flag.',
  '',
  '  Folding: the first time a node (same repo, file, line, kind and ref) appears, it',
  '  prints in full; every later appearance is one line, "↑ <label> (see above, ×N)", with no',
  '  children of its own, preventing a shared dependency (a repository, a shared service)',
  '  from printing its whole subtree once per caller. On by default; --no-fold prints every',
  '  occurrence in full. The trailer names the reduction,',
  '  "folded 40 → 25 nodes", when folding actually removed something. Folding applies to',
  '  the terminal tree, --mermaid and --html only.',
  '',
  '  JSON output is never folded. The nodes and edges of --json, --graph and --area are',
  '  the whole bounded walk: nodes.length equals stats.nodes, edges.length equals',
  '  stats.edges, and no node is an `{ id, ref }` stub. --no-fold changes nothing there.',
  '',
  '  Caller gates: in the dependency view, a web or mobile call that a caller decision',
  '  guards prints one "◇ gate" line under its hop for each gate. The line holds the',
  '  condition text, the kind and arm, the outcome of each value (sends, skips or unknown,',
  '  with the reason), the decision\'s file:line and its id in the form the decisions verb',
  '  lists. A hop with more than one call site names the site of each gate and prints',
  '  "◇ no gate" for a site no decision guards. An arm of if, else or case, a ternary arm and',
  '  the right operand of &&, || or ?? gate a call. An if before the call whose then arm',
  '  always returns or throws gates it too. An exit in one arm only, a break or continue, an',
  '  exit in a try, a case an earlier clause falls into, an unparenthesized || before && and',
  '  a call inside a parenthesized chain of the same operator, as in (a && save()) || b,',
  '  read unknown. --json gives the node a callerGates list of { file, line, column, gates }.',
  '  With --seeds, a "caller cases" block follows the seeds, the --html page prints it after',
  '  the tree, and --json adds callerCases: one case per distinct gate, with the value that',
  '  skips the call, the gates each walk path to it passes first, the later gates of the',
  '  same site it leaves unevaluated, and the routes below each skipped call. The sites of',
  '  one hop with different gates are alternatives of one step: "one of (A | B)" in the',
  '  block, { anyOf: [[...], [...]] } in --json, and an ungated site is "no gate" or []. A',
  '  case lists at most 32 paths and counts the rest in "+N more paths" and pathsTruncated.',
  '  Gates change no seed, no stat and no other reader.',
  '  --view source-flow, --graph and --mermaid show no gates and no caller cases.',
  '',
  '  --graph forces the code-index hop everywhere the walk would otherwise leave a',
  '  reference unresolved. Used alone, it prints one JSON object `{ nodes, edges }`',
  '  instead of the tree — every node carries a stable `id` and its full record, and every',
  '  edge is `{ from, to, via }`. Pass --json together with --graph to keep the full',
  '  `flowtrace trace --json` shape with the code-index hop forced; --json wins when both',
  '  are given.',
  '',
  '  --mermaid prints a `flowchart LR` of the walk, folded as the tree is: one shaped node',
  '  per kind (route stadium, db sink cylinder, bus message hexagon, branch diamond,',
  '  component/handler rounded, everything else a rectangle), grouped into',
  '  one subgraph per repository the walk crosses, edges labelled by `via`. Capped at 120',
  '  nodes; past the cap a trailing `%%` comment names how many were cut and points at',
  '  --max-nodes, which bounds the walk itself rather than this render cap. --html <file>',
  '  writes a self-contained HTML page instead: the terminal tree, line for line, produced by',
  '  the same renderer the terminal uses, with a per-line evidence badge beside it — `direct`',
  '  where a verifying test asserts the status a branch answers, an inherited route tier',
  '  everywhere else, nothing where no test names the route. No mermaid, no SVG layout,',
  '  nothing fetched. Both may be combined with --seeds; neither may be combined with --json.',
  '',
  '  Result status: every walk states one status beside its own fields. It holds a',
  '  version (schemaVersion 1), traversal (complete, partial or unknown), freshness',
  '  (matching, mismatched or unknown), evidence strength as the number of',
  '  source-supported and inferred edges with runtime stated as not supplied, the scope it',
  '  was asked for, the limits it ran under, the schedule it ran, one entry per place it',
  '  stopped (reason, caller, call site, via and the remaining work the facts count, or',
  '  null when they do not) and an identity: one sha256 over the fact-set identities, the',
  '  start, the scope, the limits and the configuration the walk reads. The stop reasons',
  '  are depth, node-budget, seed-cap, fan-out-cap, unresolved-target,',
  '  unresolved-pipeline, provider-unavailable, unknown-edge-kind and external-boundary.',
  '  A limit reason makes the traversal partial; a discovery reason with no limit beside',
  '  it makes it unknown.',
  '  An external-boundary stop is a call into a class that the code index answers with no',
  '  match and that no fact of the configured repositories declares, such as a type from a',
  '  package. Its entry names the class as target with the detail not-declared. It is a',
  '  frontier entry with a stop count, but it does not change the traversal,',
  '  --require-complete, the affected rung, the check and join --against boundaries or the',
  '  notice count. A class is declared by its class site, by the derived side of a',
  '  class_base fact and by the class of an iface_impl fact. A zero-hit lookup for a',
  '  declared class is unresolved-target with the detail index-no-match, and a lookup the',
  '  index did not answer stays provider-unavailable. The identity also hashes each code',
  '  index answer that the walk and its gate walks read: the repository, the class and the',
  '  result (the edges, a zero-hit, or the reason the index did not answer, such as "no',
  '  scout binary configured"), in a fixed order. A walk with no code index lookup keeps',
  '  its identity. In a route inventory, a route summary whose own nested walk stopped',
  '  carries the walk mark in the tree, on the --html tree and as summaryWalk in --json.',
  '  The source-flow view prints no route summary.',
  '  The terminal output starts with the status lines before the tree. --json adds',
  '  schemaVersion and status; --graph adds status; --mermaid prints the same lines as',
  '  `%%` comments; --html and both span pages show them at the top. A display limit —',
  '  folding, or the 120-node mermaid cap — carries its own notice and leaves the status',
  '  unchanged. A component page states one entry for each unresolved arm it lists, and a',
  '  route states the entries of each gate walk whose seeds it used, with the filter named.',
  '  A walk the node budget stops is scheduled by call level: every call',
  '  within the deepest level that fits is entered, and each direct call site of each',
  '  entered method has a node or a frontier entry. A walk no limit stops keeps its bytes.',
  '',
  '  --require-complete (trace, trace --area, span, span --from-component, chains, check,',
  '  affected, readiness, cover --packets, scope, surface, skeleton and join --against)',
  '  writes the normal output first. Then it writes one stderr line for each reason, with',
  '  the verb and the route as label, and it exits 4 when a walk that the run read is not',
  '  complete or its freshness is not matching. Evidence strength never fails a run. A',
  '  start, selector or usage failure keeps exit 2, and 2 comes before 4. Exit 4 comes',
  '  before every other non-zero code of the verb, for example a check regression (1), a',
  '  skeleton refusal (3) or a join --against skip (5). An internal error with no normal',
  '  output keeps exit 1. Under join --against, the snapshot side counts its traversal',
  '  only. cover without --packets, plain join, routes-of and every other verb refuse the',
  '  flag with exit 2. Without the flag, the exit codes stay as the sections of each verb',
  '  state. Each of these verbs prints one stderr notice when a walk that it used did not',
  '  complete. routes-of keeps its incomplete verdict.',
  '',
  '  Walk mark: in check, affected, readiness, cover --packets, scope, surface, skeleton',
  '  and join --against, each item from a walk with traversal partial or unknown carries',
  '  "walk <traversal> (<reason> <count>, ...)" in the text and walk { traversal, stops }',
  '  in --json. An item is a route row or record, a packet file, or the one route of',
  '  surface and skeleton. A run in which no walk stopped prints as before. A stopped walk',
  '  never backs a negative claim: scope prints the gate of such a route as unknown when',
  '  its walk found no gate node, and readiness prints unknown in each of its sink cells',
  '  with the count 0.',
  '',
  '  --cover-overlay colours every route node by the evidence tier the same index `cover`',
  '  reads already holds for that route: `asserted` (an executing test names the route and',
  '  that test carries an assertion fact), `stubbed-only` (an executing test names it, no',
  '  assertion fact recorded) or `none`. Requires --mermaid or --html; without the flag every',
  '  route node draws neutral instead of tiered. On --mermaid a legend subgraph keys the',
  '  three colours and `%%` comments state what the colouring does not claim; on --html a',
  '  legend block, a summary strip and two notes do the same, and an unoverlaid page says so',
  '  rather than drawing a tier it did not evaluate. Either way: the tier is about the route',
  '  node alone, a skipped test is not evidence, and Cypress evidence can never reach',
  '  `asserted` because the fact schema records no Cypress assertion fact.',
  '  --specs <list|file> narrows the evidence to the named specs first (comma-separated, or a',
  '  file of them one per line; a bare file name or a trailing path segment matches), so a',
  '  node recolours to what that selection alone proves. Without --cover-overlay the',
  '  --mermaid drawing remains neutral, and the',
  '  --html tree text stays byte-identical to the terminal tree either way. That text opens',
  '  with the status lines and the frontier, then the dependency label, as the terminal prints',
  '  them.',
  '',
  'span "<route key>" [--out <file>] [--specs <list|file>] [--verdict-facts <file>]',
  '            [--require-complete]',
  '  Writes one self-contained HTML page for one entry route, read outcome-first for a',
  '  tester rather than line-first for an engineer. Four sections: a span map (who calls',
  '  the route, the endpoint and the services and stores that own it, its success outcomes,',
  '  one row per fault outcome read through exception_map so a caught fault reads as the',
  '  status it really answers, the messages it publishes and the consumers, processors and',
  '  observable side effects past them — every file:line behind a per-row expander); a test',
  '  ledger tagging each outcome tested, inherited-only or untested, ordered untested fault',
  '  contracts first, then untested branches, then inherited-only, then tested, and inside a',
  '  tier by the route\'s own seed order; an assertion surface grouping, per state the',
  '  route changes, the safe-verb endpoints that read that state back; and an honesty',
  '  strip stating what a static read cannot know. The ledger reconciles with cover: every',
  '  seed cover lists appears exactly once and the three counts sum to that route\'s seed',
  '  count, shared-gate seeds included: a row from a global filter carries a shared-gate',
  '  mark, and the honesty strip names each pipeline the walk could not resolve, with its',
  '  reason. A fault or reject row also lists the run-time conditions that decide it and',
  '  that a static read cannot evaluate: a feature toggle, the gate test a pipeline makes',
  '  of the step before it runs it, and a flag the step stores from a call, each with its',
  '  kind, file:line and source text. A tested row names the test',
  '  by its resolved title, and by the case ids case_id facts resolve for',
  '  it when a case-id annotation, a configured call, a same-file table row or a same-file',
  '  value the bounded reader evaluates carries one — never by an id the tool invented. A',
  '  configured call whose id no reader resolves shows as "case id not read: <expression>",',
  '  so the row never says it has no case id.',
  '  --out defaults to <out>/span/<route-slug>.html; --specs narrows the evidence exactly as',
  '  it does for trace --cover-overlay. Nothing is fetched and no timestamp is written, so',
  '  two runs over the same facts produce byte-identical pages. Each page states the key it',
  '  was written for, and a default name already holding another key\'s page is left alone:',
  '  the new page takes the next free name (-2, -3, ...).',
  '  The result status stays visible, and its start file:line sits behind an expander.',
  '',
  '  --verdict-facts <file> reads cached surface_verdict facts and annotates each',
  '  observation point the assertion-surface section names outright: confirmed shows the',
  '  field, refused shows the note it was refused for, and a point with no cached verdict',
  '  reads "judgment pending" rather than looking unconsidered. The honesty strip gains the',
  '  confirmed/refused/pending counts. Without the flag the page has no verdict annotations',
  '  or verdict counts.',
  '',
  'span --from-component <name> [--file <path-substring>] [--entry <entry>] [--json]',
  '            [--out <file>] [--specs <list|file>] [--repo <id>] [--require-complete]',
  '  Resolves a web or mobile component, page or service name through the',
  '  existing chain — component → handler or method body → action_dispatch → action_def →',
  '  effect_handler → gateway_call → route — and writes one page: a header naming the',
  '  component, the number of routes it resolves to and the number of arms that do not,',
  '  above one of this verb\'s own span sections per resolved route (a fan-out — one action',
  '  answered by two effects, or one effect calling two endpoints — stays two arms; two',
  '  arms landing on the same route still write one section). An arm is unresolved for one',
  '  of four reasons, each printed rather than dropped: its verb template matches no route',
  '  fact (no-route-match); its gateway_call carries resolved: false (the extractor never',
  '  pinned the template, so a matchRoute guess is not trusted even when one lands);',
  '  it dispatches an action no effect_handler answers (no-effect); or the walk\'s own',
  '  depth or node budget ran out before the arm could be explored (walk-limit).',
  '  Every arm is attributed to the entry that reached it — one way execution reaches the',
  '  component, named by its component, trigger kind, source site and guards. A mount-time',
  '  request and a request a click makes are two entries with two arm sets. --entry <entry>',
  '  narrows the page to one of them, written as its id, its trigger (`componentDidMount`,',
  '  `useEffect`), a trigger qualified by its line (`useEffect@15`) or a handler name; a',
  '  selector matching anything other than exactly one entry is refused and lists them all.',
  '  Under --entry, status.scope.entry holds the id of the selected entry and the scope:',
  '  line names it. The evidence counts count only the edges of the nodes that entry',
  '  shows, and the identity is a digest over the walk identity and the entry, on the page',
  '  and in --json.',
  '  A trigger the extractor read but could not follow prints as an `entry-unresolved` arm.',
  '  A rendered child is the component the rendering file names: its own declaration or',
  '  lazy() binding of the tag, or the relative module it imports the tag from and the name',
  '  that module exports it under, so `import Notes from \'./WatcherNotesPanel\'` renders',
  '  that module\'s default export whatever the tag is called. A module binds only a',
  '  component its facts state it exports under the imported name. Any other import (a',
  '  component the module declares without exporting, a name it does not export, a',
  '  relative path no component file answers for a default import, a module whose facts',
  '  were extracted before exports were stated) prints as a `component-unresolved` arm',
  '  naming the render site and the module, never as a same-named component elsewhere. A',
  '  child no statement names a file for is looked up by the name it is exported under; one',
  '  more than one file declares, like an import path two files answer, prints as a',
  '  `component-ambiguous` arm naming the render site and every such file, and one nothing',
  '  declares prints as a `component-unresolved` arm. Neither is entered. A tag imported',
  '  from a module outside the repository (react, react-router-dom, ...) is no arm.',
  '  --json prints the same entries, arms and reasons without the per-route sections.',
  '  That model, schemaVersion 1, is one contract for web and mobile: the same fields with',
  '  the same meanings on both. Its top-level fields are component, status, header, entries,',
  '  selectedEntry, orphans, routes (each with key, arms and status), unresolved and limits.',
  '  A reached arm, under routes, has key, via, breadcrumb, entry, file, line and route. An',
  '  unresolved arm has reason, attempted, caller, breadcrumb, entry, file and line, and it',
  '  can also have candidates, source, cause, continuedBy and outcome. Each breadcrumb hop',
  '  has kind, ref and via. entry is the id of the entry that reached the arm, or null for',
  '  an arm without entry. A breadcrumb runs in walk order from the start',
  '  component through its entry to the request or to the node that failed. Two requests',
  '  that one entry reaches are two arms with two breadcrumbs under one entry id. Web hop',
  '  kinds are page, component, entry, method, store_action and route. Mobile hop kinds are',
  '  page, component, service, class, entry, method, store_action and route.',
  '  On a mobile (Ionic) start, each template event binding of kind call is an `event`',
  '  entry with the handler it calls, and each lifecycle hook the class declares is an',
  '  entry with the hook as its trigger: ngOnInit, ngAfterContentInit, ngAfterViewInit,',
  '  ionViewWillEnter and ionViewDidEnter (mount), ngOnChanges, ngDoCheck,',
  '  ngAfterContentChecked and ngAfterViewChecked (update), ngOnDestroy, ionViewWillLeave',
  '  and ionViewDidLeave (unmount). A listed hook the class inherits is an entry too, at the',
  '  hook in the first base class up the extends chain that declares it. A base imported from',
  '  a package gives no entry, and a relative base that resolves to no one declaration prints',
  '  as one mobile-declaration-unresolved arm at the extends site. The chain follows this.',
  '  calls, injected service calls, static calls on a class the file declares or imports',
  '  and NgRx dispatch to effect, to a this.<GatewayService field>.<verb>(...) call, also',
  '  one written over more than one line or with comments between its tokens, and also',
  '  inside pipe or mergeMap. A request no entry reaches, such as one a method',
  '  only a decorator or a subscription runs, prints once as an arm',
  '  without entry, and a request an entry reaches is never counted again there. A method,',
  '  service or component node the depth or node budget cut is a walk-limit arm too. The',
  '  text of a walk-limit arm names the kind of node that was cut: action, method, service,',
  '  component, page or entry. Its JSON reason stays walk-limit.',
  '  Assign and prop bindings are no entries. --out defaults to',
  '  <out>/span/component-<slug>.html, the slug naming the component, the file that declares',
  '  it and, under --entry, the selected entry\'s own site; a name longer than the',
  '  120-character cap ends in a digest of the whole name rather than losing that site, and',
  '  a name already holding another selection\'s page sends this one to the next free name, so',
  '  two selections never share a page; --repo scopes which component the name resolves to,',
  '  never the routes behind it.',
  '',
  '  An arm without entry names the code that holds it: the body of the component or',
  '  render, an arrow bound to a local name, or a member that nothing enters, with its',
  '  file:line, and the column of an arrow. The page prints it under the arm, and --json',
  '  gives it as "holder" on the arm. An inline handler arrow is the entry of the requests',
  '  inside it.',
  '',
  '  A mobile dependency or template owner resolves by declaration identity. When the facts',
  '  state `source` and `imported`, the walk enters the declaration in exactly that relative',
  '  `.ts` file whose `exports` lists the imported name. It enters the declaration\'s actual',
  '  class name, so a local alias still reaches the class it names. A written `.ts` specifier',
  '  names that file. An extensionless specifier names the same path with `.ts` added.',
  '  Directory indexes, other extensions, barrels, path aliases and packages are not searched.',
  '  Without that provenance, a declaration in the caller\'s own file wins, then a single',
  '  declaration in the repository. A site the facts cannot prove prints as a',
  '  `mobile-declaration-unresolved` arm at the caller or binding site, with the sorted',
  '  candidate declaration files when more than one is possible. The walk enters nothing',
  '  below that arm. An older fact set keeps the name-only behavior, and a fresh extraction',
  '  adds the provenance.',
  '',
  '  A name declared in more than one file is ambiguous: with no --file, the',
  '  command exits non-zero and lists every candidate\'s declaring file so the reader can',
  '  pick one; --file <path-substring> narrows to the declaration whose file path contains',
  '  the substring, and still errors, listing what --file matched, if that leaves anything',
  '  other than exactly one. The entries, bindings and requests are then that declaration\'s',
  '  own: an entry written in another file of the same name is neither listed nor selectable.',
  '',
  'chains "<route key>" [--json] [--depth N] [--max-nodes N] [--require-complete]',
  '  Lists every fact-backed chain from a web or mobile screen down to one backend route.',
  '  The key resolves as span resolves it, so "{id}" and "*" name the same route. The walk',
  '  starts at each web or mobile gateway_call the join matches to the route, never at a',
  '  Cypress or Playwright request or in a backend repository, and climbs the hop rules the',
  '  forward component walk follows: method_call, action_dispatch with props_bind,',
  '  effect_handler, template_handler, component_entry and the Ionic lifecycle hooks, and',
  '  renders resolved by import path and selector. It stops at the first page on each path:',
  '  a <Route> whose element is the component, a <Route> whose line range in the same file',
  '  and owner holds the render (a component passed as an element prop), or an Ionic',
  '  component with role page. A web page names the route path, its file:line and the',
  '  browser paths composed above it, each with the source of its mount. Each chain prints',
  '  its hops from the page down to the request, each with its fact type, repository and',
  '  file:line. Two render paths from one page to one entry print one chain: the shortest',
  '  render path, ties broken by file and line, and the number of render variants.',
  '  Hop kinds: page (page_route or component), render (renders), entry (template_handler,',
  '  component_entry or method_span), call (method_call), dispatch (action_dispatch), bind',
  '  (props_bind), effect (effect_handler), request (gateway_call) and gap.',
  '  A break in a chain is a gap hop with one reason, never a guess:',
  '    template-not-resolved  the gateway_call carries resolved: false; the climb goes on',
  '    entry-unresolved       an entry handler names more than one method body; the climb',
  '                           goes on from its component',
  '    no-entry               no event, hook or caller reaches a component body; the climb',
  '                           goes on from that component',
  '    no-caller              nothing calls a body that no component holds',
  '    component-ambiguous    more than one file answers a render; neither is entered',
  '    page-ambiguous         two routes with one line range hold a render',
  '    no-page                no route and no render reaches a component',
  '    walk-limit             the depth or the node budget stopped the climb',
  '  An inline handler arrow is the entry of each dispatch and call inside it, so its',
  '  requests climb to that handler, not to a no-entry gap. A no-entry gap of a dispatch',
  '  or a call inside an arrow bound to a local name names that arrow and its file:line. A',
  '  creator with no effect_handler climbs to each dispatch of its action, with no effect',
  '  hop. One "dispatch(c(x))" statement states a call of c and a dispatch of c. Its two',
  '  chains print as one chain in the dispatch form, also when the statement spans lines.',
  '',
  '  An entry, a call, a dispatch, a bound prop and an effect each spend one level of',
  '  --depth; renders, pages and self calls spend none. So a chain fits --depth N when the',
  '  forward walk from its component reaches the request at --depth N. Every hop spends one',
  '  node of --max-nodes. The result status is the one every walk states, with scope',
  '  to-pages, and only a walk-limit gap makes it partial. --json prints schemaVersion 1, the',
  '  route, the status, the counts and the chains with their hops and gaps; no timestamp',
  '  is written, so two runs over the same facts print the same bytes. Exit 0 for a result,',
  '  "0 chains" included. A key that does not resolve to exactly one route exits 2 with one',
  '  "reason:" line on stderr (no-declaration, ambiguous, not-a-route or the reason of a',
  '  page lookup) and, under --json, one envelope with that reason, and prints no chains.',
  '  --require-complete exits 4 after the normal output when the traversal is not complete',
  '  or the freshness is not matching; 2 wins over 4.',
  '',
  'surface "<route key>" [--json] [--hops N] [--out <file>] [--require-complete]',
  '  Derives the assertion surface of one entry route: the stores it writes — the',
  '  synchronous leg and the processor consequences past every message it publishes — and,',
  '  for each of them, the safe-verb endpoints that read that same state back, so a test',
  '  knows where an outcome can be observed. The reverse walk resolves a receiver through',
  '  ctor_field for the declared type and di_binding for the implementation behind an',
  '  interface, and every hop it prints is one fact with a file:line to open.',
  '',
  '  A broken chain is a row, never a guess: no write reached, no call site reading the',
  '  state, no route inside --hops (default 3), or nothing but state-changing routes reading',
  '  it each print as a gap naming what stopped them. No DTO is named — the facts carry no',
  '  return type, so the hops between store and controller are the service methods the state',
  '  travels through. A surface names an endpoint reading the same state; whether one of its',
  '  response fields reflects this particular write is a judgment, not a walk, and stays',
  '  outside the tool. --json emits { route, states, surfaces, gaps, counts, limits } with',
  '  the assertion_surface facts beside it; --out writes that fact set to a file. Nothing is',
  '  fetched and no timestamp is written, so two runs over the same facts agree byte for byte.',
  '  If the walk of the route stopped, the status lines and one line for each frontier',
  '  entry, in the form of the trace header, follow the first line, also with --out, and',
  '  --json adds status. The facts that --out writes do not change.',
  '',
  'skeleton "<route key>" [--observe <template>] [--helpers <file>] [--verdict-facts <file>]',
  '            [--drafts <dir>] [--out <file>] [--json] [--hops N] [--stub]',
  '            [--require-complete]',
  '  Emits one spec skeleton from the assertion surface of one entry route: one test per',
  '  written state, calling the route and reading that state back through an endpoint the',
  '  surface itself derived. An asynchronous leg polls the read-back, a synchronous one reads',
  '  it once, and every block prints the chain that reached its endpoint, so an assertion is',
  '  re-walked rather than trusted. --observe keeps only the states one derived endpoint can',
  '  observe; it selects among derived endpoints and never adds one.',
  '',
  '  One written state read back through one endpoint is one contract, however many legs',
  '  reach it: two surface rows agreeing on both emit one test rather than the same assertion',
  '  twice. Nothing is dropped — a merged block names every leg it covers with that leg\'s own',
  '  write site and chain, polls when any leg is asynchronous, and leaves its field claim',
  '  unfilled when its legs\' cached verdicts disagree. Legs reaching different endpoints, and',
  '  gaps, keep their own blocks.',
  '',
  '  --drafts <dir> reads the Gherkin drafts `cases --gherkin-draft --out <dir>` wrote and',
  '  titles each block after the drafted acceptance criterion whose own `Then` clause names',
  '  that write — a `db <store>.<method>` sink line for a synchronous leg, a `⇝ <message>`',
  '  publish for an asynchronous one, both from the same walk the surface itself read. The',
  '  block then prints each drafted scenario\'s `#key` and its `When` trigger. A write no',
  '  drafted `Then` names keeps its surface-derived title rather than borrowing the nearest',
  '  scenario, and a route with no draft in the directory at all says so in a TODO at the',
  '  top of the spec.',
  '',
  '  Nothing is invented. A state whose surface is a gap is parked with test.fixme naming',
  '  the gap and its evidence; a route on which nothing resolved is refused outright, and',
  '  --stub writes the gap-only stub instead. --helpers <file> maps "VERB template" to the',
  '  suite client that already sends it ({ module, className, method, args, imports,',
  '  consts }); a request no map names becomes a TODO carrying the pw_request spec:line',
  '  where an existing helper already sends it, never a guessed helper name. Which response',
  '  field reflects a write is a judgment, not a walk: --verdict-facts <file> reads cached',
  '  surface_verdict facts, each carrying the file:line of the projection path it was read',
  '  from, and a state without one asserts that its endpoint answers and marks the field',
  '  claim unfilled. Case ids are never invented — every block carries the case-id placeholder.',
  '  --out writes the spec, --json emits the plan; nothing is fetched and no timestamp is',
  '  written, so two runs over the same surface agree byte for byte.',
  '  A walk with frontier entries adds one parked test.fixme block for each entry,',
  '  external-boundary included. The block names the stop reason, the target and the call',
  '  site, and it asserts nothing. With --out, the summary line adds ", <n> stopped", and',
  '  --json gives the number in plan.counts.stops. A walk with traversal partial or unknown',
  '  adds the walk mark as a comment above the describe block, as plan.walk in --json, and',
  '  at the end of the --out summary line.',
  '',
  'cover --area <file|name> [--json] [--md <out>] [--packets <dir>] [--verdicts <dir>]',
  '            [--runtime <file>] [--require-complete]',
  '  <name> resolves to areas/<name>.txt. Prints the seed coverage matrix for the area',
  '  and the gap list; --json emits the whole report, --md writes the markdown page.',
  '  --packets <dir> writes one reader packet per route with candidate tests;',
  '  --verdicts <dir> reads reader verdicts back and upgrades seed levels before',
  '  rendering. A "playwright"-kind repo whose .pw.ts specs use page.route stubs adds',
  '  totals.parity and a per-route cypress/',
  '  playwright column, carried by --json unchanged.',
  '  Seeds from a globally registered filter count in their route\'s seeds and again, apart,',
  '  as "shared-gate" in totals and the headline; a route whose pipeline the walk could not',
  '  resolve names it with its reason, and totals count those pipelines.',
  '  A seed that a run-time condition decides (a feature toggle, a pipeline step gate',
  '  test, or a flag stored from a call) prints one "condition <kind> <file>:<line>',
  '  <text>" line per condition under it, and --json gives them as its conditions.',
  '  Only an eligible Playwright test runs: one whose pw_test eligibility is static-skip,',
  '  environment-skip or unknown counts as skipped, and its requests and stubs with it. A',
  '  fact set with no eligibility field keeps the skipped rule. Skip guards are read against',
  '  testEnvironment in the configuration, never against the shell.',
  '  A pw_request whose first path segment is an interpolation the extractor could not fold',
  '  gives no evidence: notes.intercepts.unresolvedBase counts it, and the intercepts line',
  '  names that count next to the requests with no path and those matching no route.',
  '  A packet from a stopped walk carries walk { traversal, stops } as its last key, and',
  '  its packetHash does not change. The packets line adds ", <n> from stopped walks".',
  '  --require-complete needs --packets and holds every walk of the run.',
  '',
  '  Each route also carries three views that change no route state, level, evidence count',
  '  or parity. realism gives each named evidence entry the backend class of its own test',
  '  (real, patched, mocked, unknown or none), its handler and its reach (stubbed, backend,',
  '  blocked or unknown), with executing and skipped entries counted apart; --json adds a',
  '  realism total. pageReach counts, by backend class, the tests that visit a page whose',
  '  page walk reaches the route; it is inferred, not named evidence, and notes.visits',
  '  counts the visits that matched, matched no page, matched two or could not be read.',
  '  emails lists the email reads whose test has named evidence on an area route or whose',
  '  sender is on an area route walk, each linked to one template and one sender or with',
  '  its state: linked, no-subject, no-template, ambiguous-template, no-sender or',
  '  ambiguous-sender, an ambiguous state with its candidates; emails.outsideArea counts',
  '  the other reads. A link is a static match, not proof of delivery. The intercepts note',
  '  counts the patterns that two routes fit with equal rank as ambiguous.',
  '',
  '  --runtime <file> joins per-spec runtime line hits against the branch spans facts',
  '  already carry: a cobertura or lcov artifact, or a JSON manifest naming one report',
  '  per spec (and optionally per test). A hit strictly inside a branch names the arm a',
  '  matching status never can, so an outcome-symmetric guard — both arms answering the',
  '  same code — reaches level disposition with verdictSource "runtime-coverage". A hit',
  '  line is not an assertion: it proves the arm ran in that window, nothing more.',
  '  Web and mobile decisions join the same way and are listed after the backend rows,',
  '  so the row cap drops them first; a ternary, logical or coalesce decision reads',
  '  undecidable once its lines ran. A web or mobile repository whose files no snapshot',
  '  covers is skipped, with one warning when it holds decisions.',
  '  Without the flag nothing is read and the report is the byte-identical static one.',
  '',
  '  Next commands: the text output ends with one "next: flowtrace <args>" line for each',
  '  command the report points at, and --json adds the same as next: [{ argv, rule }]',
  '  (an empty array when no rule fires). A seed at level none suggests cases --area <a>',
  '  and scaffold --area <a> (rule seed-none). A readiness.areas inventory that exists',
  '  suggests readiness --areas <path>, the path resolved from the configuration folder',
  '  (rule readiness-areas). argv holds the arguments after the program name, keeps the',
  '  --area value as this run received it and ends with this run\'s --config <path> when it',
  '  had one. The text line quotes each argument for a POSIX shell, so it runs back',
  '  unchanged. The trailer reads only this report, and the exit code does not change.',
  '',
  'scope --area <file|name> [--json] [--depth N] [--max-nodes N] [--require-complete]',
  '  Lists the area\'s whole route universe before any edit, one line per route in the area',
  '  file\'s own order: the route key, its repo:file:line, "automation: yes|no" from',
  '  cover\'s own per-route executing-evidence state (yes when the route has any executing',
  '  evidence, no otherwise), and "server-gate: <repo:file:line>|none" — the first node on',
  '  the route\'s own cover-depth walk whose ref matches "scope.gatePatterns"',
  '  (configuration.md), a naming heuristic that defaults to Authorize, Permission, Policy,',
  '  Entitlement and Claims and both misses an unnamed check and over-reports a name that',
  '  merely contains one of these words. The rows describe the fact snapshot, not the',
  '  source as it stands now, so stale facts warn on stderr in both modes and, without',
  '  --require-complete, never change the exit code. --json emits { schemaVersion: 1,',
  '  area, freshness: { value, sets }, routes: [{key, repo, file, line, automation,',
  '  serverGate}], next }, deterministic and with no timestamp. Freshness reuses the extraction',
  '  witnesses: value is matching, mismatched or unknown, and each set names its repo with',
  '  matching, head-stale, worktree-stale, no-witness or not-observed.',
  '  Exit 0 the area resolved, 2 a missing or unresolvable --area.',
  '  A route whose walk stopped carries the walk mark, and walk in --json. If that walk',
  '  found no gate node, server-gate is unknown, never none, also with no gate pattern',
  '  configured. --depth N and --max-nodes N bound the route walks. Only',
  '  --require-complete lets the freshness change the exit code: a freshness other than',
  '  matching then exits 4, after the rows and the stale warnings.',
  '  A route at automation: no suggests cover --area <a> as a "next: flowtrace <args>"',
  '  line at the end of the text and in next (rule no-automation), in the form that cover',
  '  gives its own next commands.',
  '',
  'affected [--diff <range>] [--staged] [--area <file|name>] [--all-routes] [--repo <id>]',
  '            [--json] [--playwright-args] [--dotnet-filter] [--max-share F] [--hops N]',
  '            [--member-scoped] [--nx] [--require-complete]',
  '  Intersects a diff with the forward route walk and prints the specs holding evidence',
  '  for the affected routes, ranked by the strongest seed each one covers. --diff takes',
  '  anything "git diff" takes, --staged reads the index, and with neither the working',
  '  tree is read. The universe is the area named by --area, or every route the facts',
  '  declare with --all-routes; one of the two is required, because the denominator is',
  '  the argument. --repo <id> limits the printed run list to one suite.',
  '  --playwright-args collapses it to one line a Playwright runner accepts unchanged;',
  '  --json emits { changed, universe, routes, seeds, specs, uncovered, reasons,',
  '  fallbacks, widened, next }. Affected routes holding no evidence at all are printed as',
  '  "uncovered-change" — the signal no coverage report gives at the moment of the diff.',
  '  The output ends with one "next: flowtrace <args>" line for each command the report',
  '  points at, in the form that cover gives its own next commands: scope --area <a> when',
  '  an affected route holds no evidence (rule uncovered-routes), cover --area <a> when',
  '  --dotnet-filter prints the empty whole-suite line (rule whole-suite), and check',
  '  --area <a> when <area>.baseline.json is beside the area file (rule baseline). If',
  '  coverage dropped since the baseline, that check exits 1 and prints the regression',
  '  report, as check does. With --all-routes there is no area, so none of them is given.',
  '  Under --playwright-args and',
  '  --dotnet-filter the lines go to stderr, after the other stderr lines, and stdout',
  '  keeps its one line.',
  '',
  '  A changed web source file that holds a gateway call also selects each route of the',
  '  universe that join matches the call to, with the configured aliases. The route row',
  '  names the web file. A web repository whose root is in another git checkout is read',
  '  there too, one read for each such checkout, with the same --diff range, the index or',
  '  the working tree. Only a path that a web repository owns counts. If git cannot read',
  '  that checkout, the reason line "checkout-not-read [<repo id>]: <cause>" names each web',
  '  repository of it, and nothing else changes.',
  '',
  '  The diff is read at the top level of the git checkout that holds the backend root, and',
  '  each path goes to the configured repository with the longest root that holds it. A path',
  '  under no configured root selects no route, also when the backend holds a file at the',
  '  same relative path. It keeps each whole-suite answer: no-facts, config-only for a',
  '  configuration or generated file, unindexed for a controller file, and the',
  '  --dotnet-filter out-of-scope answer for a .cs file. Otherwise it gets the reason line',
  '  "unmapped: <path> — no configured root holds this path, so it selects nothing". Two',
  '  answers change. A spec file under no configured root is no changed spec, so the run',
  '  exits 3, not 0. With --dotnet-filter, a .cs file of another configured repository is',
  '  not out-of-scope, because the filter reads only the backend repository.',
  '',
  '  The unindexed rung and the shared-dependency lines match a changed file by its',
  '  repository and its path, as the route walk does. So a route fact of one repository',
  '  never hides a changed controller of another at the same relative path: that controller',
  '  gets unindexed for its own repository and exit 4. A class that a file of one',
  '  repository declares gives no shared-dependency line for a changed file of another.',
  '  The injectors of a changed class still count by its name in every repository. These',
  '  two answers change in each layout. They are the one exception to the rule that a run',
  '  with the backend root at the top level of its checkout keeps its earlier report.',
  '',
  '  A changed production source path that holds a literal backslash gets the source-path',
  '  rung. The rung applies to its repository, for a controller and for any other source',
  '  file. The run exits 4. The fact format cannot keep a backslash, so no route matches',
  '  that path exactly, and the suite runs whole. The reason line names the path. This',
  '  holds next to a changed file that does match a route. It also holds with',
  '  --dotnet-filter, which then prints no expression. Paths of other classes (spec,',
  '  configuration, generated) keep their earlier answers.',
  '',
  '  --dotnet-filter prints the one expression `dotnet test --filter` takes instead of a',
  '  spec list: the C# test classes whose files reference a changed (or widened) type,',
  '  as "FullyQualifiedName~A|FullyQualifiedName~B", deduplicated and sorted. The index',
  '  answers first (`scout refs`, inbound, constructor-injected and member-level hits',
  '  included) and a scan of the test projects for the type name and its I-form is the',
  '  recall floor under it. Empty output is the whole-suite sentinel — `--filter` omitted',
  '  is how `dotnet test` is asked to run everything — printed with its reason on stderr',
  '  when an interface was braked, a changed file sits under no project of the solution,',
  '  or the selection is above --max-share (0.3 of the suite\'s classes by default here).',
  '  A changed `.cs` file under no configured root counts as a file under no project of the',
  '  solution.',
  '  --json carries the same answer as dotnetFilter: { classes, expression, fallback,',
  '  reason, source, suite, share, notes }.',
  '',
  '  --hops N widens the changed set before the route walk: for every changed source file,',
  '  `scout impact <file> --hops N` is unioned in, so a caller reached only through the',
  '  interface it depends on (never the changed file\'s own name) still counts. Off by',
  '  default — bare `affected` is unchanged. Widened files are printed as "+N files via',
  '  impact (hops N)" and carried in --json as `widened: [{from, to, via}]`.',
  '',
  '  --member-scoped tightens that widening onto the member-level receiver-scoped call',
  '  facts: a widened file is kept only when one of its own bodies calls, through a',
  '  constructor-injected field, a member the changed file declares — the same reading the',
  '  walk itself uses, instead of the whole-class hop. Requires --hops. Dropped files are',
  '  printed as "-K not member-scoped" with a reason line naming what was dropped and why,',
  '  and carried in --json as `widenDropped: [{from, to, via, reason}]`. A changed file the',
  '  facts declare no member for is widened whole rather than narrowed on absent evidence.',
  '',
  '  --nx unions the web monorepo\'s own answer in (web repositories only). The Nx',
  '  workspace root is found by walking up from the configured web repo until an nx.json',
  '  is; `nx show projects --affected --base <ref> --json` is asked, with <ref> read off',
  '  the same --diff/--staged/working-tree resolution the flowtrace-side diff used, so the',
  '  two never disagree about what changed; and each affected project\'s own project.json',
  '  test/e2e target names the specs it owns. Those specs are unioned in, tagged',
  '  `via: "nx"` against the route walk\'s `via: "route"`, and the union never subtracts in',
  '  either direction. No nx.json is a no-op; a missing nx binary, a failing command or a',
  '  malformed reply print "nx-unavailable" and leave the route-only list standing, with',
  '  the exit code unchanged — never a silent zero, never a hard failure. --json carries',
  '  `nx: { workspace, ref, projects, added, reason }`.',
  '',
  '  Every widening is a printed rung, never a silent one, and exits 4: stale facts',
  '  (a fact set behind its repository HEAD — nothing is selected at all), a repository',
  '  with no facts, a harness change with no production source to walk, a config-only',
  '  diff, a changed controller declaring no route, and a selection above --max-share',
  '  (default 0.5) of a suite. A fact set that only predates an uncommitted edit at the',
  '  same commit is not this: it is noted on stderr and carried in --json\x27s "stale" field,',
  '  and never widens — the edit it predates is already inside the diff this run reads.',
  '  The incomplete-walk rung selects each route of the universe whose walk stopped and',
  '  reached no changed file, also when no code index is configured. The route carries the',
  '  reason incomplete-walk with its stops, and the run exits 4. A complete walk that',
  '  reached no changed file is not selected, and --max-share reads the selection after',
  '  this rung. With --dotnet-filter, the rung is one stderr line and an entry in --json,',
  '  and the filter, its fallbacks and its exit stay as the filter computes them.',
  '  --require-complete exits 4 in every mode.',
  '  Exit 0 a list was produced, 3 nothing was affected, 2 usage, 1 refusal.',
  '',
  'decisions --revs <sha>[,<sha>...] [--repo <id>] [--json]',
  '  Lists each unit (a method_span) that holds a line the revisions changed, and under it',
  '  each decision (a branch_point) of the unit whose own span holds a changed line. A',
  '  changed line is a line that "git blame" at the fact set\x27s headSha gives to one of',
  '  the revisions, so the lines and the fact spans read the same content; the verb reads',
  '  fact files and git only and parses no source. Each entry of --revs is 7 to 40 hex',
  '  characters. A revision resolves in the git working tree of a configured root, and',
  '  each root in that tree takes the changed files under it; a revision that no tree, or',
  '  more than one, holds is refused, and --repo <id> limits the search to the tree of one',
  '  repository. A merge revision expands to the commits of <rev>^1..<rev>. A revision',
  '  outside the history of a repository\x27s headSha is listed as not-ancestor there.',
  '  A decision id is <repo>:<path>:<line>:<kind>, with #2, #3 for repeats of one kind on',
  '  one line. A changed line no unit holds is listed under "outside units"; a changed file',
  '  the facts cannot read under "not extracted" (no-root, excluded, not-source, no-facts);',
  '  and a line a revision added that blame no longer gives back under "unmapped"',
  '  (changed-later, with the last commit that held it), with deletion-only hunks and',
  '  file-gone files. A changed-later row also has replacedBy: the first commit after',
  '  the last holder that replaced the line, and the first listed revision that holds that',
  '  commit, or null when no listed revision holds it. The text row then adds',
  '  "replaced by <commit> in <revision>". --json emits { schemaVersion: 1, revisions,',
  '  repos, units, outsideUnits, notExtracted, unmapped }, with no timestamp. A fact set',
  '  that is missing, has no headSha or is stamped dirty is refused: run extract on a clean',
  '  checkout. A fact set with no branch_point fact prints a warning to extract again.',
  '  Exit 0 a listing was produced, 1 refusal, 2 usage.',
  '',
  'scaffold --area <file|name> [--seed KEY ...] [--max-level L] [--out DIR] [--dry-run]',
  '            [--include-unreachable]',
  '  Writes one spec file per route, one test block per seed at or below --max-level',
  '  (none | skipped | route | path; default skipped, i.e. none and skipped), in the',
  '  conventions of the "scaffold" key of the configuration file. --seed KEY restricts',
  '  the run to named seed keys and repeats. --out defaults to <out>/scaffold and is',
  '  refused inside any configured repository. --dry-run prints the index and the first',
  '  spec instead of writing. A seed no black-box caller can force — every value its',
  '  deciding branch reads came from the JWT or an injected dependency — is dropped and',
  '  listed in an "Unreachable from a black-box caller" footer instead;',
  '  --include-unreachable emits it anyway.',
  '',
  'cases --area <file|name> [--seed KEY ...] [--max-level L] [--out DIR] [--dry-run]',
  '          [--include-unreachable] [--gherkin-draft]',
  '  Writes one plain-English case sheet per route, one block per seed at or below',
  '  --max-level (none | skipped | route | path; default skipped, i.e. none and skipped),',
  '  for a person to read, judge and paste into a case-management tool by hand — no API',
  '  is called. Each block states a title, the preconditions in plain words with the',
  '  branch taken or not-taken made explicit, the steps, the expected result, the',
  '  evidence a test already gives it today, and the seed\'s stable `#key`; a `fault` seed',
  '  is left for a person to decide rather than asserted. --seed KEY restricts the run to',
  '  named seed keys and repeats. --out defaults to <out>/cases and is refused inside any',
  '  configured repository. --dry-run prints the index and the first sheet instead of',
  '  writing. Unreachable seeds are dropped and footered exactly as `scaffold` drops them;',
  '  --include-unreachable emits them anyway.',
  '',
  '  --gherkin-draft writes a second, Gherkin-shaped file per route alongside (never replacing)',
  '  the plain sheet, to `<out>/cases/<route-slug>.gherkin-draft.md`: one `## Scenario:` block',
  '  per seed, from the same trace/cover evidence — `Given` the route\'s identity plus the',
  '  acting role, every feature-toggle and branch precondition and a wildcard segment\'s',
  '  existing id (coverage evidence is not a precondition — a stub a spec already exercises',
  '  is stated below the clauses, never fabricated as a disposition), `When` the request',
  '  action alone, `Then` the same status/sinks (or fault decide-instead-of-assert line)',
  '  `--max-level`\'s Expected already states. Unlike the plain sheet, `--gherkin-draft` is not',
  '  gap-filtered by `--max-level` — every route gets one file, one block per seed (a route',
  '  with no seed left after `--seed`/reachability filtering gets a single bare-identity',
  '  block instead of none). The seed\'s stable `#key` rides as a `<!-- -->` comment, never',
  '  a case-tool field, and the case id line is always pending — this writes a second',
  '  markdown shape of the same evidence, never a test-management API call.',
  '',
  'split [--diff <range>] [--staged] [--max-specs N] [--max-lines N] [--out <script>]',
  '            [--no-check] [--json]',
  '  Turns a branch diff into ordered, reviewable commit slices and writes the shell script',
  '  that would commit them. Files group by endpoint area and by concern — a feature',
  '  package (a `clients`/`builders`-shaped path), production source, config/infra, specs,',
  '  docs — in one fixed order: the package before the specs that consume it, config/infra',
  '  before the tests that depend on it, one concern per commit. Each slice stays under',
  '  --max-specs spec files and --max-lines added lines; an over-cap group splits into',
  '  further slices of the same area, never into an unrelated one. Per slice, the',
  '  project-scoped `tsc` the area\'s own tsconfig names and the `affected` spec list for',
  '  that slice\'s own changed files are run and recorded; a check that cannot run is',
  '  "skipped" with its reason, a check that fails flags the slice in the script rather',
  '  than dropping it. --no-check skips both. One Conventional Commit subject is drafted',
  '  per slice from what the diff carries — type from the dominant change, scope from the',
  '  area, and the "split.ticketPrefix" of the configuration file in front when one is',
  '  configured — never invented prose. --out defaults to <out>/split/commit-slices.sh and',
  '  is refused inside any configured repository. `split` runs no mutating git command:',
  '  the emitted script is inert text until a person runs it. Exit 0 a script was written,',
  '  1 a slice failed its own check (the script still names it), 3 the diff was empty.',
  'check --area <file|name> [--baseline <file>] [--write-baseline] [--json]',
  '            [--depth N] [--max-nodes N] [--require-complete]',
  '  Compares this run\'s `cover` totals and per-route parity for the area against a',
  '  committed baseline and fails the build on any drop. --baseline defaults to',
  '  <area>.baseline.json beside the area file; --write-baseline writes the current run',
  '  as the new baseline instead of comparing, and never compares. Exit 0 no regression,',
  '  1 regression, 2 usage, 4 a stale baseline, facts behind the repository HEAD or only',
  '  predating an uncommitted edit at the same commit, or no baseline at all — unlike',
  '  affected, check refuses on either kind of staleness: a gate compares against a',
  '  committed baseline, and a run that only predates an uncommitted edit cannot back a',
  '  regression claim any more than one behind a commit can.',
  '  --write-baseline also writes the traversal and the walk boundary of each route. The',
  '  boundary is one (reason, target, caller ref, gate) record for each place the walk',
  '  stopped on a limit or a discovery reason, with no file and no line. A compare run in',
  '  which the boundary of a route differs from the baseline exits 4 after its normal',
  '  output, also over a regression, and names the records added and removed in the text',
  '  and in --json. A route with the same boundary compares as before and carries the walk',
  '  mark. A baseline whose routes carry no boundary exits 4 with one stderr line that',
  '  names --write-baseline. Under --require-complete, --write-baseline over a stopped walk',
  '  writes no baseline and exits 4. --depth N and --max-nodes N bound the route walks.',
  'calibrate --golden <dir> --verdicts <dir> [--json]',
  '  Pins a reader — a person, a script, an agent that writes `cover --verdicts` files —',
  '  against a golden set: one <id>.packet.json per entry beside an <id>.verdict.json',
  '  stating the reference verdict and the outcome the merge must produce for it (seed',
  '  levels, rejection reasons, upgrade and confirmation counts). Every <id>.verdict.json',
  '  under --verdicts is merged through exactly the path `cover --verdicts` uses, and each',
  '  golden packet is reported as agreed or as a list of disagreements naming the seed,',
  '  what was expected, what the merge produced and the rule the entry quotes. A missing',
  '  verdict and a verdict naming no golden packet are disagreements too. Exit 0 every',
  '  packet agrees, 1 any disagreement, 2 usage. --json emits { agreed, disagreed } in',
  '  golden-id order with no timestamp. Reads no configuration and no facts: the two',
  '  directories are all it needs. The package ships a golden set built from its worked',
  '  example under examples/demo-shop/calibration, with reference verdicts beside it.',
  '',
  'readiness [--areas <file>] [--md <out>] [--json] [--repo <id>] [--require-complete]',
  '  Turns an external area inventory into a per-area readiness sheet, entirely from',
  '  facts already on disk — no new walk beyond the ones `trace`/`cover` already do.',
  '  --areas names a file of `area,glob` rows (blank lines and `#` comments dropped; the',
  '  equivalent two-column markdown table row also reads), one row per glob a `component`',
  '  fact\'s file can match — flowtrace ships no default, since no machine-readable file in',
  '  an external discovery repository is assumed to exist. Per area: components matched,',
  '  distinct backend routes reached, sinks by class (db write/read, publish, worker,',
  '  signalr, a non-signalr push, infra-only), seeds by reachability, the components with',
  '  no backend reach at all (pure UI) and the components whose every non-happy-path seed',
  '  is unreachable (JWT/body-gated). Cypress/Playwright coverage per route prints "n/a"',
  '  when the repositories carry no such facts at all. Prints the join rate and the unmatched',
  '  component list. --json emits the whole report; --md writes the markdown page.',
  '  Without --areas, readiness reads the inventory that `readiness.areas` in the',
  '  configuration names, resolved against the folder of the configuration file. An',
  '  explicit --areas wins over the key. With neither, readiness is a usage error (exit 2).',
  '  A route whose walk stopped keeps its counts, carries the walk mark, and prints',
  '  unknown in each sink cell with the count 0. --json names those classes in',
  '  unknownSinks beside walk. When a walk stopped, each area row and the estate row give',
  '  a Stopped walks count, and the estate counts a route that two areas share once. A',
  '  component whose Unreachable-only verdict rests on a stopped route walk moves to an',
  '  Unreachable-only unknown list with the stops, and the Unreachable-only counts leave',
  '  it out.',
].join('\n');

class UsageError extends Error {}

function version() {
  return packageVersion();
}

function display(target) {
  const relativePath = relative(process.cwd(), target);
  return relativePath && !relativePath.startsWith('..') ? relativePath : target;
}

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function log(message) {
  process.stdout.write(`${message}\n`);
}

/** Non-fatal, off the stdout stream a downstream `--json` parses. */
function warn(message) {
  process.stderr.write(`${message}\n`);
}

function writeJson(target, value) {
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`);
}

async function parseArgs(argv) {
  const options = {
    command: undefined,
    start: undefined,
    repo: undefined,
    config: undefined,
    help: false,
    version: false,
    depth: undefined,
    maxNodes: undefined,
    timeBudget: undefined,
    seeds: false,
    graph: false,
    json: false,
    mermaid: false,
    html: undefined,
    expand: false,
    expandInfra: false,
    unscoped: false,
    fromHandler: undefined,
    fold: true,
    area: undefined,
    starts: undefined,
    startMatch: undefined,
    areas: undefined,
    md: undefined,
    packets: undefined,
    verdicts: undefined,
    golden: undefined,
    runtime: undefined,
    revs: undefined,
    seedKeys: [],
    maxLevel: undefined,
    out: undefined,
    dryRun: false,
    includeUnreachable: false,
    gherkinDraft: false,
    diff: undefined,
    staged: false,
    allRoutes: false,
    playwrightArgs: false,
    dotnetFilter: false,
    maxShare: undefined,
    hops: undefined,
    memberScoped: false,
    nx: false,
    coverOverlay: false,
    specs: undefined,
    baseline: undefined,
    writeBaseline: false,
    fromComponent: undefined,
    entry: undefined,
    file: undefined,
    observe: undefined,
    helpers: undefined,
    verdictFacts: undefined,
    drafts: undefined,
    stub: false,
    maxSpecs: undefined,
    maxLines: undefined,
    symbol: false,
    literal: false,
    snapshot: undefined,
    against: undefined,
    exportEdges: undefined,
    failOn: [],
    allowSkipped: false,
    check: true,
    requireComplete: false,
  };
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--version') {
      // Nothing after --version is read: the version answers whatever else the line asks.
      options.version = true;
      break;
    } else if (argument === '-h' || argument === '--help') {
      options.help = true;
    } else if (argument === '--seeds') {
      options.seeds = true;
    } else if (argument === '--expand') {
      options.expand = true;
    } else if (argument === '--expand-infra') {
      options.expandInfra = true;
    } else if (argument === '--unscoped') {
      options.unscoped = true;
    } else if (argument === '--no-fold') {
      options.fold = false;
    } else if (argument === '--dry-run') {
      options.dryRun = true;
    } else if (argument === '--include-unreachable') {
      options.includeUnreachable = true;
    } else if (argument === '--gherkin-draft') {
      options.gherkinDraft = true;
    } else if (argument === '--staged') {
      options.staged = true;
    } else if (argument === '--all-routes') {
      options.allRoutes = true;
    } else if (argument === '--playwright-args') {
      options.playwrightArgs = true;
    } else if (argument === '--dotnet-filter') {
      options.dotnetFilter = true;
    } else if (argument === '--member-scoped') {
      options.memberScoped = true;
    } else if (argument === '--nx') {
      options.nx = true;
    } else if (argument === '--no-check') {
      options.check = false;
    } else if (argument === '--require-complete') {
      options.requireComplete = true;
    } else if (argument.startsWith('--require-complete=')) {
      throw new UsageError('--require-complete takes no value');
    } else if (argument === '--max-specs' || argument.startsWith('--max-specs=')) {
      const value = argument.startsWith('--max-specs=') ? argument.slice('--max-specs='.length) : argv[++index];
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new UsageError('--max-specs requires a positive whole number');
      }
      options.maxSpecs = parsed;
    } else if (argument === '--max-lines' || argument.startsWith('--max-lines=')) {
      const value = argument.startsWith('--max-lines=') ? argument.slice('--max-lines='.length) : argv[++index];
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new UsageError('--max-lines requires a positive whole number');
      }
      options.maxLines = parsed;
    } else if (argument === '--cover-overlay') {
      options.coverOverlay = true;
    } else if (argument === '--write-baseline') {
      options.writeBaseline = true;
    } else if (argument === '--stub') {
      options.stub = true;
    } else if (argument === '--observe' || argument.startsWith('--observe=')) {
      const value = argument.startsWith('--observe=') ? argument.slice('--observe='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--observe requires an endpoint template');
      options.observe = value;
    } else if (argument === '--helpers' || argument.startsWith('--helpers=')) {
      const value = argument.startsWith('--helpers=') ? argument.slice('--helpers='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--helpers requires a file');
      options.helpers = value;
    } else if (argument === '--drafts' || argument.startsWith('--drafts=')) {
      const value = argument.startsWith('--drafts=') ? argument.slice('--drafts='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--drafts requires a directory');
      options.drafts = value;
    } else if (argument === '--verdict-facts' || argument.startsWith('--verdict-facts=')) {
      const value = argument.startsWith('--verdict-facts=')
        ? argument.slice('--verdict-facts='.length)
        : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--verdict-facts requires a file');
      options.verdictFacts = value;
    } else if (argument === '--baseline' || argument.startsWith('--baseline=')) {
      const value = argument.startsWith('--baseline=') ? argument.slice('--baseline='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--baseline requires a file');
      options.baseline = value;
    } else if (argument === '--specs' || argument.startsWith('--specs=')) {
      const value = argument.startsWith('--specs=') ? argument.slice('--specs='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--specs requires a spec list or file');
      options.specs = value;
    } else if (argument === '--diff' || argument.startsWith('--diff=')) {
      const value = argument.startsWith('--diff=') ? argument.slice('--diff='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--diff requires a range');
      options.diff = value;
    } else if (argument === '--max-share' || argument.startsWith('--max-share=')) {
      const value = argument.startsWith('--max-share=') ? argument.slice('--max-share='.length) : argv[++index];
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
        throw new UsageError('--max-share requires a fraction above 0 and at most 1');
      }
      options.maxShare = parsed;
    } else if (argument === '--hops' || argument.startsWith('--hops=')) {
      const value = argument.startsWith('--hops=') ? argument.slice('--hops='.length) : argv[++index];
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new UsageError('--hops requires a positive whole number');
      }
      options.hops = parsed;
    } else if (argument === '--snapshot' || argument.startsWith('--snapshot=')) {
      const value = argument.startsWith('--snapshot=') ? argument.slice('--snapshot='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--snapshot requires a file');
      options.snapshot = value;
    } else if (argument === '--against' || argument.startsWith('--against=')) {
      const value = argument.startsWith('--against=') ? argument.slice('--against='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--against requires a snapshot file');
      options.against = value;
    } else if (argument === '--export-edges' || argument.startsWith('--export-edges=')) {
      const value = argument.startsWith('--export-edges=') ? argument.slice('--export-edges='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--export-edges requires a file');
      options.exportEdges = value;
    } else if (argument === '--fail-on' || argument.startsWith('--fail-on=')) {
      const value = argument.startsWith('--fail-on=') ? argument.slice('--fail-on='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--fail-on requires a finding family or kind');
      options.failOn.push(value);
    } else if (argument === '--allow-skipped') {
      options.allowSkipped = true;
    } else if (argument === '--graph') {
      options.graph = true;
    } else if (argument === '--json') {
      options.json = true;
    } else if (argument === '--time-budget' || argument.startsWith('--time-budget=')) {
      const value = argument.startsWith('--time-budget=') ? argument.slice('--time-budget='.length) : argv[++index];
      const parsed = /^[0-9]+$/.test(value ?? '') ? Number(value) : Number.NaN;
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new UsageError('--time-budget requires a whole number of seconds of at least 1');
      }
      options.timeBudget = parsed;
    } else if (argument === '--symbol') {
      options.symbol = true;
    } else if (argument === '--literal') {
      options.literal = true;
    } else if (argument === '--mermaid') {
      options.mermaid = true;
    } else if (argument === '--html' || argument.startsWith('--html=')) {
      const value = argument.startsWith('--html=') ? argument.slice('--html='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--html requires a file');
      options.html = value;
    } else if (argument === '--from-handler' || argument.startsWith('--from-handler=')) {
      const value = argument.startsWith('--from-handler=') ? argument.slice('--from-handler='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--from-handler requires a selector');
      const { parseHandlerSelector } = await import('../lib/trace.js');
      const parsedSelector = parseHandlerSelector(value);
      if (parsedSelector.error) throw new UsageError(parsedSelector.error);
      options.fromHandler = value;
    } else if (argument === '--from-component' || argument.startsWith('--from-component=')) {
      const value = argument.startsWith('--from-component=') ? argument.slice('--from-component='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--from-component requires a component name');
      options.fromComponent = value;
    } else if (argument === '--entry' || argument.startsWith('--entry=')) {
      const value = argument.startsWith('--entry=') ? argument.slice('--entry='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--entry requires an entry id, trigger or handler');
      options.entry = value;
    } else if (argument === '--file' || argument.startsWith('--file=')) {
      const value = argument.startsWith('--file=') ? argument.slice('--file='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--file requires a path substring');
      options.file = value;
    } else if (argument === '--max-nodes' || argument.startsWith('--max-nodes=')) {
      const value = argument.startsWith('--max-nodes=') ? argument.slice('--max-nodes='.length) : argv[++index];
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new UsageError('--max-nodes requires a positive whole number');
      }
      options.maxNodes = parsed;
    } else if (argument === '--depth' || argument.startsWith('--depth=')) {
      const value = argument.startsWith('--depth=') ? argument.slice('--depth='.length) : argv[++index];
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new UsageError('--depth requires a positive whole number');
      }
      options.depth = parsed;
    } else if (argument === '--area' || argument.startsWith('--area=')) {
      const value = argument.startsWith('--area=') ? argument.slice('--area='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--area requires a file');
      options.area = value;
    } else if (argument === '--starts' || argument.startsWith('--starts=')) {
      const value = argument.startsWith('--starts=') ? argument.slice('--starts='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--starts requires a file');
      options.starts = value;
    } else if (argument === '--start-match' || argument.startsWith('--start-match=')) {
      const value = argument.startsWith('--start-match=') ? argument.slice('--start-match='.length) : argv[++index];
      if (value !== 'first' && value !== 'all') throw new UsageError('--start-match takes first or all');
      options.startMatch = value;
    } else if (argument === '--areas' || argument.startsWith('--areas=')) {
      const value = argument.startsWith('--areas=') ? argument.slice('--areas='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--areas requires a file');
      options.areas = value;
    } else if (argument === '--md' || argument.startsWith('--md=')) {
      const value = argument.startsWith('--md=') ? argument.slice('--md='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--md requires a file');
      options.md = value;
    } else if (argument === '--packets' || argument.startsWith('--packets=')) {
      const value = argument.startsWith('--packets=') ? argument.slice('--packets='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--packets requires a directory');
      options.packets = value;
    } else if (argument === '--seed' || argument.startsWith('--seed=')) {
      const value = argument.startsWith('--seed=') ? argument.slice('--seed='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--seed requires a seed key');
      options.seedKeys.push(value);
    } else if (argument === '--max-level' || argument.startsWith('--max-level=')) {
      const value = argument.startsWith('--max-level=') ? argument.slice('--max-level='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--max-level requires a level');
      options.maxLevel = value;
    } else if (argument === '--view' || argument.startsWith('--view=')) {
      const value = argument.startsWith('--view=') ? argument.slice('--view='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--view takes dependency or source-flow');
      options.view = value;
    } else if (argument === '--out' || argument.startsWith('--out=')) {
      const value = argument.startsWith('--out=') ? argument.slice('--out='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--out requires a path');
      options.out = value;
    } else if (argument === '--golden' || argument.startsWith('--golden=')) {
      const value = argument.startsWith('--golden=') ? argument.slice('--golden='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--golden requires a directory');
      options.golden = value;
    } else if (argument === '--verdicts' || argument.startsWith('--verdicts=')) {
      const value = argument.startsWith('--verdicts=') ? argument.slice('--verdicts='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) throw new UsageError('--verdicts requires a directory');
      options.verdicts = value;
    } else if (argument === '--runtime' || argument.startsWith('--runtime=')) {
      const value = argument.startsWith('--runtime=') ? argument.slice('--runtime='.length) : argv[++index];
      if (value === undefined || value.startsWith('-')) {
        throw new UsageError('--runtime requires a coverage artifact or manifest');
      }
      options.runtime = value;
    } else if (argument === '--revs' || argument.startsWith('--revs=')) {
      // A missing value is refused with the same message as a malformed one, after parsing.
      let value = argument.startsWith('--revs=') ? argument.slice('--revs='.length) : argv[index + 1];
      if (argument === '--revs' && (value === undefined || value.startsWith('-'))) value = '';
      else if (argument === '--revs') index += 1;
      options.revs = value;
    } else if (argument === '--repo' || argument === '--config') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('-')) {
        throw new UsageError(`${argument} requires a value`);
      }
      index += 1;
      if (argument === '--repo') options.repo = value;
      else options.config = value;
    } else if (argument.startsWith('--repo=')) {
      options.repo = argument.slice('--repo='.length);
    } else if (argument.startsWith('--config=')) {
      options.config = argument.slice('--config='.length);
    } else if (argument.startsWith('-')) {
      throw new UsageError(`unknown option "${argument}"`);
    } else {
      positional.push(argument);
    }
  }
  options.command = positional[0];
  if (
    options.command === 'trace' ||
    options.command === 'routes-of' ||
    options.command === 'span' ||
    options.command === 'chains' ||
    options.command === 'surface' ||
    options.command === 'skeleton'
  ) {
    if (positional.length > 2) throw new UsageError(`unexpected argument "${positional[2]}"`);
    options.start = positional[1];
  } else if (positional.length > 1) {
    throw new UsageError(`unexpected argument "${positional[1]}"`);
  }
  return options;
}

/**
 * One extractor module per repository kind. Statically imported, never resolved from
 * disk at run time: a single-file build has no `lib/` beside the executable.
 */
const EXTRACTORS = {
  backend: () => import('../lib/extract/backend.js'),
  contracts: () => import('../lib/extract/backend.js'),
  mobile: () => import('../lib/extract/mobile.js'),
  playwright: () => import('../lib/extract/playwright.js'),
  web: () => import('../lib/extract/web.js'),
  'email-templates': () => import('../lib/extract/email-templates.js'),
};

async function loadExtractor(repo) {
  const load = Object.hasOwn(EXTRACTORS, repo.kind) ? EXTRACTORS[repo.kind] : undefined;
  const module = load ? await load() : undefined;
  if (!module || typeof module.extract !== 'function') {
    throw new Error(
      `no extractor for kind "${repo.kind}" (repo "${repo.id}"): expected one of ${Object.keys(EXTRACTORS).join(', ')}`,
    );
  }
  return module.extract;
}

/**
 * The per-slice check, both halves reused rather than re-derived: the project-scoped
 * `tsc` the touched area's own `tsconfig.json` names, and `affected` itself called with
 * the slice's own changed files. Either half being unavailable — no facts extracted yet,
 * no compiler in the checkout — is recorded as a skip carrying its reason, never as a pass.
 */
function sliceCheck(config, options, source) {
  const { createSliceCheck, tscRunner } = splitModule;
  const reasons = {};
  let affectedFor = null;
  try {
    const factSets = loadFactSets(config);
    const { affected, allRouteKeys, attributeChanges } = affectedModule;
    const keys = allRouteKeys(factSets);
    affectedFor = (paths) => affected(factSets, {
      area: null,
      universeSource: 'all-routes',
      keys,
      changed: attributeChanges(paths, config.repos, { root: source.root }),
      aliases: config.aliases,
      repos: config.repos,
      // A slice is a handful of files: the share brake is about a whole diff, and firing
      // it here would report "run everything" for every small, correctly-scoped slice.
      maxShare: 1,
      traceOptions: {
        depth: options.depth,
        maxNodes: options.maxNodes,
        aliases: config.aliases,
        sinks: config.sinks,
        repos: config.repos,
      },
    });
  } catch (error) {
    reasons.specs = `affected unavailable (${error.message.split('\n')[0]})`;
  }
  return createSliceCheck({
    root: source.root,
    prefix: affectedModule.gitDiffPrefix(source.root) ?? '',
    runTsc: tscRunner(source.root),
    affectedFor,
    reasons,
  });
}

/**
 * `split` reads its diff where `affected` reads its own and proposes commits inside that
 * checkout. Every mutating git command lives in the script it writes, never here, and the
 * script's default target is outside every configured checkout, the boundary `scaffold`
 * and `cases` already hold for their own output.
 */
/** The commands whose answer rests on walks, and so can be held to a complete one. */
function takesRequireComplete(options) {
  switch (options.command) {
    case 'trace':
    case 'span':
    case 'chains':
    case 'check':
    case 'affected':
    case 'readiness':
    case 'scope':
    case 'surface':
    case 'skeleton':
      return true;
    case 'cover':
      return Boolean(options.packets);
    case 'join':
      return Boolean(options.against);
    default:
      return false;
  }
}

/** The walk label `--require-complete` names: the verb and the route key. */
function walkLabel(verb) {
  return (status, sets, start) =>
    `${verb} ${typeof start === 'string' ? start : status.scope && status.scope.start ? status.scope.start.ref : '-'}`;
}

/**
 * After a verb wrote its normal output: under `--require-complete`, one stderr line per
 * reason of each stopped walk it read, and exit 4 in place of every other non-zero code
 * but a usage error.
 */
function requireCompleteExit(options, code, walks, { traversalOnly = false } = {}) {
  if (!options.requireComplete || code === 2) return code;
  const lines = requireCompleteFailures(walks, { traversalOnly });
  for (const line of lines) process.stderr.write(`${line}\n`);
  return lines.length > 0 ? 4 : code;
}

async function runSplit(config, options) {
  const { assertOutsideRepos, changedStats, renderSplit, split } = splitModule;
  const source = diffSourceRepo(config, options.repo);
  if (!source) throw new Error('no repository configured to read a diff from');
  const files = changedStats(source.root, { diff: options.diff, staged: options.staged });
  if (files === null) {
    throw new Error(`cannot read a diff in ${source.id}: not a git repository, or git is unavailable`);
  }
  const target = assertOutsideRepos(
    resolve(options.out || joinPath(config.out, 'split', 'commit-slices.sh')),
    config.repos.map((repo) => repo.root),
  );
  const check = options.check === false ? null : sliceCheck(config, options, source);
  const result = split({
    files,
    maxSpecs: options.maxSpecs,
    maxLines: options.maxLines,
    check,
    repo: source.id,
    // The script stages the paths git names, and git names them from the top of the checkout.
    repoRoot: splitModule.pathBase(source.root),
    ticketPrefix: config.split ? config.split.ticketPrefix : null,
  });

  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, result.script);
  if (options.json) {
    log(JSON.stringify(result, null, 2));
    return result.exit;
  }
  log(renderSplit(result));
  log(`  -> ${display(target)} — nothing has run: read it, then run it yourself`);
  return result.exit;
}

function resolveBaselinePath(area, value) {
  return value ? resolve(value) : joinPath(dirname(area.file), `${area.name}.baseline.json`);
}

function readBaseline(target) {
  if (!existsSync(target)) return { baseline: null, error: null };
  try {
    return { baseline: JSON.parse(readFileSync(target, 'utf8')), error: null };
  } catch (error) {
    return { baseline: null, error: error.message };
  }
}

/**
 * The gate. A compare run reads the committed baseline beside the area file and never
 * writes one; `--write-baseline` writes one and never compares. Both refuse facts behind
 * the repository HEAD, so a baseline is never authored from a snapshot that could not be
 * trusted for a compare.
 */
// One answer cache and one set of roots that refused a batch for each out directory and binary
// of this invocation, so every wrapper a verb builds shares them. The cache is written once,
// after the verb.
const scoutShared = new Map();

function scoutSharedFor(config) {
  const bin = config.scout ? config.scout.bin : undefined;
  const key = JSON.stringify([resolve(config.out || 'out'), bin ?? null]);
  if (!scoutShared.has(key)) {
    scoutShared.set(key, { store: scoutCacheModule.createScoutCache({ outDir: config.out, bin }), batchRefusals: new Set() });
  }
  return scoutShared.get(key);
}

function persistScoutStores() {
  for (const { store } of scoutShared.values()) store.persist();
}

/** The scout wrapper for this invocation, with the configured concurrency limit and answer cache. */
function createScoutFor(config, extras = {}) {
  const { createScout } = scoutModule;
  return createScout({
    bin: config.scout ? config.scout.bin : undefined,
    concurrency: config.scout ? config.scout.concurrency : undefined,
    outDir: config.out,
    repos: config.repos,
    ...scoutSharedFor(config),
    ...extras,
  });
}

async function runCheck(config, options) {
  const area = resolveAreaFile(options.area);
  const factSets = loadFactSets(config);
  const { check, renderCheck } = checkModule;
  const { readAreaKeys } = coverModule;
  const { trace } = traceModule;
  const scout = createScoutFor(config);
  const keys = readAreaKeys(readFileSync(area.file, 'utf8'));
  // The walk counter is made inside each pass: a counter shared by the passes would also
  // count the walks of the passes whose answer is thrown away.
  let counts = null;
  let walks = [];
  const finish = (code) => {
    const notice = noticeLine('check', counts);
    if (notice) warn(notice);
    if (report && report.reason === checkModule.BASELINE_WITHOUT_BOUNDARY) {
      warn(
        `flowtrace: check: the baseline at ${display(baselinePath)} was written before route walk boundaries; ` +
          `run flowtrace check --area ${area.name} --write-baseline`,
      );
    }
    return requireCompleteExit(options, code, walks);
  };
  const checkPass = (lookups, mode) => {
    const counted = countWalks(trace, walkLabel('check'));
    const passReport = check(factSets, {
      area: area.name,
      keys,
      aliases: config.aliases,
      traceOptions: {
        depth: options.depth,
        maxNodes: options.maxNodes,
        aliases: config.aliases,
        sinks: config.sinks,
        repos: config.repos,
        outbound: lookups.outbound,
      },
      trace: counted,
      repos: config.repos,
      ...mode,
    });
    return { passReport, passCounts: counted.counts, passWalks: counted.walks };
  };
  const baselinePath = resolveBaselinePath(area, options.baseline);

  let report;
  if (!options.writeBaseline) {
    const { baseline, error } = readBaseline(baselinePath);
    if (error) {
      report = {
        area: area.name,
        mode: 'compare',
        exit: 4,
        stale: [`flowtrace: baseline at ${display(baselinePath)} is not valid JSON (${error})`],
        regressions: [],
        dropped: [],
      };
    } else {
      ({ passReport: report, passCounts: counts, passWalks: walks } = await scout.passes((lookups) => checkPass(lookups, { baseline })));
    }
  }
  if (options.writeBaseline) {
    ({ passReport: report, passCounts: counts, passWalks: walks } = await scout.passes((lookups) => checkPass(lookups, { writeBaseline: true })));
    // A baseline held to a complete walk is never written over a stopped one.
    if (report.exit === 0 && options.requireComplete && requireCompleteFailures(walks).length > 0) {
      report.baselineRefused = true;
    }
    if (report.exit === 0 && !report.baselineRefused) writeJson(baselinePath, report.baseline);
  }

  if (options.json) {
    log(JSON.stringify(report, null, 2));
    return finish(report.exit);
  }
  log(renderCheck(report));
  if (options.writeBaseline && report.exit === 0 && !report.baselineRefused) log(`baseline -> ${display(baselinePath)}`);
  return finish(report.exit);
}

/**
 * Calibration reads two directories and nothing else — no configuration, no facts: the
 * golden set and a reader's verdicts. A verdict file may be the reader's own document or
 * a golden-style one carrying the reader's document under `verdict`; the golden id is the
 * file name either way.
 */
async function runCalibrate(options) {
  const { calibrate, loadGolden } = calibrateModule;
  const { readVerdicts } = packetsModule;
  const goldenDir = resolve(options.golden);
  const verdictsDir = resolve(options.verdicts);
  const golden = loadGolden(goldenDir);
  if (!existsSync(verdictsDir)) throw new Error(`no verdicts directory at ${display(verdictsDir)}`);
  const verdicts = readVerdicts(verdictsDir).map(({ file, doc }) => ({
    id: basename(file, '.verdict.json'),
    verdict: doc && doc.verdict && typeof doc.verdict === 'object' ? doc.verdict : doc,
  }));
  const result = calibrate(verdicts, { golden });
  const exitCode = result.disagreed.length === 0 ? 0 : 1;
  if (options.json) {
    log(JSON.stringify(result, null, 2));
    return exitCode;
  }
  log(`calibrate ${plural(golden.length, 'golden packet')}: ${result.agreed.length} agreed, ${plural(result.disagreed.length, 'disagreement')}`);
  for (const item of result.disagreed) {
    log(`  ${item.id} ${item.seed ? `#${item.seed}` : '-'} expected ${item.expected} got ${item.got}${item.rule ? ` — ${item.rule}` : ''}`);
  }
  return exitCode;
}

async function runExtract(config, repoFilter) {
  const repos = repoFilter ? config.repos.filter((repo) => repo.id === repoFilter) : config.repos;
  if (repos.length === 0) {
    throw new Error(`no repo with id "${repoFilter}" in ${display(config.file)}`);
  }
  await extractRunModule.runExtraction(config, repos, {
    loadExtractor,
    log,
    warn,
    display,
    writeJson,
    generatedFrom: `flowtrace ${version()}`,
    controlEvidence: (repo) => (CONTROL_EVIDENCE_KINDS.has(repo.kind) ? CONTROL_EVIDENCE_VERSION : undefined),
  });
}

function loadFactSets(config) {
  const factsDir = joinPath(config.out, 'facts');
  const files = existsSync(factsDir)
    ? readdirSync(factsDir).filter((name) => name.endsWith('.json')).sort()
    : [];
  if (files.length === 0) {
    throw new Error(`no fact files in ${display(factsDir)} — run "flowtrace extract" first`);
  }
  return files.map((name) => {
    const target = joinPath(factsDir, name);
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(target, 'utf8'));
    } catch (error) {
      throw new Error(`${display(target)}: not valid JSON (${error.message})`);
    }
    return {
      repo: parsed.repo ?? basename(name, '.json'),
      kind: parsed.kind,
      facts: Array.isArray(parsed.facts) ? parsed.facts : [],
      headSha: parsed.headSha,
      dirty: parsed.dirty,
      dirtyDigest: parsed.dirtyDigest,
      dirtyScope: parsed.dirtyScope,
      generatedAt: parsed.generatedAt,
      fileCount: parsed.fileCount,
      generatedFrom: parsed.generatedFrom,
      provider: parsed.provider,
      titles: parsed.titles,
      controlEvidence: parsed.controlEvidence,
    };
  });
}

/**
 * Mark every hop of a finished walk that sits at a `repo:file:line` where some fact set
 * carries an externally supplied fact, so the tree, `--json` and `--graph` can say so.
 * The walk itself is untouched: this is a statement about the fact file's contents at
 * that location, which is exactly what a reader can go and check.
 */
function markProviderHops(result, factSets) {
  const locations = externalLocations(factSets);
  if (locations.size === 0 || !result || !result.root) return;
  const seen = new Set();
  const visit = (node) => {
    if (!node || seen.has(node)) return;
    seen.add(node);
    if (node.file && locations.has(`${node.repo}|${node.file}|${node.line}`)) node.provider = true;
    for (const child of node.children || []) visit(child);
  };
  visit(result.root);
  for (const node of result.nodes || []) visit(node);
}

/** One `warn()` per repo `staleFactsWarnings` finds stale — stderr only, always silent on fresh or legacy facts. */
function warnStaleFacts(factSets, repos) {
  for (const entry of staleFactsWarnings(factSets, repos)) warn(entry.message);
}

function toolIdentity() {
  return { name: 'flowtrace-cli', version: version() };
}

async function runJoin(config, options = {}) {
  const factSets = loadFactSets(config);
  if (options.against) return runJoinAgainst(config, options, factSets);
  const { join } = joinModule;
  const flow = join(factSets, { aliases: config.aliases });
  const target = joinPath(config.out, 'flow.json');
  writeJson(target, flow);
  const edges = Array.isArray(flow?.edges) ? flow.edges.length : 0;
  log(`join ${plural(factSets.length, 'fact set')}: ${plural(edges, 'edge')} -> ${display(target)}`);
  if (options.snapshot) {
    const snapshotTarget = resolve(options.snapshot);
    writeJson(snapshotTarget, joinDriftModule.snapshotOf(factSets, { tool: toolIdentity(), config }));
    log(`snapshot ${plural(factSets.length, 'fact set')} -> ${display(snapshotTarget)}`);
  }
  if (options.exportEdges) {
    const exportTarget = resolve(options.exportEdges);
    const exported = joinExportModule.exportEdges(flow, factSets, { tool: toolIdentity(), config });
    writeJson(exportTarget, exported);
    log(`export ${plural(exported.edges.length, 'joined edge')} -> ${display(exportTarget)}`);
  }
  return 0;
}

/**
 * Compare a snapshot with the current facts. Writes nothing: a comparison is a reading
 * of two states, not a step of the pipeline. A snapshot that cannot be read, is of
 * another version or fails its own digest is refused whole with exit 4 — never a
 * comparison against part of it. Under --fail-on, a route the walk skipped (its seed
 * walk truncated at the seed cap) fails the gate on exit 5 unless --allow-skipped is
 * given, since a clean report about a boundary never compared is not honest.
 */
async function runJoinAgainst(config, options, factSets) {
  const { readSnapshot, driftOf, renderDrift, parseFailOn, failingFindings, SnapshotError } = joinDriftModule;
  let failOn;
  try {
    failOn = parseFailOn(options.failOn);
  } catch (error) {
    return usage(error.message);
  }
  warnStaleFacts(factSets, config.repos);
  const counted = countWalks(traceModule.trace);
  const snapshotWalks = countWalks(counted, walkLabel('join --against snapshot'));
  const currentWalks = countWalks(counted, walkLabel('join --against current'));
  const finish = (code) => {
    const notice = noticeLine('join --against', counted.counts);
    if (notice) warn(notice);
    if (!options.requireComplete || code === 2) return code;
    // The snapshot side trails the code by design, so only its traversal is judged.
    const lines = [
      ...requireCompleteFailures(snapshotWalks.walks, { traversalOnly: true }),
      ...requireCompleteFailures(currentWalks.walks),
    ];
    for (const line of lines) process.stderr.write(`${line}\n`);
    return lines.length > 0 ? 4 : code;
  };
  const source = resolve(options.against);
  let snapshot;
  try {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(source, 'utf8'));
    } catch (error) {
      throw new SnapshotError(`${display(source)}: cannot be read (${error.message})`);
    }
    snapshot = readSnapshot(parsed, display(source));
  } catch (error) {
    if (!(error instanceof SnapshotError)) throw error;
    process.stderr.write(`flowtrace: ${error.message}\n`);
    return finish(4);
  }
  const report = driftOf(
    snapshot,
    { tool: toolIdentity(), factSets },
    {
      aliases: config.aliases,
      sinks: config.sinks,
      depth: options.depth,
      maxNodes: options.maxNodes,
      repos: config.repos,
      traceSnapshot: snapshotWalks,
      traceCurrent: currentWalks,
    },
  );
  if (options.json) log(JSON.stringify(report, null, 2));
  else log(renderDrift(report, { snapshotName: display(source) }));
  // A route the walk could not finish comparing is a boundary `--fail-on` never got to
  // look at; reporting "no drift" about it would be a lie, so a non-empty `skipped` fails
  // the gate on a rung of its own — ahead of the ordinary finding check below — unless the
  // caller opts out with --allow-skipped, which restores exit-by-finding exactly.
  if (options.failOn.length > 0 && !options.allowSkipped && report.skipped.length > 0) {
    for (const entry of report.skipped) {
      const route = entry.routeBefore ? `${entry.routeBefore} → ${entry.route}` : entry.route;
      warn(`flowtrace: skipped ${route}: ${entry.reason}`);
    }
    warn(
      `flowtrace: ${plural(report.skipped.length, 'route')} skipped and never compared; ` +
        're-run with --allow-skipped to gate on findings alone',
    );
    return finish(5);
  }
  const failing = failingFindings(report, failOn);
  if (failing.length > 0) {
    warn(`flowtrace: ${plural(failing.length, 'finding')} selected by --fail-on`);
    return finish(1);
  }
  return finish(0);
}

function loadFlow(config) {
  const target = joinPath(config.out, 'flow.json');
  if (!existsSync(target)) {
    throw new Error(`no flow at ${display(target)} — run "flowtrace join" first`);
  }
  return JSON.parse(readFileSync(target, 'utf8'));
}

async function runRender(config) {
  const flow = loadFlow(config);
  const { renderReport, renderMermaid } = renderModule;

  const generated = `flowtrace ${version()} · ${new Date().toISOString()}`;
  const reportTarget = joinPath(config.out, 'report.md');
  // The fact sets are read again here, not taken from the flow: who wrote each fact is
  // stated in the fact file, and the report counts from that rather than from a summary.
  const producers = producerSummary(loadFactSets(config));
  writeFileSync(reportTarget, `${renderReport(flow, { generated, producers })}\n`);

  const flowsDir = joinPath(config.out, 'flows');
  mkdirSync(flowsDir, { recursive: true });
  const routeKeys = [...new Set(flow.edges.filter((edge) => edge.kind === 'calls').map((edge) => edge.key))];
  const taken = new Set();
  for (const key of routeKeys) {
    const body = [`# ${key}`, '', '```mermaid', renderMermaid(flow, { endpoint: key }), '```', ''].join('\n');
    writeFileSync(joinPath(flowsDir, `${routeSlugFor(key, taken)}.md`), body);
  }
  log(
    `render ${plural(routeKeys.length, 'flow')} -> ${display(flowsDir)}, report -> ${display(reportTarget)}`,
  );
}

function traceNodeFields(node) {
  const record = {
    repo: node.repo,
    kind: node.kind,
    ref: node.ref,
    file: node.file ?? null,
    line: node.line ?? null,
    via: node.via,
    hops: node.hops,
  };
  for (const field of [
    'sink',
    'unresolved',
    'candidates',
    'cycle',
    'leaf',
    'graph',
    'dropped',
    'caller',
    'branchKind',
    'primary',
    'collapsed',
    'responseKind',
    'access',
    'accessGuess',
    'accessUnknown',
    'infra',
    'text',
    'class',
    'method',
    'workType',
    'bindings',
    'match',
    'fqn',
    'fqns',
    'queue',
    'contract',
    'derivedName',
    'crossRepo',
    'homeRepo',
    'selfCall',
    'attach',
    'event',
    'entry',
    'site',
    'endLine',
    'methods',
    'methodDepth',
    'provider',
    'url',
    'pagePath',
    'inferred',
    'mountPrefix',
    'mount',
    'segment',
    'source',
    'entryFile',
    'entryLine',
    'composition',
    'step',
    'rejectForm',
    'statusReason',
    'statusVia',
    'pages',
    'pageGap',
    'holder',
    'inline',
    'conditional',
    'keyed',
    'queueRule',
    'upstream',
    'downstream',
  ]) {
    if (node[field] !== undefined) record[field] = node[field];
  }
  // Only an arrow site carries a column, the one place where two handlers share a line.
  if ((node.inline || node.holder === 'arrow') && Number.isInteger(node.column)) record.column = node.column;
  // A route summary's counts are only as complete as the nested walk that made them.
  const summaryWalk = node.summary ? walkMark(node.summary.walk) : null;
  if (summaryWalk) record.summaryWalk = summaryWalk;
  return record;
}

/** The source-flow projection prints no route summary, so its nodes carry no summary mark. */
function sourceFlowNodeFields(node) {
  const { summaryWalk, ...record } = traceNodeFields(node);
  return record;
}

function traceNode(node) {
  return { id: node.id, ...traceNodeFields(node) };
}

/**
 * `span --from-component --json` — the same entries, arms and unresolved reasons the page
 * prints, without the per-route `span()` models: a route's own behaviour belongs to that
 * route's page. This view exists so two runs can be compared on identity rather than on
 * rendered HTML, and so an entry can be named by id instead of by its line number.
 */
function componentSpanJson(model) {
  return {
    schemaVersion: 1,
    component: model.component,
    status: model.status,
    header: model.header,
    entries: model.entries,
    selectedEntry: model.selectedEntry,
    orphans: model.orphans,
    routes: model.routes.map((entry) => ({ key: entry.key, arms: entry.arms, status: entry.model.status })),
    unresolved: model.unresolved,
    limits: model.limits,
  };
}

/**
 * The whole bounded walk, one full record per node, so `nodes` and `edges` are the lists
 * `stats` counts. A consumer rebuilds the DAG from them; a folded `{ id, ref }` stub would
 * leave the subtree it stands for to be found by id, and a repeated subtree would go
 * missing from the counts a consumer can make. Folding stays a reading aid of the tree,
 * `--mermaid` and `--html`.
 */
function wholeWalkGraph(result, foldedGraph, nodeFields = traceNodeFields) {
  return foldedGraph(result, { fold: false, nodeFields });
}

function traceResult(result, foldedGraph, sourceFlow = null, view = 'dependency') {
  const nodeFields = view === 'source-flow' ? sourceFlowNodeFields : traceNodeFields;
  const graph = wholeWalkGraph(result, foldedGraph, nodeFields);
  // A gate belongs to the hop, so the node of a gated hop carries it.
  const gated = result.callerGates instanceof Map ? result.callerGates : new Map();
  const nodes = graph.nodes.map((node) => (gated.has(node.id) ? { ...node, callerGates: gated.get(node.id) } : node));
  return {
    schemaVersion: 1,
    view,
    root: traceNode(result.root),
    nodes,
    edges: graph.edges,
    sinks: result.sinks.map(traceNode),
    branches: result.branches.map(traceNode),
    seeds: result.seeds,
    seedsTruncated: result.seedsTruncated,
    ...(result.callerCases ? { callerCases: result.callerCases } : {}),
    stats: result.stats,
    ...(sourceFlow ? { sourceFlow } : {}),
    ...(result.status ? { status: result.status } : {}),
  };
}

async function runTrace(config, options) {
  const view = options.view === undefined ? 'dependency' : options.view;
  if (view !== 'dependency' && view !== 'source-flow') {
    process.stderr.write('flowtrace: --view takes dependency or source-flow\n');
    return 2;
  }
  if (view === 'source-flow' && (options.graph || options.mermaid)) {
    process.stderr.write('flowtrace: --view source-flow cannot combine with --graph or --mermaid\n');
    return 2;
  }
  if ((options.html || options.mermaid) && options.json) {
    process.stderr.write('flowtrace: --html and --mermaid cannot combine with --json\n');
    return 2;
  }
  if (options.coverOverlay && !options.mermaid && !options.html) {
    process.stderr.write('flowtrace: --cover-overlay requires --mermaid or --html\n');
    return 2;
  }
  if (options.specs !== undefined && !options.coverOverlay) {
    process.stderr.write('flowtrace: --specs requires --cover-overlay\n');
    return 2;
  }
  const factSets = loadFactSets(config);
  const facts = factState(factSets, config.repos);
  for (const warning of facts.warnings) warn(warning.message);
  const { trace, resolveStart } = traceModule;
  const { renderTree, colorEnabled, foldedGraph } = renderTreeModule;
  const scout = createScoutFor(config);
  // A failed walk writes its ordinary output first, then the reasons, then exit 4. A start
  // or usage failure keeps exit 2, which wins over 4.
  const finish = (walked, label = null) => {
    if (!options.requireComplete || !walked.status || !walkFails(walked.status)) return 0;
    for (const line of requireCompleteLines(walked.status, label)) process.stderr.write(`${line}\n`);
    return 4;
  };

  const startEntries = options.starts
    ? traceStartsModule.parseStartsFile(readFileSync(options.starts, 'utf8'))
    : null;
  const areaKeys = options.area
    ? readFileSync(options.area, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
    : null;
  const resolved = areaKeys || startEntries
    ? null
    : resolveStart(factSets, options.start, { repo: options.repo, repos: config.repos, strictComponentNames: true });
  if (resolved && (resolved.candidates || resolved.error)) {
    return reportLookupFailure(options, lookupFailure(options.start, resolved));
  }
  const inventory = !areaKeys && !startEntries && !options.expand && traceStartsModule.INVENTORY_KINDS.has(resolved.node.kind);
  // The batch reads the facts for its index once, outside the passes: a later pass walks
  // again but never needs another index.
  const startsIndex = startEntries ? traceModule.buildTraceIndex(factSets) : null;

  const outcome = await scout.passes((lookups) => {
    const shared = {
      depth: options.depth,
      maxNodes: options.maxNodes,
      graph: options.graph,
      repo: options.repo,
      unscoped: options.unscoped,
      aliases: config.aliases,
      sinks: config.sinks,
      consumerEntryMethods: config.workerPatterns.consumerEntryMethods,
      repos: config.repos,
      outbound: lookups.outbound,
      recordCalls: view === 'source-flow',
      callerGates: view === 'dependency',
      freshness: { value: facts.value, sets: facts.sets },
    };
    if (startEntries) {
      return {
        starts: traceStartsModule.traceStarts(factSets, startEntries, {
          shared,
          seeds: options.seeds,
          expand: options.expand,
          startMatch: options.startMatch ?? null,
          pagesOf: (node, index) => componentPagesModule.pagesOf(factSets, node, { index, repos: config.repos }),
          buildIndex: () => startsIndex,
        }),
      };
    }
    if (areaKeys) {
      const walks = [];
      const area = areaKeys.map((key) => {
        const walked = trace(factSets, key, { ...shared, seeds: true });
        walks.push({ key, walked });
        if (walked.candidates) return { key, error: 'ambiguous start', reason: 'ambiguous', candidates: walked.candidates };
        if (walked.error) return { key, error: walked.error, reason: walked.reason, ...(walked.frontier ? { frontier: walked.frontier } : {}) };
        markProviderHops(walked, factSets);
        const sourceFlow = view === 'source-flow' ? sourceFlowOf(walked, { factSets }) : null;
        return { key, ...traceResult(walked, foldedGraph, sourceFlow, view) };
      });
      return { area, walks };
    }
    // The pages of a start named by its component; a URL start already states its page.
    const pages =
      options.fromHandler || resolved.node.mount
        ? null
        : componentPagesModule.pagesOf(factSets, resolved.node, { index: resolved.index, repos: config.repos });
    const walked = trace(factSets, options.start, {
      ...shared,
      index: resolved.index,
      startNode: resolved.node,
      seeds: options.seeds,
      inventory,
      fromHandler: options.fromHandler,
      mobileEntries: !options.fromHandler,
      pages,
    });
    markProviderHops(walked, factSets);
    return { result: walked };
  });
  if (outcome.starts) {
    const records = outcome.starts.map(({ start, record, walked }) => {
      if (record) return record;
      markProviderHops(walked, factSets);
      const sourceFlow = view === 'source-flow' ? sourceFlowOf(walked, { factSets }) : null;
      return { start, ...traceResult(walked, foldedGraph, sourceFlow, view) };
    });
    log(JSON.stringify(records, null, 2));
    if (!options.requireComplete) return 0;
    const failed = outcome.starts.filter(({ walked }) => walked && walked.status && walkFails(walked.status));
    for (const { start, walked } of failed) {
      for (const line of requireCompleteLines(walked.status, start)) process.stderr.write(`${line}\n`);
    }
    if (outcome.starts.some(({ record }) => record && record.status === 'unresolved')) return 2;
    return failed.length > 0 ? 4 : 0;
  }
  if (outcome.area) {
    log(JSON.stringify(outcome.area, null, 2));
    if (!options.requireComplete) return 0;
    for (const { key, walked } of outcome.walks) {
      if (walked.status && walkFails(walked.status)) {
        for (const line of requireCompleteLines(walked.status, key)) process.stderr.write(`${line}\n`);
      }
    }
    if (outcome.walks.some(({ walked }) => walked.error || walked.candidates)) return 2;
    if (outcome.walks.some(({ walked }) => walked.status && walkFails(walked.status))) return 4;
    return 0;
  }
  const result = outcome.result;
  if (result.fromHandlerCandidates) {
    process.stderr.write(`flowtrace: "${options.fromHandler}" matches ${result.fromHandlerCandidates.length} handlers:\n`);
    for (const candidate of result.fromHandlerCandidates) process.stderr.write(`  ${candidate}\n`);
    return 2;
  }
  if (result.fromHandlerError) {
    process.stderr.write(`flowtrace: ${result.fromHandlerError}\n`);
    if (result.fromHandlerAvailable && result.fromHandlerAvailable.length > 0) {
      process.stderr.write('available handlers:\n');
      for (const handler of result.fromHandlerAvailable) process.stderr.write(`  ${handler}\n`);
    } else {
      process.stderr.write('no template handlers found in this walk\n');
    }
    return 2;
  }
  if (options.json) {
    const sourceFlow = view === 'source-flow' ? sourceFlowOf(result, { factSets }) : null;
    log(JSON.stringify(traceResult(result, foldedGraph, sourceFlow, view), null, 2));
    return finish(result);
  }
  if (options.html || options.mermaid) {
    const { buildCoverOverlay } = renderGraphModule;
    let coverOverlay = null;
    if (options.coverOverlay) {
      const specsText =
        options.specs === undefined
          ? ''
          : existsSync(options.specs)
            ? readFileSync(options.specs, 'utf8')
            : options.specs;
      coverOverlay = buildCoverOverlay(factSets, { specs: specsText, aliases: config.aliases });
      for (const token of coverOverlay.unmatchedSpecs) {
        process.stderr.write(`flowtrace: --specs "${token}" matches no spec in the facts\n`);
      }
    }
    if (options.mermaid) {
      const { renderMermaid } = renderGraphModule;
      const graph = foldedGraph(result, { fold: options.fold !== false, nodeFields: traceNodeFields });
      const stubs = graph.nodes.filter((node) => node.kind === undefined).length;
      log(renderMermaid(graph, { coverOverlay, status: result.status, foldStubs: stubs }));
    }
    if (options.html) {
      const { renderTreeHtml } = renderTreeHtmlModule;
      const target = resolve(options.html);
      mkdirSync(dirname(target), { recursive: true });
      const sourceFlow = view === 'source-flow' ? sourceFlowOf(result, { factSets }) : null;
      writeFileSync(
        target,
        renderTreeHtml(result, {
          title: `flowtrace: ${options.start}`,
          factSets,
          coverOverlay,
          expandInfra: options.expandInfra,
          fold: options.fold !== false,
          sourceFlow,
        }),
      );
      log(`html -> ${display(target)}`);
    }
    return finish(result);
  }
  if (options.graph) {
    const graph = wholeWalkGraph(result, foldedGraph);
    const edges = graph.edges.map((edge) => ({ from: edge.from, to: edge.to, via: edge.via }));
    log(
      JSON.stringify(
        {
          nodes: graph.nodes,
          edges,
          ...(result.status ? { status: result.status } : {}),
        },
        null,
        2,
      ),
    );
    return finish(result);
  }
  if (view === 'source-flow') {
    const sourceFlow = sourceFlowOf(result, { factSets });
    const lines = [
      ...renderTreeModule.statusHeaderLines(result.status),
      SOURCE_FLOW_LABEL,
      ...sourceFlowLines(sourceFlow, { expandInfra: options.expandInfra }).map((line) => line.text),
      '',
    ];
    if (options.seeds) {
      lines.push(renderTreeModule.renderSeeds(result, { color: colorEnabled() }));
      lines.push('');
    }
    lines.push(renderSourceFlowTrailer(sourceFlow));
    log(lines.join('\n'));
    return finish(result);
  }
  log(
    renderTree(result, {
      color: colorEnabled(),
      seeds: options.seeds,
      expandInfra: options.expandInfra,
      fold: options.fold !== false,
    }),
  );
  return finish(result);
}

/**
 * One failed start in the shape every output shares, so text, `--json` and `--html` state the
 * same reason: `no-declaration`, `missing-mount`, `unsupported-expression` or `ambiguous`, and
 * `not-a-route` for a `chains` key that names something other than a route.
 */
function lookupFailure(start, resolved) {
  if (resolved.candidates) {
    return {
      schemaVersion: 1,
      start,
      status: 'ambiguous',
      reason: 'ambiguous',
      message: `"${start}" matches ${resolved.candidates.length} starts`,
      candidates: resolved.candidates,
    };
  }
  return {
    schemaVersion: 1,
    start,
    status: 'unresolved',
    reason: resolved.reason || 'no-declaration',
    message: resolved.error,
    ...(resolved.frontier ? { frontier: resolved.frontier } : {}),
  };
}

function frontierLine(entry) {
  const where = entry.file ? `${entry.repo ? `${entry.repo} ` : ''}${entry.file}${entry.line ? `:${entry.line}` : ''}` : entry.route || '';
  if (entry.unsupported) {
    const detail = entry.pathText || entry.elementText;
    return `${where}  ${entry.unsupported}${detail ? ` (${detail})` : ''}${entry.context ? `  under ${entry.context}` : ''}`;
  }
  if (entry.root) return `${entry.repo} ${entry.route}  below ${entry.root}, which reads ${entry.reads}; unmatched prefix ${entry.unmatched}`;
  if (entry.excludedBy) return `${where}  excluded by a configured assumption`;
  return where;
}

/** A failed start never draws a tree: it prints its reason, and exits 2. */
function reportLookupFailure(options, failure) {
  if (options.json) log(JSON.stringify(failure, null, 2));
  if (failure.candidates) {
    process.stderr.write(`flowtrace: "${options.start}" matches ${failure.candidates.length} starts:\n`);
    for (const candidate of failure.candidates) process.stderr.write(`  ${candidate}\n`);
  } else {
    process.stderr.write(`flowtrace: ${failure.message}\n`);
    for (const entry of failure.frontier || []) process.stderr.write(`  ${frontierLine(entry)}\n`);
  }
  process.stderr.write(`reason: ${failure.reason}\n`);
  if (options.html) {
    const target = resolve(options.html);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(
      target,
      renderTreeHtmlModule.renderLookupFailureHtml(failure, {
        title: `flowtrace: ${options.start}`,
        lines: (failure.candidates || []).concat((failure.frontier || []).map(frontierLine)),
      }),
    );
    process.stderr.write(`html -> ${display(target)}\n`);
  }
  return 2;
}

async function runRoutesOf(config, options) {
  const factSets = loadFactSets(config);
  warnStaleFacts(factSets, config.repos);
  const mode = options.symbol ? 'symbol' : options.literal ? 'literal' : undefined;
  const report = routesOfModule.routesOf(factSets, options.start, {
    mode,
    repo: options.repo,
    maxNodes: options.maxNodes,
    aliases: config.aliases,
    sinks: config.sinks,
    consumerEntryMethods: config.workerPatterns.consumerEntryMethods,
    repos: config.repos,
    timeBudget: createTimeBudget(options.timeBudget ?? DEFAULT_TIME_BUDGET_SECONDS),
  });
  const exitCode =
    report.verdict === 'incomplete'
      ? 4
      : report.verdict === 'unresolved' || report.verdict === 'ambiguous'
        ? 2
        : 0;
  if (options.json) {
    log(JSON.stringify(report, null, 2));
  } else {
    const output = routesOfModule.renderRoutesOf(report);
    if (exitCode === 0) log(output);
    else process.stderr.write(`flowtrace: ${output}\n`);
  }
  return exitCode;
}

/**
 * Every chain from a screen to one route. A key that is not exactly one route is refused the
 * way a trace start is, before any walk, so its exit 2 always wins over `--require-complete`.
 */
async function runChains(config, options) {
  const factSets = loadFactSets(config);
  const facts = factState(factSets, config.repos);
  for (const warning of facts.warnings) warn(warning.message);
  const model = chainsModule.routeChains(factSets, options.start, {
    depth: options.depth,
    maxNodes: options.maxNodes,
    aliases: config.aliases,
    repos: config.repos,
    freshness: { value: facts.value, sets: facts.sets },
  });
  if (model.error || model.candidates) {
    return reportLookupFailure({ ...options, html: undefined }, lookupFailure(options.start, model));
  }
  log(options.json ? JSON.stringify(model, null, 2) : chainsModule.renderChains(model));
  if (options.requireComplete && walkFails(model.status)) {
    for (const line of requireCompleteLines(model.status)) process.stderr.write(`${line}\n`);
    return 4;
  }
  return 0;
}

/**
 * One route, one page. `span` reads the same facts every other verb reads and writes a
 * file — there is no terminal form to compose `--graph`, `--json` or `--seeds` onto, which
 * is why it is a verb rather than a flag on `trace`.
 */
async function runSpan(config, options) {
  const factSets = loadFactSets(config);
  const facts = factState(factSets, config.repos);
  for (const warning of facts.warnings) warn(warning.message);
  if (options.fromComponent) {
    return runComponentSpan(config, options, factSets, facts);
  }
  const { span } = spanModule;
  const { renderSpanHtml } = renderSpanHtmlModule;
  const scout = createScoutFor(config);
  let verdicts;
  if (options.verdictFacts) {
    const { readVerdictFacts, verdictIndex } = skeletonModule;
    const cached = readVerdictFacts(resolve(options.verdictFacts));
    validateFacts(cached.facts);
    verdicts = verdictIndex([...factSets, cached]);
  }
  const specsText =
    options.specs === undefined ? '' : existsSync(options.specs) ? readFileSync(options.specs, 'utf8') : options.specs;
  const model = await scout.passes((lookups) => span(factSets, options.start, {
    aliases: config.aliases,
    specs: specsText,
    verdicts,
    traceOptions: {
      depth: options.depth,
      maxNodes: options.maxNodes,
      repo: options.repo,
      aliases: config.aliases,
      sinks: config.sinks,
      consumerEntryMethods: config.workerPatterns.consumerEntryMethods,
      repos: config.repos,
      outbound: lookups.outbound,
      freshness: { value: facts.value, sets: facts.sets },
    },
  }));
  if (model.error) {
    process.stderr.write(`flowtrace: "${options.start}" ${model.error}\n`);
    for (const candidate of model.candidates || []) process.stderr.write(`  ${candidate}\n`);
    return 2;
  }
  for (const token of model.limits.unmatchedSpecs) {
    process.stderr.write(`flowtrace: --specs "${token}" matches no spec in the facts\n`);
  }
  const page = renderSpanHtml(model, { title: `flowtrace span: ${options.start}` });
  const target = writeSpanPage(config, options, model, page);
  const counts = model.ledger.counts;
  log(
    `span ${options.start}: ${plural(counts.total, 'outcome')} — ${counts.tested} tested, ` +
      `${counts['inherited-only']} inherited-only, ${counts.untested} untested ` +
      `(reconciles with cover: ${model.reconcile.ledgerRows}/${model.reconcile.coverSeeds} seeds) -> ${display(target)}`,
  );
  if (options.requireComplete && model.status && walkFails(model.status)) {
    for (const line of requireCompleteLines(model.status)) process.stderr.write(`${line}\n`);
    return 4;
  }
  return 0;
}

/**
 * `span --from-component <name>` (a web or mobile component) — one page per component,
 * carrying one `span()` section per route the component's own walk resolves to. `--repo`
 * here scopes which component the name resolves to, never the routes behind it — a client
 * component and the backend route it calls always live in different repositories, so that scoping is
 * never forwarded into the per-route walk. `--file` disambiguates a name declared
 * in more than one file; `model.error` and `model.candidates` already print identically to
 * every other ambiguous-start case below.
 */
/**
 * A span page goes where `--out` says, or under `out/span/` by its slug. Two keys can share a
 * slug, and a page written by one run cannot know the keys of the runs before it, so a slug
 * already holding another key's page leaves that page alone and this one takes the next name.
 */
function writeSpanPage(config, options, model, page) {
  if (options.out) {
    const target = resolve(options.out);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, page);
    return target;
  }
  return writeKeyedPage(resolve(joinPath(config.out, 'span')), model.slug, '.html', model.pageKey, page);
}

async function runComponentSpan(config, options, factSets, facts) {
  const { componentSpan } = componentSpanModule;
  const { renderComponentSpanHtml } = renderComponentSpanHtmlModule;
  const scout = createScoutFor(config);
  const specsText =
    options.specs === undefined ? '' : existsSync(options.specs) ? readFileSync(options.specs, 'utf8') : options.specs;
  const model = await scout.passes((lookups) => componentSpan(factSets, options.fromComponent, {
    repo: options.repo,
    file: options.file,
    entry: options.entry,
    aliases: config.aliases,
    specs: specsText,
    traceOptions: {
      depth: options.depth,
      maxNodes: options.maxNodes,
      aliases: config.aliases,
      sinks: config.sinks,
      consumerEntryMethods: config.workerPatterns.consumerEntryMethods,
      repos: config.repos,
      outbound: lookups.outbound,
      freshness: { value: facts.value, sets: facts.sets },
    },
  }));
  if (model.error) {
    process.stderr.write(`flowtrace: "${options.fromComponent}" ${model.error}\n`);
    for (const candidate of model.candidates || []) process.stderr.write(`  ${candidate}\n`);
    return 2;
  }
  const unmatched = new Set();
  for (const entry of model.routes) {
    for (const token of entry.model.limits.unmatchedSpecs) unmatched.add(token);
  }
  for (const token of unmatched) {
    process.stderr.write(`flowtrace: --specs "${token}" matches no spec in the facts\n`);
  }
  // Every walk the page prints has its own status, so `--require-complete` asks each one.
  const finish = () => {
    if (!options.requireComplete) return 0;
    const failing = [];
    if (model.status && walkFails(model.status)) failing.push({ status: model.status, label: null });
    for (const entry of model.routes) {
      if (entry.model && entry.model.status && walkFails(entry.model.status)) {
        failing.push({ status: entry.model.status, label: entry.key });
      }
    }
    if (failing.length === 0) return 0;
    for (const item of failing) {
      for (const line of requireCompleteLines(item.status, item.label)) process.stderr.write(`${line}\n`);
    }
    return 4;
  };
  if (options.json) {
    log(JSON.stringify(componentSpanJson(model), null, 2));
    return finish();
  }
  const startRepo = config.repos.find((repo) => repo.id === model.component.repo);
  const page = renderComponentSpanHtml(model, {
    title: `flowtrace span: ${options.fromComponent}`,
    repoKind: startRepo ? startRepo.kind : 'web',
  });
  const target = writeSpanPage(config, options, model, page);
  log(
    `span --from-component ${options.fromComponent}: ${plural(model.header.routesResolved, 'route')} resolved, ` +
      `${plural(model.header.armsUnresolved, 'arm')} unresolved -> ${display(target)}`,
  );
  return finish();
}

/**
 * One route, one answer to "where can this be observed". `surface` walks the route once for
 * the state it changes and then reverse-walks the facts to the endpoints reading that state
 * back; it writes no page, so it prints its answer and, with `--out`, the facts behind it.
 */
async function runSurface(config, options) {
  const factSets = loadFactSets(config);
  warnStaleFacts(factSets, config.repos);
  const { trace } = traceModule;
  const { assertionSurface, renderSurface, surfaceFacts } = assertionSurfaceModule;
  const scout = createScoutFor(config);
  let counts = null;
  let walks = [];
  const finish = (code) => {
    const notice = noticeLine('surface', counts);
    if (notice) warn(notice);
    return requireCompleteExit(options, code, walks);
  };
  const passed = await scout.passes((lookups) => {
    const counted = countWalks(trace, walkLabel('surface'));
    const walked = counted(factSets, options.start, {
      depth: options.depth,
      maxNodes: options.maxNodes,
      repo: options.repo,
      aliases: config.aliases,
      sinks: config.sinks,
      consumerEntryMethods: config.workerPatterns.consumerEntryMethods,
      repos: config.repos,
      outbound: lookups.outbound,
    });
    return { walked, walkCounts: counted.counts, walkList: counted.walks };
  });
  const result = passed.walked;
  counts = passed.walkCounts;
  walks = passed.walkList;
  if (result.error) {
    process.stderr.write(`flowtrace: "${options.start}" ${result.error}\n`);
    for (const candidate of result.candidates || []) process.stderr.write(`  ${candidate}\n`);
    return finish(2);
  }
  const model = assertionSurface(factSets, options.start, result, { hops: options.hops, sinks: config.sinks });
  const facts = surfaceFacts(model, fact);
  validateFacts(facts);
  if (options.out) {
    const target = resolve(options.out);
    writeJson(target, factsHeader({
      repo: model.route.repo,
      kind: 'assertion-surface',
      root: null,
      generatedFrom: model.route.key,
      facts,
    }));
    log(`surface ${model.route.key}: ${plural(facts.length, 'fact')} -> ${display(target)}`);
    // The saved facts hold no status, so the summary line is where a stopped walk shows.
    if (!options.json && result.status && result.status.frontier.length > 0) {
      log(renderTreeModule.statusHeaderLines(result.status).filter((line) => line !== '').join('\n'));
    }
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ ...model, facts, ...(result.status ? { status: result.status } : {}) }, null, 2)}\n`);
    return finish(0);
  }
  if (!options.out) {
    const text = renderSurface(model);
    // A surface over a stopped walk says where the walk stopped, in the trace header's form,
    // so a reader never takes the reads it lists for every read the route makes.
    if (result.status && result.status.frontier.length > 0) {
      const cut = text.indexOf('\n');
      const header = renderTreeModule.statusHeaderLines(result.status).filter((line) => line !== '');
      process.stdout.write(`${text.slice(0, cut + 1)}${header.join('\n')}\n${text.slice(cut + 1)}`);
    } else {
      process.stdout.write(text);
    }
  }
  return finish(0);
}

/**
 * One surface, one spec. `skeleton` derives the route's assertion surface exactly as
 * `surface` does and writes the starting spec for it, so a block's observation point and
 * the surface's own row are one claim rather than two readings. Nothing is emitted for a
 * route on which nothing resolved: the plan is refused and its gaps are printed instead.
 */
async function runSkeleton(config, options) {
  const factSets = loadFactSets(config);
  warnStaleFacts(factSets, config.repos);
  const { trace } = traceModule;
  const { assertionSurface } = assertionSurfaceModule;
  const { readScaffoldConventions } = scaffoldModule;
  const { readDrafts, readHelpers, readVerdictFacts, requestIndex, skeleton, verdictIndex } = skeletonModule;
  const scout = createScoutFor(config);
  let walkCounts = null;
  let walkList = [];
  const finish = (code) => {
    const notice = noticeLine('skeleton', walkCounts);
    if (notice) warn(notice);
    return requireCompleteExit(options, code, walkList);
  };
  const passed = await scout.passes((lookups) => {
    const walkCounter = countWalks(trace, walkLabel('skeleton'));
    const walked = walkCounter(factSets, options.start, {
      depth: options.depth,
      maxNodes: options.maxNodes,
      repo: options.repo,
      aliases: config.aliases,
      sinks: config.sinks,
      consumerEntryMethods: config.workerPatterns.consumerEntryMethods,
      repos: config.repos,
      outbound: lookups.outbound,
    });
    return { walked, counts: walkCounter.counts, walks: walkCounter.walks };
  });
  const result = passed.walked;
  walkCounts = passed.counts;
  walkList = passed.walks;
  if (result.error) {
    process.stderr.write(`flowtrace: "${options.start}" ${result.error}\n`);
    for (const candidate of result.candidates || []) process.stderr.write(`  ${candidate}\n`);
    return finish(2);
  }
  const model = assertionSurface(factSets, options.start, result, { hops: options.hops, sinks: config.sinks });
  const sets = [...factSets];
  if (options.verdictFacts) {
    const cached = readVerdictFacts(resolve(options.verdictFacts));
    validateFacts(cached.facts);
    sets.push(cached);
  }
  const draftsDir = options.drafts ? resolve(options.drafts) : null;
  const { plan, spec, placeholders: counted } = skeleton(model, {
    conventions: readScaffoldConventions(config),
    helpers: readHelpers(options.helpers ? resolve(options.helpers) : null),
    verdicts: verdictIndex(sets),
    requests: requestIndex(factSets),
    drafts: readDrafts(draftsDir),
    draftsFrom: draftsDir ? display(draftsDir) : null,
    observe: options.observe,
    stub: options.stub,
    frontier: result.status ? result.status.frontier : [],
    status: result.status,
  });
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ plan, spec, placeholders: counted ?? null }, null, 2)}\n`);
    return finish(plan.refused && !options.stub ? 3 : 0);
  }
  if (spec === null) {
    process.stderr.write(`flowtrace: ${plan.refusal}\n`);
    if (plan.walk) process.stderr.write(`  ${walkMarkText(plan.walk)}\n`);
    for (const block of plan.blocks) {
      process.stderr.write(`  gap ${block.reason}: ${block.state || 'no state'} (${block.file}:${block.line})\n`);
    }
    process.stderr.write('  re-run with --stub to write the gap-only stub instead\n');
    return finish(3);
  }
  if (options.out) {
    const target = resolve(options.out);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, spec);
    log(
      `skeleton ${plan.route}: ${plan.counts.observed} observed, ${plan.counts.gaps} parked, ` +
        `${counted.caseId} case-id placeholder${counted.caseId === 1 ? '' : 's'}` +
        (plan.counts.deduped > 0 ? `, ${plan.counts.deduped} deduped` : '') +
        (plan.counts.stops > 0 ? `, ${plan.counts.stops} stopped` : '') +
        (draftsDir ? `, ${plan.counts.drafted} titled from the drafted AC` : '') +
        ` -> ${display(target)}` +
        (plan.walk ? ` · ${walkMarkText(plan.walk)}` : ''),
    );
    return finish(0);
  }
  process.stdout.write(spec);
  return finish(0);
}

/**
 * `--area` takes a path to a route-key list, or a bare area name that resolves to
 * `areas/<name>.txt` inside the package.
 */
function resolveAreaFile(value) {
  if (existsSync(value)) return { file: value, name: basename(value, '.txt') };
  const named = joinPath(AREAS_DIR, `${value}.txt`);
  if (existsSync(named)) return { file: named, name: value };
  throw new Error(`no area file at ${display(value)} or ${display(named)}`);
}

/** The `next:` trailer lines, written to stdout or, beside a one-line answer, to stderr. */
function writeNext(next, stream = 'stdout') {
  for (const line of nextVerbsModule.nextLines(next)) {
    if (stream === 'stderr') process.stderr.write(`${line}\n`);
    else log(line);
  }
}

async function runCover(config, options) {
  const area = resolveAreaFile(options.area);
  const factSets = loadFactSets(config);
  warnStaleFacts(factSets, config.repos);
  const { cover, readAreaKeys } = coverModule;
  const { renderCover, renderCoverMarkdown, colorEnabled } = renderCoverModule;
  const { buildPackets, mergeVerdicts, readVerdicts, writePacketFiles } = packetsModule;
  const scout = createScoutFor(config);
  const keys = readAreaKeys(readFileSync(area.file, 'utf8'));
  // The runtime tier is read before the walk so the join runs inside `cover`
  // itself and feeds the one evidence index every consumer already reads, rather than
  // producing a second report beside it.
  let runtime;
  if (options.runtime) {
    const { readRuntimeSnapshots } = runtimeCoverModule;
    runtime = readRuntimeSnapshots(resolve(options.runtime));
    for (const warning of runtime.warnings) warn(`runtime: ${warning}`);
    if (runtime.snapshots.length === 0) throw new Error(`${display(resolve(options.runtime))}: no readable coverage snapshot`);
  }
  const verdictEntries = options.verdicts ? readVerdicts(resolve(options.verdicts)) : null;
  const packetsDir = options.packets ? resolve(options.packets) : null;
  const mobileRepo = config.repos.find((repo) => repo.kind === 'mobile');
  // Built once for the whole run, outside the passes: they read the fact sets and the
  // aliases but no lookup answer, so a later pass would only build them again.
  const traceIndex = traceModule.buildTraceIndex(factSets);
  const prepared = coverModule.prepareCover(factSets, { aliases: config.aliases });

  const outcome = await scout.passes((lookups) => {
    // Under --packets every walk the pass reads is held to `--require-complete`, the area's
    // own walks included; the notice still counts the packet walks only.
    const collected = packetsDir ? countWalks(traceModule.trace, walkLabel('cover --packets')) : null;
    const traceOptions = {
      depth: options.depth,
      maxNodes: options.maxNodes,
      graph: options.graph,
      repo: options.repo,
      aliases: config.aliases,
      sinks: config.sinks,
      consumerEntryMethods: config.workerPatterns.consumerEntryMethods,
      repos: config.repos,
      outbound: lookups.outbound,
    };
    const walked = cover(factSets, {
      area: area.name,
      keys,
      aliases: config.aliases,
      traceOptions: { ...traceOptions, index: traceIndex },
      runtime,
      prepared,
      ...(collected ? { trace: collected } : {}),
    });
    const merge = verdictEntries ? mergeVerdicts(walked, verdictEntries) : null;
    const counted = countWalks(collected || traceModule.trace);
    const packets = packetsDir
      ? buildPackets(factSets, {
        area: area.name,
        keys,
        aliases: config.aliases,
        trace: counted,
        traceOptions,
        mobileRoot: mobileRepo ? mobileRepo.root : undefined,
        repos: config.repos,
      })
      : null;
    return { report: walked, merge, packets, packetCounts: counted.counts, walks: collected ? collected.walks : null };
  });
  const report = outcome.report;
  // The reader's warnings printed above; the join adds one for each caller repository it skipped.
  if (report.runtime) for (const warning of report.runtime.warnings.slice(runtime.warnings.length)) warn(`runtime: ${warning}`);

  if (outcome.merge) {
    const merge = outcome.merge;
    for (const warning of merge.warnings) warn(`verdicts: ${warning}`);
    warn(
      `verdicts ${plural(merge.files, 'file')} read: ${plural(merge.upgrades, 'upgrade')} applied, ` +
        `${plural(merge.confirmed, 'confirmation')}, rejections ${JSON.stringify(merge.rejections)}`,
    );
  }
  const finish = (code) => {
    const notice = options.packets ? noticeLine('packets', outcome.packetCounts) : null;
    if (notice) warn(notice);
    return outcome.walks ? requireCompleteExit(options, code, outcome.walks) : code;
  };
  if (outcome.packets) {
    writePacketFiles(outcome.packets, packetsDir);
    log(
      `packets ${area.name}: ${plural(outcome.packets.written, 'packet')} written` +
        (outcome.packets.stopped > 0 ? `, ${outcome.packets.stopped} from stopped walks` : '') +
        `, ${plural(outcome.packets.skipped, 'route')} skipped (no candidates) -> ${display(packetsDir)}`,
    );
  }

  if (report.runtime) {
    const seeds = report.runtime.seeds;
    warn(
      `runtime ${plural(report.runtime.snapshots.length, 'snapshot')} read: ` +
        `${plural(seeds.proven, 'seed')} proven, ${seeds.contradicted} contradicted, ${seeds.ambiguous} ambiguous, ` +
        `${report.runtime.reachedBranches}/${report.runtime.totalBranches} branch spans reached` +
        (report.runtime.unmatchedFiles.length > 0
          ? `, ${plural(report.runtime.unmatchedFiles.length, 'file')} in no snapshot`
          : ''),
    );
  }

  if (options.md) {
    mkdirSync(dirname(resolve(options.md)), { recursive: true });
    writeFileSync(resolve(options.md), renderCoverMarkdown(report));
  }
  const readinessAreas = config.readiness && config.readiness.areas && existsSync(config.readiness.areas) ? config.readiness.areas : null;
  const next = nextVerbsModule.coverNext(report, { area: options.area, config: options.config, readinessAreas });
  if (options.json) {
    log(JSON.stringify({ ...report, next }, null, 2));
    return finish(0);
  }
  log(renderCover(report, { color: colorEnabled() }));
  if (options.md) log(`\nmarkdown -> ${display(resolve(options.md))}`);
  writeNext(next);
  return finish(0);
}

/**
 * `scope` answers the question a change starts from, before `affected` has a diff to
 * read: an area's whole route universe, its automation state and its server-side gate.
 * A missing or unresolvable `--area` is this verb's own usage error (exit 2) rather than
 * the generic run-time refusal (exit 1) every other area-reading verb falls back to,
 * because the ticket's own contract states it that way — the area is the argument here
 * even more literally than it is for `cover` or `affected`.
 *
 * It reads a snapshot, so a stale one is reported, never refused: the shared warnings
 * reach stderr and the report carries the freshness state, which leaves exit 0 free to
 * mean that the area resolved. A caller that needs to gate on freshness reads that field.
 */
async function runScope(config, options) {
  let area;
  try {
    area = resolveAreaFile(options.area);
  } catch (error) {
    process.stderr.write(`flowtrace: ${error.message}\n`);
    return 2;
  }
  const factSets = loadFactSets(config);
  const facts = factState(factSets, config.repos);
  for (const warning of facts.warnings) warn(warning.message);
  const { scope, renderScope } = scopeModule;
  const { readAreaKeys } = coverModule;
  const scout = createScoutFor(config);
  const keys = readAreaKeys(readFileSync(area.file, 'utf8'));
  let counts = null;
  let walks = [];
  const finish = (code) => {
    const notice = noticeLine('scope', counts);
    if (notice) warn(notice);
    return requireCompleteExit(options, code, walks);
  };
  // Built once for the whole run, outside the passes: they read the fact sets and the
  // aliases but no lookup answer, so a later pass would only build them again.
  const traceIndex = traceModule.buildTraceIndex(factSets);
  const prepared = coverModule.prepareCover(factSets, { aliases: config.aliases });
  const passed = await scout.passes((lookups) => {
    const counted = countWalks(traceModule.trace, walkLabel('scope'));
    const scoped = scope(factSets, {
      area: area.name,
      keys,
      aliases: config.aliases,
      trace: counted,
      traceOptions: {
        depth: options.depth,
        maxNodes: options.maxNodes,
        aliases: config.aliases,
        sinks: config.sinks,
        consumerEntryMethods: config.workerPatterns.consumerEntryMethods,
        repos: config.repos,
        outbound: lookups.outbound,
        index: traceIndex,
      },
      repos: config.repos,
      gatePatterns: config.scope.gatePatterns,
      freshness: { value: facts.value, sets: facts.sets },
      prepared,
    });
    return { scoped, walkCounts: counted.counts, walkList: counted.walks };
  });
  const report = passed.scoped;
  counts = passed.walkCounts;
  walks = passed.walkList;
  const next = nextVerbsModule.scopeNext(report, { area: options.area, config: options.config });
  if (options.json) {
    log(JSON.stringify({ ...report, next }, null, 2));
    return finish(0);
  }
  log(renderScope(report));
  writeNext(next);
  return finish(0);
}

/**
 * `affected` reads its diff from the repository the system lives in — the backend —
 * and attributes every path in it across every configured repository, so a harness
 * nested inside that checkout is recognised as its own repository rather than as backend
 * source.
 */
function diffSourceRepo(config, repoFilter) {
  const backend = config.repos.find((repo) => repo.kind === 'backend');
  if (backend) return backend;
  const named = repoFilter ? config.repos.find((repo) => repo.id === repoFilter) : undefined;
  return named || config.repos[0];
}

/**
 * The changed files of each `web` repository whose root is outside the diff checkout `top`,
 * read in the mode of the run from the git checkout that holds that root: one read for each
 * such checkout. Only a path that one of those `web` repositories owns gives an entry, so the
 * entries of the other kinds and the input of each rung stay as without the read. A checkout
 * that git cannot read gives one `unread` entry for each of its `web` repositories.
 */
function readWebCheckouts(repos, top, changed, { diff, staged }) {
  const { attributeChanges, changedPaths, gitTopLevel } = affectedModule;
  const groups = new Map();
  const unread = [];
  for (const repo of repos.filter((entry) => entry.kind === 'web')) {
    const level = gitTopLevel(repo.root);
    if (level === top) continue;
    if (level === null) {
      unread.push({ repo: repo.id, cause: 'no git checkout holds the repository root' });
      continue;
    }
    if (!groups.has(level)) groups.set(level, []);
    groups.get(level).push(repo.id);
  }
  const mode = diff
    ? `the range ${diff} in its checkout`
    : staged ? 'the index of its checkout' : 'the working tree of its checkout';
  const seen = new Set(changed.map((file) => `${file.repo}\0${file.path}`));
  const merged = [...changed];
  for (const [level, ids] of groups) {
    const paths = changedPaths(level, { diff, staged });
    if (paths === null) {
      for (const id of ids) unread.push({ repo: id, cause: `git cannot read ${mode}` });
      continue;
    }
    for (const file of attributeChanges(paths, repos, { root: level, prefix: '' })) {
      const key = `${file.repo}\0${file.path}`;
      if (!ids.includes(file.repo) || seen.has(key)) continue;
      seen.add(key);
      merged.push(file);
    }
  }
  const order = (a, b) => ((a || '') === (b || '') ? 0 : (a || '') < (b || '') ? -1 : 1);
  merged.sort((a, b) => order(a.repo, b.repo) || order(a.path, b.path));
  unread.sort((a, b) => order(a.repo, b.repo));
  return { changed: merged, unread };
}

/**
 * Each fact set is read by the repository a revision touches, not through `loadFactSets`,
 * so a missing one is refused by name rather than as an empty facts directory.
 */
function runDecisions(config, options) {
  const readFactSet = (id) => {
    const target = joinPath(config.out, 'facts', `${id}.json`);
    if (!existsSync(target)) return null;
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(target, 'utf8'));
    } catch (error) {
      throw new Error(`${display(target)}: not valid JSON (${error.message})`);
    }
    return { ...parsed, repo: parsed.repo ?? id, facts: Array.isArray(parsed.facts) ? parsed.facts : [] };
  };
  const document = decisionsModule.decisions(config, decisionsModule.parseRevs(options.revs), {
    repo: options.repo,
    readFactSet,
  });
  for (const repo of document.repos) {
    if (repo.decisionFacts === 0) {
      warn(`decisions: ${repo.id} holds no branch_point fact, so its units list no decision; run "flowtrace extract" again`);
    }
  }
  if (options.json) log(JSON.stringify(document, null, 2));
  else process.stdout.write(decisionsModule.renderDecisions(document));
  return 0;
}

async function runAffected(config, options) {
  const factSets = loadFactSets(config);
  const {
    affected,
    allRouteKeys,
    attributeChanges,
    changedPaths,
    dotnetArgs,
    gitTopLevel,
    nxBaseRef,
    playwrightArgs,
    renderAffected,
    withRealRoots,
  } = affectedModule;
  const { readAreaKeys } = coverModule;

  let walkCounts = null;
  let walkList = [];
  const finish = (code) => {
    const notice = noticeLine('affected', walkCounts);
    if (notice) warn(notice);
    return requireCompleteExit(options, code, walkList);
  };

  const source = diffSourceRepo(config, options.repo);
  if (!source) throw new Error('no repository configured to read a diff from');
  // The diff is read at the top level of the checkout, because `git ls-files --others`
  // lists only the files under the folder in which it runs, and a web root beside the
  // backend root is outside that folder.
  const top = gitTopLevel(source.root);
  const paths = top === null ? null : changedPaths(top, { diff: options.diff, staged: options.staged });
  if (paths === null) {
    throw new Error(`cannot read a diff in ${source.id}: not a git repository, or git is unavailable`);
  }
  const realRepos = withRealRoots(config.repos);
  const changed = attributeChanges(paths, realRepos, { root: top, prefix: '' });
  const others = readWebCheckouts(realRepos, top, changed, { diff: options.diff, staged: options.staged });

  const area = options.allRoutes ? null : resolveAreaFile(options.area);
  const keys = area
    ? readAreaKeys(readFileSync(area.file, 'utf8'))
    : allRouteKeys(factSets);

  const scout = createScoutFor(config);
  // The Nx workspace is the *web* repository's, never the backend's: the backend
  // has no project graph, and asking one that does not exist would answer a question about
  // the wrong repository. `--nx` with no web repository configured is a stated no-op.
  const webRepo = config.repos.find((repo) => repo.kind === 'web') || null;
  const nx = options.nx
    ? {
        repo: webRepo ? webRepo.id : null,
        root: webRepo ? webRepo.root : null,
        ref: nxBaseRef({ diff: options.diff, staged: options.staged }),
      }
    : null;
  const passed = await scout.passes((lookups) => {
    // The filter is read against the backend checkout the diff came from: its
    // projects are the scope, its `.scout` manifest says whether the index covers the test
    // projects or the file scan has to carry them alone.
    const dotnet = options.dotnetFilter
      ? {
          repo: source.id,
          root: source.root,
          refs: lookups.inbound,
          scopedDirs: lookups.scopedDirs(source.root),
          maxShare: options.maxShare,
        }
      : null;
    const counted = countWalks(traceModule.trace, walkLabel('affected'));
    const answer = affected(factSets, {
      area: area ? area.name : null,
      universeSource: area ? 'area' : 'all-routes',
      keys,
      changed: others.changed,
      unread: others.unread,
      aliases: config.aliases,
      repos: config.repos,
      maxShare: options.maxShare,
      hops: options.hops,
      memberScoped: options.memberScoped,
      impact: lookups.impact,
      dotnet,
      nx,
      diffRepo: source.id,
      trace: counted,
      // `--repo` names the suite to print, never the repository a route is resolved in:
      // scoping the walk to a test repository would resolve no route at all.
      traceOptions: {
        depth: options.depth,
        maxNodes: options.maxNodes,
        aliases: config.aliases,
        sinks: config.sinks,
        consumerEntryMethods: config.workerPatterns.consumerEntryMethods,
        repos: config.repos,
        outbound: lookups.outbound,
      },
    });
    return { answer, counts: counted.counts, walks: counted.walks };
  });
  const report = passed.answer;
  walkCounts = passed.counts;
  walkList = passed.walks;

  // A `head`-stale fact set already prints through the widened "fallbacks" rung below; a
  // `worktree`-stale one gates nothing and would otherwise print nowhere at all, so it is
  // warned here regardless of --json — the same "never silent" rule every other stale
  // warning gets from `warnStaleFacts`.
  for (const entry of report.stale) {
    if (entry.kind === 'worktree') warn(entry.message);
  }

  const dotnetLine = options.dotnetFilter ? dotnetArgs(report) : null;
  const next = nextVerbsModule.affectedNext(report, {
    area: area ? options.area : null,
    config: options.config,
    dotnetFilter: Boolean(options.dotnetFilter),
    dotnetLine,
    baselineExists: area ? existsSync(resolveBaselinePath(area)) : false,
  });
  if (options.json) {
    log(JSON.stringify({ ...report, next }, null, 2));
    return finish(report.exit);
  }
  if (options.dotnetFilter) {
    const expression = dotnetLine;
    if (expression) log(expression);
    // Only this answer's own rung is printed here: the spec-side rungs are about suites
    // this mode is not selecting, and `report.exit` already reports the dotnet verdict.
    // `--json` still carries every rung, unfiltered.
    const sourcePaths = report.fallbacks.filter((entry) => entry.rung === 'source-path');
    const rung = report.fallbacks.find((entry) => entry.rung === 'dotnet-filter');
    if (rung || (report.dotnetFilter && report.dotnetFilter.fallback && sourcePaths.length === 0)) {
      const reason = rung ? rung.reason : report.dotnetFilter.reason;
      warn(`flowtrace: dotnet-filter${rung && rung.scope ? ` [${rung.scope}]` : ''}: ${reason}`);
    }
    for (const entry of sourcePaths) warn(`flowtrace: source-path${entry.scope ? ` [${entry.scope}]` : ''}: ${entry.reason}`);
    if (report.incompleteWalk) warn(`flowtrace: incomplete-walk: ${report.incompleteWalk.reason}`);
    const code = finish(report.exit);
    writeNext(next, 'stderr');
    return code;
  }
  if (options.playwrightArgs) {
    const line = playwrightArgs(report, { repo: options.repo, repos: config.repos });
    if (line) log(line);
    // The one-line mode still says why a union did not happen: a fallback the caller
    // cannot see is exactly the silent zero the --nx contract refuses.
    if (report.nx && report.nx.reason) warn(`flowtrace: ${report.nx.reason}`);
    for (const entry of report.fallbacks) warn(`flowtrace: ${entry.rung}${entry.scope ? ` [${entry.scope}]` : ''}: ${entry.reason}`);
    if (report.incompleteWalk) warn(`flowtrace: incomplete-walk: ${report.incompleteWalk.reason}`);
    const code = finish(report.exit);
    writeNext(next, 'stderr');
    return code;
  }
  log(renderAffected(report, { repo: options.repo }));
  writeNext(next);
  return finish(report.exit);
}

/**
 * One walk per route, shared by `cover`, the packets that carry the helper index, and the
 * scaffold itself: the three steps ask the same walker the same question about the same
 * keys, and walking a route three times only costs time.
 */
function memoizedWalker(walk) {
  const memo = new Map();
  return (factSets, key, walkOptions) => {
    if (!memo.has(key)) memo.set(key, walk(factSets, key, walkOptions));
    return memo.get(key);
  };
}

async function runScaffold(config, options) {
  const area = resolveAreaFile(options.area);
  const factSets = loadFactSets(config);
  warnStaleFacts(factSets, config.repos);
  const { cover, readAreaKeys } = coverModule;
  const { buildPackets } = packetsModule;
  const { buildScaffold, readScaffoldConventions, writeScaffoldFiles } = scaffoldModule;
  const { trace } = traceModule;
  const scout = createScoutFor(config);
  const keys = readAreaKeys(readFileSync(area.file, 'utf8'));
  const mobileRepo = config.repos.find((repo) => repo.kind === 'mobile');
  const outDir = resolve(options.out || joinPath(config.out, 'scaffold'));
  const conventions = readScaffoldConventions(config);
  const result = await scout.passes((lookups) => {
    const traceOptions = {
      depth: options.depth,
      maxNodes: options.maxNodes,
      graph: options.graph,
      repo: options.repo,
      aliases: config.aliases,
      sinks: config.sinks,
      consumerEntryMethods: config.workerPatterns.consumerEntryMethods,
      repos: config.repos,
      outbound: lookups.outbound,
    };
    const walker = memoizedWalker(trace);
    const report = cover(factSets, {
      area: area.name,
      keys,
      aliases: config.aliases,
      traceOptions,
      trace: walker,
    });
    const { packets } = buildPackets(factSets, {
      area: area.name,
      keys,
      aliases: config.aliases,
      traceOptions,
      trace: walker,
      mobileRoot: mobileRepo ? mobileRepo.root : undefined,
      repos: config.repos,
    });
    return buildScaffold({
      facts: factSets,
      keys,
      cover: report,
      packets,
      filter: { area: area.name, seedKeys: options.seedKeys, maxLevel: options.maxLevel },
      conventions,
      outDir,
      dryRun: options.dryRun === true,
      includeUnreachable: options.includeUnreachable === true,
      repoRoots: config.repos.map((repo) => repo.root),
      trace: walker,
      traceOptions,
    });
  });
  writeScaffoldFiles(result);

  if (options.dryRun) {
    log(result.index);
    if (result.files.length > 0) {
      log(`--- ${result.files[0].file}`);
      log(result.files[0].contents);
    }
    return 0;
  }
  log(
    `scaffold ${area.name}: ${plural(result.counts.routes, 'route')}, ${plural(result.counts.tests, 'test')}, ` +
      `${result.counts.helperReuse} reusing a helper, ${result.counts.processor} worker-shaped -> ${display(outDir)}`,
  );
  return 0;
}

async function runCases(config, options) {
  const area = resolveAreaFile(options.area);
  const factSets = loadFactSets(config);
  warnStaleFacts(factSets, config.repos);
  const { cover, readAreaKeys } = coverModule;
  const { buildCases, writeCaseFiles } = casesModule;
  const { trace } = traceModule;
  const scout = createScoutFor(config);
  const keys = readAreaKeys(readFileSync(area.file, 'utf8'));
  const outDir = resolve(options.out || joinPath(config.out, 'cases'));
  const result = await scout.passes((lookups) => {
    const traceOptions = {
      depth: options.depth,
      maxNodes: options.maxNodes,
      graph: options.graph,
      repo: options.repo,
      aliases: config.aliases,
      sinks: config.sinks,
      consumerEntryMethods: config.workerPatterns.consumerEntryMethods,
      repos: config.repos,
      outbound: lookups.outbound,
    };
    const walker = memoizedWalker(trace);
    const report = cover(factSets, {
      area: area.name,
      keys,
      aliases: config.aliases,
      traceOptions,
      trace: walker,
    });
    return buildCases({
      facts: factSets,
      keys,
      cover: report,
      filter: { area: area.name, seedKeys: options.seedKeys, maxLevel: options.maxLevel },
      outDir,
      dryRun: options.dryRun === true,
      includeUnreachable: options.includeUnreachable === true,
      gherkinDraft: options.gherkinDraft === true,
      repoRoots: config.repos.map((repo) => repo.root),
      trace: walker,
      traceOptions,
    });
  });
  writeCaseFiles(result, outDir);

  if (options.dryRun) {
    log(result.index);
    if (result.files.length > 0) {
      log(`--- ${result.files[0].file}`);
      log(result.files[0].contents);
    }
    if (options.gherkinDraft && result.gherkinFiles.length > 0) {
      log(`--- ${result.gherkinFiles[0].file}`);
      log(result.gherkinFiles[0].contents);
    }
    return 0;
  }
  log(
    `cases ${area.name}: ${plural(result.counts.routes, 'route')}, ${plural(result.counts.cases, 'case')}, ` +
      `${result.counts.faultCases} fault, ${result.counts.uncovered} uncovered -> ${display(outDir)}` +
      (options.gherkinDraft
        ? `; gherkin-draft: ${plural(result.counts.gherkinFiles, 'file')}, ${plural(result.counts.gherkinScenarios, 'scenario')}`
        : ''),
  );
  return 0;
}

async function runReadiness(config, options) {
  const factSets = loadFactSets(config);
  warnStaleFacts(factSets, config.repos);
  const { readiness, readInventory, renderReadinessMarkdown } = readinessModule;
  const scout = createScoutFor(config);
  const inventoryPath = options.areas ? resolve(options.areas) : config.readiness.areas;
  if (!existsSync(inventoryPath)) {
    throw new Error(`no inventory file at ${display(inventoryPath)}`);
  }
  const rows = readInventory(readFileSync(inventoryPath, 'utf8'));
  if (rows.length === 0) {
    throw new Error(
      `${display(inventoryPath)} named no "area,glob" row — one per line, e.g. "widgets,features/widgets/**"`,
    );
  }
  let walkCounts = null;
  let walkList = [];
  const finish = (code) => {
    const notice = noticeLine('readiness', walkCounts);
    if (notice) warn(notice);
    return requireCompleteExit(options, code, walkList);
  };
  const passed = await scout.passes((lookups) => {
    const counted = countWalks(traceModule.trace, walkLabel('readiness'));
    const answer = readiness(factSets, {
      rows,
      aliases: config.aliases,
      trace: counted,
      traceOptions: {
        depth: options.depth,
        maxNodes: options.maxNodes,
        repo: options.repo,
        aliases: config.aliases,
        sinks: config.sinks,
        consumerEntryMethods: config.workerPatterns.consumerEntryMethods,
        repos: config.repos,
        outbound: lookups.outbound,
      },
    });
    return { answer, counts: counted.counts, walks: counted.walks };
  });
  const report = passed.answer;
  walkCounts = passed.counts;
  walkList = passed.walks;

  if (options.md) {
    mkdirSync(dirname(resolve(options.md)), { recursive: true });
    writeFileSync(resolve(options.md), renderReadinessMarkdown(report));
  }
  if (options.json) {
    log(JSON.stringify(report, null, 2));
    return finish(0);
  }
  log(renderReadinessMarkdown(report));
  if (options.md) log(`\nmarkdown -> ${display(resolve(options.md))}`);
  return finish(0);
}

async function main() {
  try {
    return await runCommand();
  } finally {
    persistScoutStores();
  }
}

async function runCommand() {
  let options;
  try {
    options = await parseArgs(process.argv.slice(2));
  } catch (error) {
    return usage(error.message);
  }
  if (options.version) {
    ({ packageVersion } = await import('../lib/version.js'));
    log(packageVersion());
    return 0;
  }
  if (options.help) {
    log(USAGE);
    return 0;
  }
  if (!COMMANDS.has(options.command)) {
    return usage(options.command ? `unknown command "${options.command}"` : 'no command given');
  }
  if (options.requireComplete && !takesRequireComplete(options)) {
    return usage(
      '--require-complete is a trace, span, chains, check, affected, readiness, cover --packets, ' +
        'scope, surface, skeleton or join --against option',
    );
  }
  if (options.startMatch !== undefined && !options.starts) {
    return usage('--start-match requires --starts <file>');
  }
  if (options.starts !== undefined) {
    if (options.command !== 'trace') return usage('--starts is a trace option');
    const clashes = [
      options.start !== undefined ? 'a start' : null,
      options.area !== undefined ? '--area' : null,
      options.fromHandler !== undefined ? '--from-handler' : null,
      options.coverOverlay ? '--cover-overlay' : null,
      options.mermaid ? '--mermaid' : null,
      options.html !== undefined ? '--html' : null,
    ].filter(Boolean);
    if (clashes.length > 0) return usage(`--starts cannot combine with ${clashes.join(', ')}`);
  }
  if (options.command === 'trace' && !options.start && !options.area && !options.starts) {
    return usage('trace requires a start, --area <file> or --starts <file>');
  }
  if (options.command === 'routes-of' && !options.start) {
    return usage('routes-of requires a point');
  }
  if ((options.snapshot || options.against || options.exportEdges) && options.command !== 'join') {
    return usage('--snapshot, --export-edges and --against are join options');
  }
  if (options.allowSkipped && options.command !== 'join') {
    return usage('--allow-skipped is a join option');
  }
  if ((options.snapshot || options.exportEdges) && options.against) {
    return usage('join --against compares and writes nothing; it takes neither --snapshot nor --export-edges');
  }
  if (options.command === 'join' && (options.json || options.failOn.length > 0 || options.allowSkipped) && !options.against) {
    return usage('--json, --fail-on and --allow-skipped are join --against options');
  }
  if (options.symbol && options.literal) {
    return usage('--symbol and --literal are mutually exclusive');
  }
  if ((options.symbol || options.literal) && options.command !== 'routes-of') {
    return usage('--symbol and --literal are routes-of options');
  }
  if (options.timeBudget !== undefined && options.command !== 'routes-of') {
    return usage('--time-budget is a routes-of option');
  }
  if (options.command === 'routes-of' && options.graph) {
    return usage('routes-of is fact-only and does not accept --graph');
  }
  if (options.command === 'routes-of' && options.depth) {
    return usage('routes-of is exhaustive and does not accept --depth');
  }
  if (options.command === 'span' && options.start && options.fromComponent) {
    return usage('span accepts a route key or --from-component <name>, not both');
  }
  if (options.command === 'span' && !options.start && !options.fromComponent) {
    return usage(
      'span requires a route key, e.g. span "POST orders/v1/checkout", or --from-component <name>',
    );
  }
  if (options.command === 'span' && options.file && !options.fromComponent) {
    return usage('span --file requires --from-component <name>');
  }
  if (options.command === 'span' && options.entry && !options.fromComponent) {
    return usage('span --entry requires --from-component <name>');
  }
  if (options.command === 'chains' && !options.start) {
    return usage('chains requires a route key, e.g. chains "POST orders/v1/checkout"');
  }
  if (options.command === 'surface' && !options.start) {
    return usage('surface requires a route key, e.g. surface "POST orders/v1/checkout"');
  }
  if (options.command === 'skeleton' && !options.start) {
    return usage('skeleton requires a route key, e.g. skeleton "POST orders/v1/checkout"');
  }
  if (options.command === 'cover' && !options.area) {
    return usage('cover requires --area <file|name>');
  }
  if (options.runtime && options.command !== 'cover') {
    return usage('--runtime is a cover option');
  }
  if (options.revs !== undefined && options.command !== 'decisions') {
    return usage('--revs is a decisions option');
  }
  if (options.command === 'decisions' && !(await import('../lib/decisions.js')).parseRevs(options.revs)) {
    return usage(REVS_USAGE);
  }
  if (options.command === 'scope' && !options.area) {
    return usage('scope requires --area <file|name>');
  }
  if (options.command === 'affected' && !options.area && !options.allRoutes) {
    return usage('affected requires --area <file|name> or --all-routes');
  }
  if (options.command === 'affected' && options.memberScoped && !options.hops) {
    return usage('affected --member-scoped requires --hops N — there is no widening to tighten without it');
  }
  if (options.command === 'scaffold' && !options.area) {
    return usage('scaffold requires --area <file|name>');
  }
  if (options.command === 'cases' && !options.area) {
    return usage('cases requires --area <file|name>');
  }
  if (options.command === 'check' && !options.area) {
    return usage('check requires --area <file|name>');
  }
  if (options.command === 'calibrate' && (!options.golden || !options.verdicts)) {
    return usage('calibrate requires --golden <dir> and --verdicts <dir>');
  }
  // calibrate reads the two directories it is given and nothing else: no configuration.
  let config;
  if (options.command !== 'calibrate') {
    try {
      config = loadConfig({ configPath: options.config });
    } catch (error) {
      return usage(error.message);
    }
  }
  // The inventory can come from the configuration, so this check waits for it to load.
  if (options.command === 'readiness' && !options.areas && !config.readiness?.areas) {
    return usage('readiness requires --areas <file>');
  }
  try {
    if (options.command === 'trace') {
      traceModule = await import('../lib/trace.js');
      traceStartsModule = await import('../lib/trace-starts.js');
      componentPagesModule = await import('../lib/component-pages.js');
      renderGraphModule = await import('../lib/render-graph.js');
      ({ renderSourceFlowTrailer, sourceFlowLines, SOURCE_FLOW_LABEL } = await import('../lib/render-source-flow.js'));
      renderTreeModule = await import('../lib/render-tree.js');
      renderTreeHtmlModule = await import('../lib/render-tree-html.js');
      ({ countWalks, noticeLine, requireCompleteFailures, requireCompleteLines, walkFails, walkMark, walkMarkText } = await import('../lib/result-status.js'));
      ({ sourceFlowOf } = await import('../lib/source-flow.js'));
      scoutModule = await import('../lib/scout.js');
      scoutCacheModule = await import('../lib/scout-cache.js');
      return await runTrace(config, options);
    }
    if (options.command === 'routes-of') {
      routesOfModule = await import('../lib/routes-of.js');
      ({ DEFAULT_TIME_BUDGET_SECONDS, createTimeBudget } = await import('../lib/time-budget.js'));
      return await runRoutesOf(config, options);
    }
    if (options.command === 'span') {
      spanModule = await import('../lib/span.js');
      componentSpanModule = await import('../lib/component-span.js');
      renderComponentSpanHtmlModule = await import('../lib/render-component-span-html.js');
      renderSpanHtmlModule = await import('../lib/render-span-html.js');
      ({ countWalks, noticeLine, requireCompleteFailures, requireCompleteLines, walkFails, walkMark, walkMarkText } = await import('../lib/result-status.js'));
      skeletonModule = await import('../lib/skeleton.js');
      ({ routeSlugFor, writeKeyedPage } = await import('../lib/slug.js'));
      scoutModule = await import('../lib/scout.js');
      scoutCacheModule = await import('../lib/scout-cache.js');
      return await runSpan(config, options);
    }
    if (options.command === 'chains') {
      chainsModule = await import('../lib/chains.js');
      renderTreeHtmlModule = await import('../lib/render-tree-html.js');
      ({ countWalks, noticeLine, requireCompleteFailures, requireCompleteLines, walkFails, walkMark, walkMarkText } = await import('../lib/result-status.js'));
      return await runChains(config, options);
    }
    if (options.command === 'surface') {
      assertionSurfaceModule = await import('../lib/assertion-surface.js');
      renderTreeModule = await import('../lib/render-tree.js');
      ({ countWalks, noticeLine, requireCompleteFailures, requireCompleteLines, walkFails, walkMark, walkMarkText } = await import('../lib/result-status.js'));
      traceModule = await import('../lib/trace.js');
      scoutModule = await import('../lib/scout.js');
      scoutCacheModule = await import('../lib/scout-cache.js');
      return await runSurface(config, options);
    }
    if (options.command === 'skeleton') {
      skeletonModule = await import('../lib/skeleton.js');
      assertionSurfaceModule = await import('../lib/assertion-surface.js');
      ({ countWalks, noticeLine, requireCompleteFailures, requireCompleteLines, walkFails, walkMark, walkMarkText } = await import('../lib/result-status.js'));
      scaffoldModule = await import('../lib/scaffold.js');
      traceModule = await import('../lib/trace.js');
      scoutModule = await import('../lib/scout.js');
      scoutCacheModule = await import('../lib/scout-cache.js');
      return await runSkeleton(config, options);
    }
    if (options.command === 'cover') {
      coverModule = await import('../lib/cover.js');
      nextVerbsModule = await import('../lib/next-verbs.js');
      packetsModule = await import('../lib/packets.js');
      renderCoverModule = await import('../lib/render-cover.js');
      ({ countWalks, noticeLine, requireCompleteFailures, requireCompleteLines, walkFails, walkMark, walkMarkText } = await import('../lib/result-status.js'));
      runtimeCoverModule = await import('../lib/runtime-cover.js');
      traceModule = await import('../lib/trace.js');
      scoutModule = await import('../lib/scout.js');
      scoutCacheModule = await import('../lib/scout-cache.js');
      return await runCover(config, options);
    }
    if (options.command === 'scope') {
      scopeModule = await import('../lib/scope.js');
      coverModule = await import('../lib/cover.js');
      nextVerbsModule = await import('../lib/next-verbs.js');
      ({ countWalks, noticeLine, requireCompleteFailures, requireCompleteLines, walkFails, walkMark, walkMarkText } = await import('../lib/result-status.js'));
      traceModule = await import('../lib/trace.js');
      scoutModule = await import('../lib/scout.js');
      scoutCacheModule = await import('../lib/scout-cache.js');
      return await runScope(config, options);
    }
    if (options.command === 'affected') {
      affectedModule = await import('../lib/affected.js');
      coverModule = await import('../lib/cover.js');
      nextVerbsModule = await import('../lib/next-verbs.js');
      ({ countWalks, noticeLine, requireCompleteFailures, requireCompleteLines, walkFails, walkMark, walkMarkText } = await import('../lib/result-status.js'));
      traceModule = await import('../lib/trace.js');
      scoutModule = await import('../lib/scout.js');
      scoutCacheModule = await import('../lib/scout-cache.js');
      return await runAffected(config, options);
    }
    if (options.command === 'decisions') {
      decisionsModule = await import('../lib/decisions.js');
      return runDecisions(config, options);
    }
    if (options.command === 'scaffold') {
      scaffoldModule = await import('../lib/scaffold.js');
      coverModule = await import('../lib/cover.js');
      packetsModule = await import('../lib/packets.js');
      traceModule = await import('../lib/trace.js');
      scoutModule = await import('../lib/scout.js');
      scoutCacheModule = await import('../lib/scout-cache.js');
      return await runScaffold(config, options);
    }
    if (options.command === 'cases') {
      casesModule = await import('../lib/cases.js');
      coverModule = await import('../lib/cover.js');
      traceModule = await import('../lib/trace.js');
      scoutModule = await import('../lib/scout.js');
      scoutCacheModule = await import('../lib/scout-cache.js');
      return await runCases(config, options);
    }
    if (options.command === 'split') {
      splitModule = await import('../lib/split.js');
      affectedModule = await import('../lib/affected.js');
      return await runSplit(config, options);
    }
    if (options.command === 'check') {
      checkModule = await import('../lib/check.js');
      coverModule = await import('../lib/cover.js');
      ({ countWalks, noticeLine, requireCompleteFailures, requireCompleteLines, walkFails, walkMark, walkMarkText } = await import('../lib/result-status.js'));
      traceModule = await import('../lib/trace.js');
      scoutModule = await import('../lib/scout.js');
      scoutCacheModule = await import('../lib/scout-cache.js');
      return await runCheck(config, options);
    }
    if (options.command === 'calibrate') {
      calibrateModule = await import('../lib/calibrate.js');
      packetsModule = await import('../lib/packets.js');
      return await runCalibrate(options);
    }
    if (options.command === 'readiness') {
      readinessModule = await import('../lib/readiness.js');
      ({ countWalks, noticeLine, requireCompleteFailures, requireCompleteLines, walkFails, walkMark, walkMarkText } = await import('../lib/result-status.js'));
      traceModule = await import('../lib/trace.js');
      scoutModule = await import('../lib/scout.js');
      scoutCacheModule = await import('../lib/scout-cache.js');
      return await runReadiness(config, options);
    }
    if (options.command === 'join') {
      joinModule = await import('../lib/join.js');
      if (options.against || options.snapshot || options.exportEdges) {
        joinDriftModule = await import('../lib/join-drift.js');
        joinExportModule = await import('../lib/join-export.js');
        ({ packageVersion } = await import('../lib/version.js'));
        traceModule = await import('../lib/trace.js');
        ({ countWalks, noticeLine, requireCompleteFailures, requireCompleteLines, walkFails, walkMark, walkMarkText } = await import('../lib/result-status.js'));
      }
      return await runJoin(config, options);
    }
    if (options.command === 'extract' || options.command === 'all') {
      extractRunModule = await import('../lib/extract/run.js');
      ({ CONTROL_EVIDENCE_VERSION } = await import('../lib/control-evidence.js'));
      ({ packageVersion } = await import('../lib/version.js'));
      await runExtract(config, options.repo);
    }
    if (options.command === 'all') {
      joinModule = await import('../lib/join.js');
      await runJoin(config);
    }
    if (options.command === 'render' || options.command === 'all') {
      renderModule = await import('../lib/render.js');
      ({ routeSlugFor, writeKeyedPage } = await import('../lib/slug.js'));
      ({ packageVersion } = await import('../lib/version.js'));
      await runRender(config);
    }
  } catch (error) {
    process.stderr.write(`flowtrace: ${error.message}\n`);
    return 1;
  }
  return 0;
}

function usage(reason) {
  process.stderr.write(`flowtrace: ${reason}\n${USAGE}\n`);
  return 2;
}

// `.then()` rather than top-level await: the single-file build wraps this entry as
// CommonJS, where a top-level await is a syntax error.
main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    process.stderr.write(`flowtrace: ${error && error.message ? error.message : error}\n`);
    process.exitCode = 1;
  },
);
