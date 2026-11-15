### Changed defaults

- Changed default: trace JSON output (`trace --json`, `trace --graph` and `trace --area`) holds
  the whole bounded walk. `nodes.length` equals `stats.nodes`, `edges.length` equals
  `stats.edges`, and no node is a folded `{ id, ref }` stub. The `display.fold` key is no
  longer written. The terminal tree, `--mermaid` and `--html` still fold a repeated node.
  `--no-fold` is still accepted and gives the same JSON bytes.
