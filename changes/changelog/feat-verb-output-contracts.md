### Changed defaults

- Changed default: trace JSON output (`trace --json`, `trace --graph` and `trace --area`) holds
  the whole bounded walk. `nodes.length` equals `stats.nodes`, `edges.length` equals
  `stats.edges`, and no node is a folded `{ id, ref }` stub. The `display.fold` key is no
  longer written. The terminal tree, `--mermaid` and `--html` still fold a repeated node.
  `--no-fold` is still accepted and gives the same JSON bytes.

### Fixes

- `affected` and `split` read changed paths from `git diff -z` and `git ls-files -z`. A path
  with a non-ASCII character, a quote, a backslash, a tab, a newline or a space at the start or
  end is named byte for byte. No path is trimmed. Untracked paths are named from the top
  level of the working tree, as the diff names every other path. A `split` rename row keeps
  the old path in `oldPath`. The `split` script stages each path from the top level of the
  working tree. If the configured repository root is a folder below it, the script still
  runs from the top level. The slice check reads the `tsconfig.json` of that root through
  the same paths.
- `affected` widens to the full suite and exits 4 for every changed production source path that
  holds a backslash, not only for a controller. The new `source-path` rung names the path and
  says that the fact format cannot keep a backslash for exact matching. It holds next to a
  changed file that matches a route. It also holds under `--json`, `--playwright-args` and
  `--dotnet-filter`, which then prints no expression. A controller with a backslash no longer
  gets the `unindexed` reason of no route fact.

### Options

- `flowtrace --version` prints the package version and exits 0. It needs no configuration file
  and wins over a command and over `--help`. The single-file build prints the same version and
  writes it in `generatedFrom`.

### Configuration

- A new optional `readiness.areas` key names the area inventory that `readiness` reads when
  the command has no `--areas`. A relative value resolves against the folder of the
  configuration file, and an explicit `--areas` wins over the key.

### The walk

- `trace --starts <file>` walks many starts in one process over one load of the facts and one
  trace index, and writes one JSON array with one record for each start, in file order. A
  resolved record is the single-start `--json` record plus a `start` field. An ambiguous start
  gives an `ambiguous` record with the sorted candidate list. `--start-match first|all` walks
  the first candidate or each one, and a `<start><TAB><file>` line walks the candidate that
  file declares. With `--require-complete` the exits follow `--area`.

### Next commands

- `affected`, `scope` and `cover` end their text output with one `next: flowtrace <args>`
  line for each command the report points at, and `--json` adds the same suggestions as
  `next: [{ argv, rule }]`. Each line quotes its arguments for a POSIX shell and repeats the
  run's `--area` value and `--config` path, so it runs back unchanged. Under
  `--playwright-args` and `--dotnet-filter` the lines go to stderr. Exit codes do not change.
  If coverage dropped since the baseline, the `check` line that `affected` suggests for an
  existing baseline exits 1 with the regression report, as `check` does.
