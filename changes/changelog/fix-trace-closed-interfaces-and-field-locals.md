### Extraction

- A constructor dependency whose type is a closed generic interface, such as
  `IRequestHandler<ChartQuery, ChartResult>`, no longer stops the walk at "unresolved-target".
  `extract` keeps the closed type in `di_binding` for the two-type `AddScoped`, `AddTransient`,
  `AddSingleton` and `Register` forms. It also adds an `iface_impl` fact with the closed key for
  each class that declares the interface. A closed type matches by its type arguments in order,
  so spacing does not matter. A bare interface name is no evidence of a closed match.
- A call on a local variable that a field supplies, directly, through a cast or through a
  conditional with a field on each arm, now gives one `method_call` fact for each field. The
  field can reach the local in its declaration or in the first assignment after a declaration with
  no value. The call can use `.`, `?.` or `!.`, with or without a type-argument list. A later
  write to the local, the end of its block and the end of its method end the link. An increment
  or a decrement is a write. A deconstruction target that is the local itself, such as
  `(shaper, terms) = ...`, `(@shaper, terms) = ...` or `(shaper!, terms) = ...`, is a write.
  So is a reference alias made with `ref`, also inside a conditional. A write takes effect
  after the value it assigns. A call in that value, as in
  `(shaper, result) = (other, shaper.Apply(terms))`, still gives its fact. A lambda, an
  anonymous method or a query in the value is the exception, because it runs after the write.
  A reference argument, as in `Update(ref shaper, shaper.Apply(terms))`, writes after the
  last argument is evaluated. A name that a target only reads, such as the index in
  `(cache[shaper], count) = ...`, is no write. A member of an object initializer that has the
  name, as in `new Options { shaper = value }`, is no write either. An element of an array
  initializer, as in `new[] { shaper = value }`, is a write.
- Run `extract` and then `join` again with this version. A fact set that an older version wrote
  has no closed key, so those receivers stay unresolved until it is regenerated.

### The walk

- With no registration for a closed interface, `trace` and `routes-of` follow each class that
  declares exactly that interface as an `interface_fanout` edge. A registration still wins. The
  walk keeps the first sixteen classes by name and reports the rest as a `fan-out-cap` stop, and
  each such edge counts as inferred evidence. If a closed interface has no registration and no
  declaring class, it stays unresolved. A namespace qualifier in its spelling does not change this.
