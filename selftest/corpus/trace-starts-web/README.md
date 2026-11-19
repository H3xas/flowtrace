# trace-starts-web

An invented React app that gives `trace --starts` web component starts. The worked example
`examples/demo-shop` has no web component fact, so this fixture supplies them.

- `src/StartPanel.tsx` declares `StartPanel` and renders the lazy binding.
- `src/DetailsPanel.tsx` declares `DetailsPanel` as its default export.
- `src/lazy-panels.tsx` binds `LazyDetailsPanel` with `lazy(() => import('./DetailsPanel'))`.
- `src/routes.tsx` routes both panels. A lazy binding stands for the component it loads only
  in a repository that holds a route tree. Without this file, `LazyDetailsPanel` resolves to
  its own binding.

The tests extract these sources into a scratch folder as the web repository
`trace-starts-web`. They do not store facts.
