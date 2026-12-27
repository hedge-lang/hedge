# 0014. The MIR is an analysis IR: it decides ownership and hands codegen a drop plan

- Status: Accepted
- Date: 2026-12-27

## Context

[ADR 0002](0002-cfg-mir-nll-borrow-checking.md) commits to a control-flow-graph
IR with non-lexical borrow checking, drop-point computation and optimization over
it. What exists falls short of that:

- The graph's blocks hold typed-AST statements. An `if` in value position does
  not fork it, and it has no back-edges.
- Move checking does not use the graph. It walks the AST separately and merges
  branch states by hand.
- The graph builder, the move checker, the borrow checker and the lowering pass
  each resolve names to bindings again, with their own scope stacks.
- The borrow checker recognizes borrows by syntax: a `&mut` initializer or a
  reference pattern. A borrow returned from a call or stored in an enum payload is
  not tracked, and one stored in an array is tracked only when destructured.
- Only borrows are checked against borrows. A value can be moved, read or assigned
  while a conflicting borrow of it is live, and a reference can outlive the block
  that owns its referent.

Drop placement has the most visible gaps. A value whose type implements `Drop` is
currently lost, or dropped at the wrong point, in each of these cases:

| Case                                                      | Today                                    |
| --------------------------------------------------------- | ---------------------------------------- |
| `let mut x`, or overwriting any place                     | never dropped                            |
| A payload bound, or left unbound, by a `match` arm        | never dropped                            |
| Fields a parameter pattern leaves unbound                 | never dropped                            |
| A temporary or discarded result: `make();`                | never dropped                            |
| An error thrown after `x` is created and before `x` moves | `x` is never dropped                     |
| An error thrown by a later argument: `take(x, fails())`   | `x` is never dropped                     |
| `if c { take(x); }` where `c` is false                    | dropped after the `if`, not at scope end |

[Drop & RAII](../../specification/0007-drop-and-raii.md) requires drops at scope
end on every exit path, thrown errors included. It does not yet say when a
temporary or an overwritten value is dropped.

These share one cause: ownership is inferred from syntax, one form at a time.
Loops, `break`, `?` and the never type (roadmap Slice 6) would each add forms to
every one of these passes.

## Decision

### 1. The MIR is used for analysis only

The typed AST is lowered to a MIR for each function body. The MIR has two
outputs: diagnostics, and a **drop plan** consumed by the JSIM lowering.
JavaScript is still generated from the typed AST. The JSIM lowering makes no
ownership decision of its own; it does what the plan says.

Optimization does not run on the MIR, since nothing is generated from it. This
narrows ADR 0002, which expected the graph to carry optimization as well.

The MIR is a new layer, `mir`, between `semantics` and `ownership`.

### 2. Shape

A body has locals (parameters, bindings, temporaries and the return value) and
basic blocks. A block is a list of statements and one terminator.

- An operand is `Copy(place)`, `Move(place)` or a constant. Whether a use moves
  is decided once, when the MIR is built.
- Every intermediate value with something to release, or that holds a reference,
  is a named temporary. Evaluation order is the order of statements.
- `if`, `match`, `&&`, `||`, early return, loops, `break`, `continue` and `?`
  are all edges. Value position and statement position lower the same way: both
  assign to a local.
- Any operation that can throw ends its block, with a second edge to cleanup.
  This covers calls, disposal, checked indexing and integer division.
- A place is a local and a list of projections. The projections of
  `ownership/place.ts` are kept, and `Variant` is added for enum payloads. A
  constant index on a fixed-length array lowers to `Element`, so it is as precise
  as a field.
- The end of a local's scope is a statement.
- Every statement and terminator carries the `tokenId` it came from.

### 3. Bindings are resolved once

The analyzer already resolves every name. It records the result in
`SemanticFacts`, as a map from the use's `tokenId` to its `BindingId`. The MIR
builder and the JSIM lowering read that map, and the other scope stacks are
deleted.

### 4. Lifetimes survive analysis

`Semantics.Type` currently erases lifetimes, so a call result cannot be tied to
the argument it borrows from. Reference types will keep their resolved lifetime,
and struct and enum types their lifetime arguments, both after elision. Type
equality ignores them. Only the MIR reads them.

### 5. Borrow checking

Borrow checking follows ADR 0002: each reference position in a local's type has a
region, which is a set of points in the graph.

- Assignments and calls add constraints between regions. A call uses the callee's
  signature alone, never its body. Regions behind `&mut` are invariant.
- A loan is live where its region is live. It does not matter how the reference
  got there, so results, arrays, structs, payloads and pattern bindings need no
  rules of their own.
- Every access is checked against live loans of overlapping places, and a move, a
  drop and the end of a local's scope are accesses. This one rule covers borrow
  against borrow, move, read and assignment.
- Dropping a value counts as a use of the references it holds only if there is a
  `Drop` implementation to run.
- The mutable borrow taken for a method receiver begins at the call, not when the
  receiver is evaluated, so `c.add(c.get())` stays valid.

### 6. Move checking

Move checking is a forward dataflow over places. Each place is owned, moved, or
owned on some paths only. The cleanup edges take part, so the analysis knows what
is still owned if an operation throws.

The limits on what may be moved are checked on `Move` operands: not out of a type
that implements `Drop`, not through a reference, and not from a dynamic index.
They therefore hold in every pattern position.

A callee owns its arguments once it is entered. A moved argument therefore
belongs to the caller until every argument has been evaluated.

### 7. The drop plan

The plan gives each owning local, temporaries included, exactly one release form.

| Form       | Used when                                                            | Emitted as                            |
| ---------- | -------------------------------------------------------------------- | ------------------------------------- |
| **None**   | nothing to release, or moved with no throwing operation before it    | plain declaration                     |
| **Direct** | immutable, and never moved from                                      | `using x = ...`                       |
| **Guard**  | everything else: `mut`, conditionally moved, partially moved, thrown | `using` on a guard beside the binding |

A guard is an object whose `[Symbol.dispose]` reads the binding when it runs:

```ts
const x = open();
let xOwned = true;
using xGuard = {
  [Symbol.dispose]() {
    if (xOwned) x[Symbol.dispose]();
  },
};
```

- A place gets a flag only if it is owned at some exits and moved at others. A
  `mut` binding that is never moved gets a guard with no flag. A partially moved
  binding gets one guard, which releases its remaining places in order.
- The flag is cleared when ownership passes: after the arguments are evaluated,
  immediately before the call. A later argument that can throw is evaluated into
  a temporary first.
- Because the guard is itself a `using` declaration, it keeps the binding's
  position in the drop order, runs on every exit, and reports a second error as a
  `SuppressedError`. No `finally` blocks are generated.
- Assigning to a place that still owns a value evaluates the new value, stores
  it, then disposes the old one. This includes fields and writes through `&mut`.
- A temporary that nothing takes ownership of is dropped at the end of its
  statement.

This narrows [ADR 0003](0003-deterministic-drop-via-symbol-dispose.md), which
states that `using` cannot express drop flags. It cannot on the value itself; it
can on a guard. Explicit dispose calls remain only for overwriting.

Attributing a conditional drop to the branch that did not move the value is
abandoned. It drops too early, and it does not extend to loops.

### 8. Functions with errors

A function whose analysis reported an error is not lowered to a MIR. Every other
function is checked, so an unrelated type error does not hide ownership errors.

### 9. Migration

Each step is separately mergeable, and each deletes what it replaces.

1. Record binding resolutions; delete the duplicate scope stacks.
2. Keep lifetimes in semantic types.
3. Add the MIR builder, a textual dump and a verifier that rejects malformed
   bodies.
4. Replace move checking.
5. Replace borrow checking.
6. Replace drop placement with the drop plan.

In steps 4 and 5 the old and new checkers run side by side in tests, over the
conformance corpus and mutated copies of it. Each difference is either a defect
to fix or an intended change with a test. The old checker is deleted in the same
change that switches over; the two are never both shipped.

Step 6 is tested by injecting a throw at each operation of a program in turn. In
every run, each value must be released exactly once, in the specified order.

## Alternatives considered

- **Generate JavaScript from the MIR.** There would be one lowering path, and
  drops would be placed directly. Rejected: `if`, `match` and loops would have to
  be reconstructed from a graph, and readable output is a goal. The cost of the
  chosen design is the drop plan, a contract that two passes must agree on.
- **Extend the existing passes.** Smallest next step. Rejected: every gap in the
  Context table needs its own change in up to four passes, and loops need a
  fixpoint that an AST walk does not provide.
- **Location-sensitive regions.** They accept a few more programs, such as
  returning a borrow on one path and re-borrowing on another. Deferred: the MIR
  and its constraints would be the same, so the solver can be replaced later.
- **`DisposableStack` in place of guards.** Rejected: a registered value cannot be
  given up individually, which is exactly what a move requires.
- **`try`/`finally` in place of guards.** Rejected: it nests once per binding,
  hoists declarations out of their block, and has to build `SuppressedError` by
  hand.
- **Leave values unprotected when an error is thrown before a move.** Output would
  be shorter. Rejected: the specification promises cleanup on thrown errors, and
  resource leaks on error paths are what `Drop` exists to prevent.

## Consequences

- Slice 6 adds edges to the MIR builder. The checkers and the drop plan do not
  change for loops, `break` or `?`.
- Conditional partial moves, moves out of a `mut` binding and re-initialization of
  a moved field become supported. All three are rejected today.
- Some accepted programs become errors, because their borrows were not tracked.
- Output grows where a value with a `Drop` implementation is moved after an
  operation that can throw: a flag and a guard. This is common for resources.
  Values with nothing to release are unaffected.
- Expressions holding a droppable temporary need statements of their own, which
  hoists more code out of expression position.
- `--warn-drop-flags` starts to report, since flags become reachable. It covers
  flags that exist only because an operation can throw.
- Specification changes, made with the step that implements them:
  [Drop & RAII](../../specification/0007-drop-and-raii.md) must define when
  temporaries and overwritten values are dropped, and when an argument changes
  owner; [Borrowing](../../specification/0005-borrows.md) must define when a
  method receiver's borrow begins.
- `ROADMAP.md`'s pipeline row must show the MIR beside the typed AST, not between
  it and the JS AST.
- Closures and `async` are not designed here. A closure is expected to be a value
  that takes its captures as operands, with its own body. Borrows held across
  `await` need their own decision.
- Item checks that are not about control flow stay in the analyzer: a method
  naming a local of an enclosing function, and a function declared inside a
  constant's initializer.
