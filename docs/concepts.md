# Concepts

flowtrace answers four questions about an HTTP route, and every answer is built out of the
same four things: **facts**, the **flow**, a **walk**, and **seeds**.

## Facts

A fact is the smallest thing an extractor can state about a repository: "this file declares
this route at this line", "this class injects this interface", "this method calls this
member on that field", "this spec intercepts this URL". Nothing more.

`flowtrace extract` walks each configured repository with the extractor for its `kind` and
writes `out/facts/<repo>.json` — a header (repo id, kind, the git HEAD it was read at) plus
a flat array of facts. Extraction is the only step that reads source code; every later step
reads facts.

A repository can also take facts from an external provider — a tool that holds a real
syntax tree — configured as `factsProvider`
([configuration.md](configuration.md#external-fact-provider)). Such a fact is validated
like any other and carries a `provenance` naming its producer, so a reader never mistakes
it for one the extractor read.

Extractors are heuristic. They do not parse C# or TypeScript — they recognise a set of
common idioms with regular expressions and brace matching. That has a cost (an unusual
idiom is invisible) and a benefit (no toolchain, no build, no language server, and a
repository that does not compile still extracts). See [fact-schema.md](fact-schema.md) for
the fact types and their fields.

## The flow

`flowtrace join` reads every fact set and matches caller-side calls to server-side routes
by normalised template. The result, `out/flow.json`, is the *boundary* view: which routes
have a caller, which callers name a route nothing declares, which routes nobody calls.
A spec that names a route gives a `tests` edge: a Cypress intercept, a Playwright API
request or a Playwright route stub, read the same way `cover` reads them. Each internal edge
carries its `source` (`cypress`, `playwright-api` or `playwright-stub`). A stub whose URL no
call site states (`reason: "opaque"`), a pattern with no path (`reason: "no-path"`) and a
pattern that matches no route go to `unjoined.intercepts_without_route`.

Templates on either side are normalised before comparison — a `{productId}` on the server
and a `${id}` on the caller are the same segment. `aliases` in the configuration file
rewrite a route prefix when a gateway serves one path under another name.
A literal caller segment such as `users/42` also matches a `{param}` route segment, as the
weaker match kind `parameter` ([fact-schema.md](fact-schema.md#route-match-kinds)).

Only a `calls` edge, built from a `gateway_call` fact, is an app caller. A `tests` edge
comes from a `cypress_intercept` written in a Cypress spec, a support file or a page model.
It is test evidence that `cover` counts, and no caller list reads it. A Playwright API
request and a Playwright route stub also give a `tests` edge, as test evidence and not as a
caller. A route that only a test requests stays in `routes_without_caller`.

## The walk

`flowtrace trace <start>` walks forward from a start to everything it reaches: the
controller action, the branches inside it, the services it holds through
constructor-injected fields, the repositories those reach, the messages they publish and
the consumers of those messages. It reads facts only; it never re-extracts.

Two things keep the tree readable:

- **Folding.** The first time a node appears it prints in full; every later appearance is
  one line pointing at the first. A repository shared by nine callers prints its subtree
  once, not nine times. `--no-fold` turns this off. JSON output (`--json`, `--graph`,
  `--area`) is never folded: its node and edge lists are the whole walk.
- **Sinks.** A node that writes to a database, publishes a message, pushes over SignalR or
  calls out over HTTP is a **sink** — the observable end of a path. Everything between the
  route and a sink is plumbing.

When facts run out — an interface with no registration, a call into a repository that was
not extracted — the walk can consult a code index (see [scout.md](scout.md)) for one more
hop. Without one, the node prints `unresolved`, which is an answer too.

Some hops are not a plain call on an injected field. A mapper call reaches the classes that
its map names. Work handed to a background queue hangs under one queue node. A call through a
keyed collection reaches each implementation, and the walk marks that hop as inferred,
because the key is known only at run time. A route that a gateway forwards walks the gateway
stages and ends at the downstream call.

### Walking back to routes

`flowtrace routes-of <point>` resolves a repository-relative `file:line`, an exact method
symbol, or an exact allowlisted literal, then asks which entry routes' forward walks contain
that fact-backed point. The membership authority is still the forward walk above: reverse
reachability does not reinterpret the graph or add an extraction pass. It disables the normal
depth and interface-fan-out display limits, and uses no optional code-index hop. If a walk
reaches its explicit node safety budget, the result is incomplete: it names each stopped walk
and lists only the routes that complete walks prove. A stopped route is not unreachable. Its
answer is unknown.

The query also has a time budget, `--time-budget`, 60 seconds by default. At the deadline, the
query stops and gives an incomplete result. That result names the limit, counts the routes
that it did not examine, and lists the routes that it proved before the stop.

The walk also starts at each backend entry that no route is in front of: a SignalR hub
method, an actor message handler, or a method that the `entryPoints` configuration names. An
entry that reaches the point is listed beside the routes. A route that reaches the point only
through a global filter counts as well, and its witness shows the filter as a `gate` hop.

One shortest witness is kept per route, every hop carrying repository-relative provenance;
other valid paths are counted. Seeds and evidence keep their existing meanings. In particular,
a test that names the route is not evidence that it executed the resolved point.

## Seeds

A **seed** is one distinguishable way through the route: a specific combination of
branch outcomes, ending in a status code or a set of sinks. The walk collects the branch
points on each path and enumerates them.

```
U1  error_return@39=taken                             → 400 BadRequest              #5a6423a0
U2  error_return@39=not-taken, error_return@45=taken  → 403 Forbidden               #ca37457e
U3  error_return@39=not-taken, error_return@45=not-taken → db SaveOrder, ⇝ OrderPlaced  #31ba2067
```

The `#key` is stable across runs as long as the branch text does not change, so a seed can
be referred to by name in a spec, a case sheet or a review.

Seeds are the denominator flowtrace uses everywhere a percentage would otherwise be
guessed. A seed is either reachable from a black-box caller or it is not: a branch whose
deciding value comes only from a JWT claim or an injected dependency cannot be forced by an
API-level test, and `scaffold` and `cases` drop it into a footer instead of pretending
otherwise.

## Evidence tiers

`flowtrace cover --area <area>` puts the test evidence next to the seeds. Evidence is
whatever the fact sets already hold: a Playwright request to a URL, a Cypress
`cy.intercept`, an assertion inside a test that also names the route.

Four tiers, weakest first:

| tier | what it means |
|---|---|
| `none` | no executing test names this route |
| `skipped-only` | the only tests naming it are skipped |
| `route` | an executing test names the route |
| `path` / `disposition` | a test names the route *and* asserts something that pins this seed's branch outcome |

The load-bearing honesty is in the third row. An intercept proves the request reached the
route; it does not prove which way through it. So every seed of a route carries that
route's route-level evidence, and nothing is promoted to `path` without an assertion that
actually distinguishes one seed from another. flowtrace never reports a coverage percentage
it cannot point at a fact for.

### Calibrating a reader

`cover --packets <dir>` writes one packet per route: the seeds, the candidate tests and
their excerpts, and the two rules a promotion needs. A reader answers with one verdict
file per packet, and `cover --verdicts <dir>` merges those verdicts back, moving a seed
forward only when the merge accepts the claim. `flowtrace calibrate --golden <dir>
--verdicts <dir>` runs a reader's verdicts for a fixed golden set through that same merge
and reports, per packet, whether the levels, rejections and counts came out as the set's
reference says. A reader whose judgment drifts fails calibration before it moves a number.
The package ships a golden set built from the worked example under
`examples/demo-shop/calibration`.

## Areas

An **area** is a fixed list of route keys — the denominator of a coverage run, written by
hand and committed. See [../areas/README.md](../areas/README.md).

## Affected

`flowtrace affected --diff <range> --area <area>` intersects a diff with the forward walk:
which routes in the area does this change reach, and which specs hold evidence for those
routes. It prints the specs to run, and — the part a coverage report cannot give you — the
affected routes that hold *no* evidence at all, at the moment of the diff.

Widening is always a printed rung, never a silent one. If the selection is too large a
share of the suite, if a fact set is stale, if a changed file sits under no known project,
flowtrace refuses the narrow answer and says to run everything, with the reason on stderr.

The walk runs from a route into the backend, so it never reaches a web caller. Thus a changed
web source file that holds a `gateway_call` also selects each route of the universe that
`join` matches the call to, with the configured aliases. The route row names the web file.

`affected` reads the diff at the top level of the git checkout that holds the backend root.
Each changed path goes to the configured repository with the longest root that holds it. A
`web` repository whose root is in another git checkout is read there too, one read for each
such checkout, in the same mode and with the same range text. Only a path that a `web`
repository owns counts. If git cannot read that checkout, the reason line
`checkout-not-read [<repo id>]: <cause>` names each `web` repository of it, and nothing else
changes.

A path under no configured root selects no route, also when the backend holds a file at the
same relative path. It keeps each whole-suite answer of a backend file: `no-facts`,
`config-only` for a configuration or generated file, `unindexed` for a controller file, and
`out-of-scope` with `--dotnet-filter` for a `.cs` file. Otherwise it gets the reason line
`unmapped: <path> — no configured root holds this path, so it selects nothing`. Two answers
change, because each removes a false owner. A spec file under no configured root is no changed
spec, so the run exits 3, not 0. With `--dotnet-filter`, a `.cs` file of another configured
repository is not `out-of-scope`, because the filter reads only the backend repository.

The `unindexed` rung and the `shared-dependency` lines match a changed file by its repository
and its path, as the route walk does. So a route fact of one repository never hides a changed
controller of another at the same relative path: that controller gets `unindexed` for its own
repository and exit 4. A class that a file of one repository declares gives no
`shared-dependency` line for a changed file of another. The injectors of a changed class still
count by its name in every repository, because a library and its consumer bind and inject
across repositories. These two answers change in each layout. They are the one exception to the
rule that a run with the backend root at the top level of its checkout keeps its earlier
report.

A changed production source path that holds a literal backslash gets the `source-path` rung.
The rung applies to its repository, for a controller and for any other source file. The run
exits 4. The fact format cannot keep a backslash, so no route matches that path exactly, and
the suite runs whole. The reason line names the path. This holds next to a changed file that
does match a route. It also holds with `--dotnet-filter`, which then prints no expression.
Paths of other classes (spec, configuration, generated) keep their earlier answers.
