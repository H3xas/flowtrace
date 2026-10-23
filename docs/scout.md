# The optional code index

The walk reads facts first. When the facts say nothing about a class — an interface with no
registration in the extracted set, a call into a repository nobody configured — the node
prints `unresolved`, and that is a complete answer: flowtrace does not guess.

Configure a code index and it gets one more hop instead. flowtrace shells out to `scout`,
a standalone code-index CLI, for three questions:

| question | scout command | used by |
|---|---|---|
| what does this symbol reference? | `refs <symbol> --out` | `trace`, to continue past an unresolved node |
| who references this symbol? | `refs <symbol> --json` | `affected --dotnet-filter`, to find test classes |
| what does changing this file reach? | `impact <file> --hops N --json` | `affected --hops`, to widen a changed set |

## Pointing flowtrace at it

Either in the configuration file:

```json
"scout": { "bin": "devscout" }
```

or in the environment, which wins when the file omits the key:

```
export FLOWTRACE_SCOUT_BIN=devscout
```

The value is a path — absolute, or relative to the configuration file — or a bare command
name, which is looked up on `PATH` at spawn time. Nothing in flowtrace assumes an install
location.

Then mark the repositories the index covers:

```json
{ "id": "api", "kind": "backend", "root": "shop-api", "scout": true }
```

Only a repository with `scout: true` is ever consulted.

## Concurrent lookups

The query verbs that read the index run their lookups as child processes, a bounded number at
the same time. A walk that needs a lookup the cache does not hold answers it from the index in
the next pass, until a pass needs nothing new. The verb output does not change: the walk order,
the depth, the fan-out caps and the printed lines stay as they are.

Two inputs set the limit:

| input | meaning |
|---|---|
| `scout.concurrency` in the configuration file | the limit, when the file sets it |
| `FLOWTRACE_SCOUT_CONCURRENCY` in the environment | the limit, when the file does not set `scout.concurrency` |

The file value wins over the variable. A blank variable counts as absent. When neither sets the
limit, it is `min(8, os.availableParallelism())`. A limit of 1 runs one lookup at a time, which
gives the serial order back without a release. Each value must be an integer of at least 1, and
a value that is not one fails the configuration load with one message that names the key or the
variable, before any verb runs.

## Batches

If the limit is more than 1, each pass sends the lookups of one repository root to one `batch`
process of the index. Each stdin line is the JSON argument list of one lookup. The index writes
one record for each line. The record holds the exit status, stdout and stderr of the single
call. flowtrace reads each record with the rules of the single call. In the limit, a batch
counts as one process.

The `batch` verb of the index is Experimental. If `SCOUT_EXPERIMENTAL` does not name it, the
index refuses it. flowtrace gives the batch process its own `SCOUT_EXPERIMENTAL` list with
`batch` added. If the variable is unset or empty, the batch process gets `batch` alone. Each
single lookup gets the list as it is.

A batch gets the timeout of one lookup once for each line. The output limit of one lookup
applies to each record, to stdout and stderr together. Above the limit, the lookup gets the
overflow result of one lookup.

A valid record is one JSON object with these keys:

- `schema_version`, which is 1.
- `line`, the number of an input line.
- `argv`, equal to that input line.
- `exit`, an integer.
- `stdout` and `stderr`, two strings.

If a lookup has no valid record, it runs as its own process, with the rules of one lookup.
These cases give no valid record:

- an index without the verb, or with the verb switched off.
- a batch that stops by a signal, or by the timeout, or that cannot start.
- a missing record, two records for one line, and a record that does not parse.
- a stdout line longer than twice the output limit and 1 MiB.

If a batch gives no valid record, it counts as refused. After a refusal, the invocation sends
no more batches to that root. Each later lookup of that root runs as its own process. Other
roots keep their batches, and the next invocation tries a batch again. A limit of 1 sends no
batch.

## Answers kept between invocations

The query verbs keep the answers of the index in `out/scout-cache/`, one file for each indexed
root. A later verb on the same `out` directory reads a kept answer and starts no process for
that lookup. The verb output does not change.

The key of a kept answer has these parts:

- the resolved repository root.
- the argument list of the lookup.
- the `generation` of the root's published index record, `<git common directory>/scout/index-state.json`.
- the scout binary: its resolved path, its size and its modification time.
- each `SCOUT_` variable in the environment except `SCOUT_REGISTRY` and `SCOUT_CONTENT_DB`, which flowtrace sets.

A change of one part makes the lookup run again. The file holds a hash of the key, and no
environment value.

To keep an answer, flowtrace needs all of these:

- The process started, was not stopped by a signal or by the timeout, and did not write more than the output limit.
- The exit status is 0 or 3 for `refs --out`, `refs --json` and `impact`. A zero hit exits 3, so the reply decides whether the lookup is an answer.
- The reply is an answer, not a reply marked `unavailable`.
- stderr has no line `index for <repo> changed while this query ran`.

The index record is read at the first lookup of a root and again before the write. Some
records give no generation: a missing record, a record that does not parse, one of another
format or version, an in-progress marker, and a record without a generation. For such a
record, flowtrace keeps nothing for that root. If the generation changes during
the invocation, flowtrace keeps nothing for that root. A root outside git has no record, so
flowtrace keeps nothing for it.

Each file is written once, after the verb, to a temporary file that is then renamed. When two
invocations write at the same time, one complete file stays. A file that does not parse, or
has another format version, reads as empty and is replaced at the next write. A write keeps
only the answers of the current generation. A failed write is ignored.

To clear the cache, remove `out/scout-cache/`.

## Isolation

Every invocation runs with `SCOUT_REGISTRY` and `SCOUT_CONTENT_DB` forced to files under
flowtrace's own `out` directory, so a trace never reads or writes the index stores you use
interactively.

## Failure is not an error

The wrapper never throws. A missing binary, a repository with no index, a failed run and a
reply that is no whole answer all produce an empty edge list marked `unavailable`, and the
walk prints the node as unresolved with `graph: unavailable` beside it. A trace without an
index is a smaller trace, not a failed one.

An unknown symbol is an answer for an outbound lookup. The index says that it holds no such
symbol, and the edge list is empty and not marked `unavailable`. The node still has no graph
edges, but its stop reads `index-no-match` (or `not-declared` for a class that no
repository declares), not `provider-unavailable`. The inbound and impact lookups keep the
older rule: for them, a reply that names no match is marked `unavailable`.

A `refs --out` reply is an answer only in two forms. The first is the index's own
`no symbol matches` line. The second is an `outbound:` section in which each kind lists as
many rows as its header line shows. Any other reply, also one with exit 0, is a lookup that
the index did not answer. The `no symbol matches` line is an answer with exit 0 and with exit 3.
