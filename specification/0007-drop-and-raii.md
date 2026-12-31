# Drop & RAII

A type may implement `Drop` to run cleanup when a value's lifetime ends: closing
a file, releasing a handle, flushing a buffer.[^resource-leak] Because Hedge runs
on JavaScript and does not manage memory by hand, `Drop` exists only for these
observable side effects, not for reclaiming memory.

## When Drop runs

A value is dropped at the end of its enclosing scope, and values in the same
scope are dropped in reverse order of declaration:

```hedge
{
  let a = File::open("a");   // dropped second
  let b = File::open("b");   // dropped first
}
```

A value that has been moved out is not dropped at the original site, since the
responsibility to drop it moved with it. To clean up before the end of scope,
drop the value explicitly:

```hedge
drop(a);   // runs cleanup now and marks a unbound
```

The `_` pattern moves nothing. After `let _ = a;`, `a` is still usable and is
dropped where it would have been.

Assigning over a value drops the old one, once the new value has been evaluated
and stored.

## Temporaries

A value that no binding owns is a temporary: a discarded result (`make();`, `let _ = make();`), or a new value that is only read or borrowed (`make().id`, `make().len()`, `make() == other`). A temporary is dropped at the end of its statement, and the temporaries of one statement are dropped in reverse order of creation.

An `if` condition, a match guard, a match arm and the final expression of a block each count as a statement here. Their temporaries are dropped as soon as their value is known, before the `if` body runs or the block's bindings are dropped.

The value tested by `match` or `if let` is dropped at the end of the whole statement, after the arm that ran, except for the parts that arm moved out.

A `let` that destructures a new value drops the parts it does not bind at the end of the `let`. A temporary that a binding borrows from is instead dropped with that binding, at the end of the scope. This applies when the pattern binds by reference (`let [&first, ..] = make_array();`) and when the type being bound holds a reference (`let r = make().as_ref();`).

## When ownership passes

A function owns its arguments once it is entered. Until then they belong to the caller: if evaluating a later argument throws, the caller drops the earlier temporaries, most recent first. The same holds for a method receiver taken by value, the operands of an operator that takes them by value, and the fields of a struct, enum variant or array literal that is not yet complete. Comparison operators only borrow their operands, so a temporary operand follows the rule for temporaries.

## Partial moves

A field of a struct, an element of a tuple struct, or an element of an array may be moved out of a binding on its own, by naming the place (`let f = o.a;`) or by destructuring (`let Outer { a, .. } = o;`, `let [x, ..] = arr;`). The binding is then partially moved: the moved places are no longer owned by it, and the rest remain usable. The binding keeps its position in the scope's drop order, and at that position it drops only the places that were not moved out, in the order a whole value would drop them:

```hedge
{
  let o = Outer { a: A::new(), b: B::new() };
  let f = o.a;   // o.b stays with o
}                // f dropped first, then o's remaining field b
```

A partially moved binding cannot be used as a whole, only through its remaining places. A type that implements `Drop` cannot be partially moved, because its `drop` would run against a value that is missing fields. A partial move may happen on only some control-flow paths; at the end of the scope, each place is dropped only if it was not moved on the path taken.

Assigning to a moved-out place of a `mut` binding fills it again: the assignment drops nothing, and the new value is dropped with the binding, at that place's usual position. Once every moved place is filled, the binding can be used as a whole again. Assigning over the whole binding drops only the places it still holds.

## Generated code

A scoped value lowers to `using` and a `[Symbol.dispose]` method, which runs the
cleanup at the end of the scope, including when the scope exits through a thrown
error:

```ts
using a = File.open("a"); // a[Symbol.dispose]() runs on the way out
```

## Conditional moves

When a value is moved on some control-flow paths but not others, whether it still
needs dropping is not known until runtime. The statically decided case, which is
the common one, carries no overhead; only the genuinely runtime-dependent case
adds a hidden boolean — a drop flag — to record whether cleanup is still owed:

```hedge
if cond { consume(a); }
// at scope end: drop a only if it was not consumed
```

A value that is always moved also needs a flag when an operation before the move
can throw, since it is then still owned on the way out.

`--warn-drop-flags` reports each site where a drop flag is emitted, for code that
needs to keep cleanup fully static.

## Failure in Drop

`Drop` is infallible by contract: `drop` returns nothing and is not expected to
throw. Cleanup that can fail does not belong in `Drop`, because a failure
occurring implicitly at scope exit cannot be handled. Fallible teardown is
exposed instead as an explicit `close()`, `flush()`, or `finish() -> Result` that
the caller runs and handles while it still can, leaving `Drop` as the best-effort
backstop.

A throw from `Drop` is treated as a panic. When it happens while another error is
already propagating, neither error is lost: lowering to `using` produces a
`SuppressedError` that wraps both. Async `Drop` behaves the same way through
`await using`.

## Crossing into JavaScript

A `Drop` value cannot be handed to JavaScript implicitly, since that would
surrender it to code that will not run its cleanup. It crosses through an explicit
conversion that gives up ownership and attaches `[Symbol.dispose]`, so the
JavaScript side can release it with `using`. In a debug build, a `Drop` value
that is garbage-collected without being disposed produces a leak warning, which
is a diagnostic and never a guarantee. See
[JavaScript Interactions](0003-javascript-interactions.md).

## Async cleanup

Cleanup that must await, such as an asynchronous flush or close, is an async
`Drop`, lowered to `[Symbol.asyncDispose]` and `await using`. A value with async
cleanup is async-tainted: it can be held only in an async context, where its
disposal can be awaited. See [Async](0019-async.md).

[^resource-leak]: [MaxListenersExceededWarning: node-fetch#1295](https://github.com/node-fetch/node-fetch/issues/1295), [MaxListenersExceededWarning: npm/cli#6763](https://github.com/npm/cli/issues/6763), [MaxListenersExceededWarning: nodejs/help#1051](https://github.com/nodejs/help/issues/1051)
