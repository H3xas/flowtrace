### Changed defaults

- Changed default: trace JSON output (`trace --json`, `trace --graph` and `trace --area`) holds
  the whole bounded walk. `nodes.length` equals `stats.nodes`, `edges.length` equals
  `stats.edges`, and no node is a folded `{ id, ref }` stub. The `display.fold` key is no
  longer written. The terminal tree, `--mermaid` and `--html` still fold a repeated node.
  `--no-fold` is still accepted and gives the same JSON bytes.

### Fixes

- `affected` and `split` read changed paths from `git diff -z` and `git ls-files -z`. A path
  with a non-ASCII character, a quote, a backslash, a tab, a newline or a space at the start or
  end is named byte for byte, and no path is trimmed. Untracked paths are named from the top
  level of the working tree, as the diff names every other path. A `split` rename row keeps
  the old path in `oldPath`.

### Options

- `flowtrace --version` prints the package version and exits 0. It needs no configuration file
  and wins over a command and over `--help`. The single-file build prints the same version and
  writes it in `generatedFrom`.

### Configuration

- A new optional `readiness.areas` key names the area inventory that `readiness` reads when
  the command has no `--areas`. A relative value resolves against the folder of the
  configuration file, and an explicit `--areas` wins over the key.
