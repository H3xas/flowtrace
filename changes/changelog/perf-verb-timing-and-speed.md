### `routes-of`

- `--time-budget <seconds>` limits a query to that many seconds from the start of the process.
  The default is 60, and the value is a whole number of at least 1. A query that reaches the
  limit exits 4 with an incomplete result. `completeness.limit` names the limit,
  `completeness.routesUnexamined` counts the routes that the query did not examine, and the
  result lists the routes proven before the stop. A listed route whose coverage did not finish
  has no `coverage`.
- A walk that reaches its node safety budget no longer empties the result. The result names
  each stopped walk and lists the routes that the complete walks reach, with exit 4. A path
  without repository-relative provenance still gives no route set.
- A complete answer is byte-identical to the answer of the earlier version.

### Facts

- The fact header records `dirtyScope`: the root of the repository and its configured
  `srcSubpath`, `cypressSubpath` and `featureRoots` folders. A later command reports the facts
  as behind the working tree only for a change inside that scope. A fact set without
  `dirtyScope` is compared against the whole working tree, as before.

### Code index lookups

- The query verbs keep the answers of the index in `out/scout-cache/`, one file for each
  indexed root. A later verb on the same `out` directory reads a kept answer and starts no
  process for that lookup. A new index generation, another scout binary or another `SCOUT_`
  variable makes the lookup run again. The verb output does not change.
- If the lookup limit is more than 1, each pass sends the lookups of one root to one `batch`
  process of the index. If the index refuses the batch or gives no valid record, each lookup
  of that root runs as its own process for the rest of the invocation.

### Extraction

- When `extract` starts, it also starts the Playwright title listing of each repository. The
  listing runs while the other repositories parse. The facts and the messages do not change.

### Performance

- Each command loads only the modules of its own verb. On a Node version with a module compile
  cache, flowtrace turns the cache on, in the Node default folder or the folder that
  `NODE_COMPILE_CACHE` names. `NODE_DISABLE_COMPILE_CACHE` turns it off.

### Repository

- `bench/timing.mjs` times a list of verbs against one configuration, with one warm-up run,
  the median of the measured runs and the time of the child processes that each verb starts.
- The single-file bundler inlines a dynamic `import()` with one literal relative specifier and
  refuses every other form.
