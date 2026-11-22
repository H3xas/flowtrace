### Extraction

- A constructor dependency whose type is a closed generic interface, such as
  `IRequestHandler<ChartQuery, ChartResult>`, no longer stops the walk at "unresolved-target".
  `extract` keeps the closed type in `di_binding` for the two-type `AddScoped`, `AddTransient`,
  `AddSingleton` and `Register` forms. It also adds an `iface_impl` fact with the closed key for
  each class that declares the interface. A closed type matches by its type arguments in order,
  so spacing does not matter. A bare interface name is no evidence of a closed match.
- A call on a local variable that a field supplies, directly, through a cast or through a
  conditional with a field on each arm, now gives one `method_call` fact for each field. The
  method must use the local in no other way. The local has one declaration with that value. Every
  other occurrence of its name is the receiver of a call written `name.`, `name?.` or `name!.`,
  with or without a type-argument list and with or without `@`. Each such call comes after the
  declaration, inside its block, outside the condition of a control statement and outside every
  conditional arm, so a call in an `if` branch, a `switch` case, `?:`, `&&`, `||`, `??` or `?.`
  gives no fact. Any other occurrence gives no fact for the local anywhere in the method,
  including the calls before it. Such an occurrence is an assignment, a first assignment after a
  declaration with no value, an argument, a reference or `out` use, a null check, a
  deconstruction, a second declaration, a lambda parameter, a member of the same name, or a name
  in an interpolated string. A source field named without `this.` gives no fact if a parameter or
  a local of the method can hide it.
- Run `extract` and then `join` again with this version. A fact set that an older version wrote
  has no closed key, so those receivers stay unresolved until it is regenerated.

### The walk

- With no registration for a closed interface, `trace` and `routes-of` follow each class that
  declares exactly that interface as an `interface_fanout` edge. A registration still wins. The
  walk keeps the first sixteen classes by name and reports the rest as a `fan-out-cap` stop, and
  each such edge counts as inferred evidence. If a closed interface has no registration and no
  declaring class, it stays unresolved. A namespace qualifier in its spelling does not change this.
