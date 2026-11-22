### Extraction

- A constructor dependency whose type is a closed generic interface, such as
  `IRequestHandler<ChartQuery, ChartResult>`, no longer stops the walk at "unresolved-target".
  `extract` keeps the closed type in `di_binding` for the two-type `AddScoped`, `AddTransient`,
  `AddSingleton` and `Register` forms. It also adds an `iface_impl` fact with the closed key for
  each class that declares the interface. A closed type matches by its type arguments in order,
  so spacing does not matter. A bare interface name is no evidence of a closed match.
- Run `extract` and then `join` again with this version. A fact set that an older version wrote
  has no closed key, so those receivers stay unresolved until it is regenerated.

### The walk

- With no registration for a closed interface, `trace` and `routes-of` follow each class that
  declares exactly that interface as an `interface_fanout` edge. A registration still wins. The
  walk keeps the first sixteen classes by name and reports the rest as a `fan-out-cap` stop, and
  each such edge counts as inferred evidence. If a closed interface has no registration and no
  declaring class, it stays unresolved. A namespace qualifier in its spelling does not change this.
