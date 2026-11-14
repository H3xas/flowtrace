# bench

The runnable side of [docs/benchmarks](../docs/benchmarks/README.md): how to put the existing
verbs on a pinned corpus and time them. No framework, no new code — the verbs under test are the
shipped ones and everything below is a command you can read.

```
bench/
  corpus.lock     the pinned corpora; the anchor every results document must agree with
  corpora/        clones, one per pinned corpus (gitignored)
  truth/          sealed truth files + manifest.json, written before any arm runs
```

## Fetch and verify a corpus

Clone at the pin, then check the sha against `corpus.lock` before running anything — a clone that does not match the lock is not the corpus the numbers were measured on.

```
mkdir -p bench/corpora
git clone https://github.com/dotnet-architecture/eShopOnWeb bench/corpora/eshoponweb
git -C bench/corpora/eshoponweb checkout 4da8212117e87d808d4bbc7da6286fd2147ce606
git -C bench/corpora/eshoponweb rev-parse HEAD
grep eshoponweb bench/corpus.lock
```

The two shas must be identical. `affected` reads diffs through `git`, so keep the checkout a real
git repository, not a tarball. Leave `origin` only if you intend to re-pin: a benchmark run
removes it so nothing can drift mid-run.

## Point the verbs at it

`demo-shop` ships a config and needs none written:

```
node bin/flowtrace.js extract --config examples/demo-shop/flowtrace.config.json
node bin/flowtrace.js join    --config examples/demo-shop/flowtrace.config.json
```

For a cloned corpus, write one config beside the clone. This covers the pinned ASP.NET Core corpus, whose projects live under `src/`:

```json
{
  "out": "out",
  "repos": [
    { "id": "eshop", "kind": "backend", "root": "corpora/eshoponweb/src", "role": ["api"] }
  ]
}
```

Save it as `bench/eshoponweb.config.json` — config paths resolve relative to the config file. Then:

```
node bin/flowtrace.js extract --config bench/eshoponweb.config.json
node bin/flowtrace.js join    --config bench/eshoponweb.config.json
node bin/flowtrace.js trace "<route key>" --config bench/eshoponweb.config.json --json
```

`flowtrace --help` lists every verb and flag; the task table in
[methodology.md](../docs/benchmarks/methodology.md) says which verb answers which task.

## Time them

[`hyperfine`](https://github.com/sharkdp/hyperfine) is the suggested timer: it separates warm-up from measured runs, which is exactly the cold/warm split the methodology requires.

```
# cold: one measured run per fresh index, warm-up disabled
hyperfine --warmup 0 --runs 1 \
  'node bin/flowtrace.js trace "<route key>" --config bench/eshoponweb.config.json --json'

# warm: one warm-up, then the median of three
hyperfine --warmup 1 --runs 3 \
  'node bin/flowtrace.js trace "<route key>" --config bench/eshoponweb.config.json --json'
```

Setup cost — the `extract` and `join` passes, and any peer's install and index build — is timed the same way but reported in its own table, never amortised into a query time.

Payload is measured on stdout exactly as captured — separately from the timing run, with no formatter in between:

```
node bin/flowtrace.js trace "<route key>" --config bench/eshoponweb.config.json --json | wc -c
```

## Before publishing a number

1. The corpus sha matches `corpus.lock`.
2. The truth for that task was sealed *before* the run, and its sha256 has not moved.
3. The environment block in [methodology.md](../docs/benchmarks/methodology.md) is filled in —
   de-identified host description, runtime versions, every command, and the corpus shas.
4. The result lands in `docs/benchmarks/results/<yyyy-mm>.md`, next to its environment block,
   never in a README or a commit message on its own.

## Verb timing

`bench/timing.mjs` is the repeatable timing protocol for one machine and one workspace. It runs
each verb of a list against one configuration. It records the wall time of each verb and the time
of the child processes that the verb starts. A change can then show its before and after numbers
on the same tree.

```
node bench/timing.mjs --config <flowtrace.config.json> --verbs <verbs.txt> --runs 5 \
  [--cli <path to bin/flowtrace.js>] [--cpu-prof <dir>] [--focus <fn,...>] [--out <file>]
```

- `--verbs` names a file with one verb command line for each line: the arguments after
  `flowtrace`, with shell-style quotes. Blank lines and lines that start with `#` are not read.
  Each run gets `--config <file>` unless its line names `--config`, and runs in the folder of the
  configuration file.
- `--cli` selects the CLI to time. The default is the `bin/flowtrace.js` of this checkout. To time
  an older version, export it and point `--cli` at its copy:
  `git archive <ref> | tar -x -C <dir>`, then `--cli <dir>/bin/flowtrace.js`.
- `--out` writes the JSON document to a file. Without it, the document goes to stdout.

### Runs and medians

For each verb, the tool makes one warm-up run first. The warm-up is recorded under `warmup` and is
not one of the measured runs. Then it makes `--runs` measured runs, one after the other. Each
median is the middle value of the measured runs, or the mean of the two middle values for an even
run count. Use the same run count for the two sides of a comparison.

### The load average

The tool records the load average of the machine (`os.loadavg()`, the 1, 5 and 15 minute values)
before the first run and after the last run, as `loadAverage.start` and `loadAverage.end`. A
comparison whose two sides ran at a very different load average is not a fair comparison. Run the
two sides again.

### Child processes

A preload, `bench/timing-preload.cjs`, wraps the start functions of `node:child_process` in each
verb process. It puts each child in one class:

| Class | Child |
|---|---|
| `git` | a `git` or `git.exe` binary |
| `scout` | the scout binary that the configuration names (`scout.bin`, else `FLOWTRACE_SCOUT_BIN`) |
| `playwright` | a Node child that runs a Playwright command-line entry from `node_modules` |
| `other` | any other child |

The time of a child runs from its start to its exit. The preload adds no listener to the streams of
a child, so the verb output, the exit status and the written files are the same as without it.

### JSON fields

| Field | Value |
|---|---|
| `schemaVersion` | `1` |
| `node`, `platform`, `arch` | the Node version and the platform of the run |
| `cli`, `config` | the CLI and the configuration file that the runs used |
| `runs` | the measured run count of each verb |
| `scoutBin` | the resolved scout binary, or `null` |
| `corpus` | for each configured repository: `id`, `root` and the `head` that `git rev-parse HEAD` gives before the runs, or `null` |
| `loadAverage.start`, `loadAverage.end` | the load average before the first run and after the last run |
| `verbs[].command` | the verb command line |
| `verbs[].warmup` | the warm-up run: `wallMs`, `exit`, `signal` |
| `verbs[].runs[]` | each measured run: `wallMs`, `exit`, `signal`, `stdoutSha256`, `stdoutBytes`, `stderrSha256`, and `children` with `count` and `ms` for each class |
| `verbs[].exits`, `verbs[].failures` | the exit status of each run, and the count of runs that did not exit 0 |
| `verbs[].median` | the median `wallMs`, and the median `count` and `ms` of each child class |
| `verbs[].profile` | with `--cpu-prof` only, see below |

The `stdoutSha256` values show if two sides of a comparison print the same bytes.

### CPU profile

With `--cpu-prof <dir>`, each measured run writes one CPU profile to
`<dir>/<NN>-<verb>/run-<k>/`, where `NN` is the line number of the verb in the list. Then
`verbs[].profile` gives the profile count and `topSelf`: the 10 functions with the most self time,
as milliseconds for each run. The self time of a function is the sum of the sample time deltas of
the samples that stopped in it. `--focus <fn,...>` adds `focus`: the inclusive time of each named
function, which is the time of the samples whose stack holds it, each sample counted once.

### Synthetic corpus

`bench/synth.mjs` writes a public workspace of a size that its arguments set:

```
node bench/synth.mjs --out <empty dir> [--routes 60] [--width 6] [--depth 4] [--fanout 2] \
  [--callers <routes/2>] [--scout <bin>]
```

- `mono/` is one git repository with two configured roots: `mono/api`, a C# backend with
  controllers, services and their `AddScoped` bindings, and `mono/web`, the TypeScript callers of
  the routes. The `web` root names the Cypress folder `mono/e2e` outside itself with
  `cypressSubpath: "../e2e"`.
- `ledger/` is a second, independent git repository with a small backend.
- Each route handler of `mono/api`, except each eighth, reaches the member `PermitGate.Allows`
  through `--depth` layers of `--width` services. Each service calls `--fanout` services of the
  next layer, so the paths from one route to the member share their subtrees. `synth.json` gives
  the arguments and the path count for each route. Use this member for the `routes-of` stress
  case: `flowtrace routes-of PermitGate.Allows --repo api`.
- `synth.area.txt` lists ten routes for the `--area` verbs. `flowtrace.config.json` configures the
  three roots. With `--scout <bin>`, it also sets `scout.bin` and `scout: true` on the backend
  roots. Build the scout index of each repository as `docs/scout.md` describes.

Each repository gets one snapshot with a fixed author, committer and date. The same arguments give
a byte-identical tree outside `.git`, and the same history.

`bench/scout-refuse-batch.sh` is a `scout.bin` wrapper for a batch comparison. With
`FLOWTRACE_REFUSE_BATCH=1` it answers `batch` as a build without that verb does. In each other case
it runs the binary that `FLOWTRACE_REAL_SCOUT_BIN` names (default `devscout`). Give both sides of
the comparison this wrapper, so that both sides pay the same wrapper cost.

### Numbers of a private workspace

The timing tool runs on any workspace. Numbers, corpus identities and outputs of a private
workspace stay out of this repository: do not put them in a source file, a results file or a
change message. Only numbers of a public corpus, such as the synthetic corpus or a corpus that
`corpus.lock` pins, go into `docs/benchmarks/results/`.
