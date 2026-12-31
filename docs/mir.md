# The MIR

The MIR is the control-flow graph built from each function body for ownership
analysis. No code is generated from it: JavaScript comes from the typed AST.
[ADR 0014](adr/0014-mir-for-ownership-analysis.md) records why it exists and
what it is meant to decide. This page describes what is built and how to read it.

## What exists today

| Part                                    | State                                 |
| --------------------------------------- | ------------------------------------- |
| Builder (`mir/build.ts`)                | Built                                 |
| Textual form (`mir/dump.ts`)            | Built                                 |
| Structural verifier (`mir/verify.ts`)   | Built                                 |
| Move checking (`move-analysis.ts`)      | Built                                 |
| Borrow checking on the MIR              | Not built; `ownership/` still does it |
| Drop plan consumed by the JSIM lowering | Not built                             |

`compile()` builds the MIR and checks moves on it, in every function that
analyzed without errors. Drop placement and borrow checking still walk the typed
AST.

## Bodies, locals and blocks

A **body** is one function or method. It has a list of locals and a list of
basic blocks.

The notation follows the Rust compiler's MIR dumps, for readers who know
them.

The MIR is a tree of typed objects, defined in `mir/ast.ts`, and every pass works
on those objects. The text shown on this page is a printout of them, made by
`dumpMir` for tests and debugging. Nothing reads it back.

A **local** is a numbered slot. `_0` holds the result, the parameters follow it,
and bindings and temporaries follow those. A temporary has no name. A parameter
written as a pattern arrives in an unnamed local and is then taken apart.

A **basic block**, written `bb0`, `bb1` and so on, is a run of statements
followed by one **terminator**. Control enters at the top, runs every statement,
and leaves only through the terminator, which names the blocks that can come
next. Execution starts at `bb0`.

This function:

```hedge
fn g(n: i32) {}
fn f(n: i32) -> i32 { if n > 0 { g(n); 1 } else { 0 } }
```

lowers `f` to:

```text
fn f(_1 n: i32) -> i32
  let _2: bool
  let _3: ()
  bb0:
    _2 = Gt(copy _1, const 0)
    if copy _2 -> bb1, else bb3
  bb1:
    _3 = call g(copy _1) -> bb2, unwind bb5
  bb2:
    end _3
    _0 = const 1
    goto -> bb4
  bb3:
    _0 = const 0
    goto -> bb4
  bb4:
    end _2
    end _1
    return
  bb5:
    resume
```

`bb1` and `bb3` are the two branches and `bb4` is where they meet. The call in
`bb1` can throw, so it ends its block and has two successors.

## Places and operands

A **place** is a local followed by zero or more projections.

| Written     | Meaning                                                    |
| ----------- | ---------------------------------------------------------- |
| `_1`        | The local itself                                           |
| `_1.name`   | A field; tuple positions are fields named `0`, `1` and on  |
| `(*_1)`     | What a reference points at                                 |
| `(_1 as A)` | The payload of an enum known to be variant `A`             |
| `_1[2]`     | A constant index of a fixed-length array, always in bounds |
| `_1[_2]`    | A computed index, held in a local                          |
| `_1[1..3]`  | The elements of a fixed-length array from 1 up to 3        |

An **operand** is what an instruction reads:

- `copy p` reads `p` and leaves it usable.
- `move p` takes the value out of `p`.
- `const c` is a literal or a function named outright.

Which of `copy` and `move` applies is decided by the type, once, when the MIR is
built.

## Statements

A statement cannot throw.

A `read` precedes a `match` or a destructuring `let` of a place, which has to
hold a value even when no pattern takes anything from it.
An `into` precedes a store to part of a value, which needs everything around that
part to still be there.

| Written        | Meaning                          |
| -------------- | -------------------------------- |
| `_2 = <value>` | Store a value                    |
| `read _1`      | `_1` is looked at in place       |
| `into _1.a`    | A store inside `_1.a` comes next |
| `end _2`       | The scope of `_2` ends here      |

A value is an operand, a reference (`&p`, `&mut p`), an operator such as
`Gt(a, b)`, or a constructed struct, variant, array, tuple or range.

## Terminators

| Written                             | Meaning                                |
| ----------------------------------- | -------------------------------------- |
| `goto -> bb4`                       | Continue at `bb4`                      |
| `if copy _2 -> bb1, else bb3`       | Branch on a `bool`                     |
| `if _1 is A -> bb1, else bb4`       | A pattern asking which variant         |
| `if _1 == const 1 -> bb1, else bb2` | A pattern comparing (`==`, `>=`, `<=`) |
| `<operation> -> bb2, unwind bb5`    | An operation that can throw            |
| `return`                            | Return `_0`                            |
| `resume`                            | Pass a thrown error to the caller      |

The operations that can throw are:

- `_3 = call g(..)`, a function or method call;
- `_4 = copy _1[_2]`, a read through a computed index;
- `check p`, a bounds check ahead of reads that are written separately;
- `_0 = Div(..)` or `Rem(..)` on integers;
- `drop p`, which releases what `p` holds, if it still holds it;
- `replace p = v`, which stores `v` and releases what was there.

## Thrown errors and drops

The first successor of a throwing operation is the normal path. The `unwind`
successor is the path taken if it throws. That path drops and ends whatever is
live at that point, latest first, and finishes at `resume`. Where nothing needs
dropping it goes to `resume` directly.

The blocks of the body come first, then the `return` block, then `resume`, then
the unwinding blocks. Unwinding paths that end the same way share blocks.

A `drop` is written wherever a value with something to release goes out of
scope, including one that was moved earlier. Its meaning is "release if still
held". Deciding which drops are needed is the job of the drop plan, which is not
built.

## How constructs lower

**`if`, `&&`, `||`.** A branch on the condition, a block or more for each side,
and a join. `&&` and `||` evaluate the right side only on the side where the
left leaves the result open.

**`match`, `if let`.** Each arm asks its questions of the scrutinee in order.
The first answer of "no" goes to the next arm. Names are bound only after every
question of the pattern has passed. The last arm that can be reached is not
tested.

```hedge
enum E { A(i32), B }
fn f(e: E) -> i32 { match e { E::A(x) if x > 0 => x, _ => 0 } }
```

```text
fn f(_1 e: E) -> i32
  let _2: bool
  let _3 x: i32
  bb0:
    if _1 is A -> bb1, else bb4
  bb1:
    _2 = Gt(copy (_1 as A).0, const 0)
    if copy _2 -> bb2, else bb3
  bb2:
    end _2
    _3 = copy (_1 as A).0
    _0 = copy _3
    end _3
    goto -> bb5
  bb3:
    end _2
    goto -> bb4
  bb4:
    _0 = const 0
    goto -> bb5
  bb5:
    end _1
    return
```

**Guards.** A guard reads each name where it was matched, so `x` above is
`(_1 as A).0` in `bb1` and `_3` is assigned only once the guard has passed. A
guard that fails has therefore moved nothing. A name that any alternative binds
by reference, or binds as `mut` with a `Copy` type, is bound before the guard,
since neither takes anything. A guard that assigns to such a `mut` name writes
the name and not the value that was matched.

**Or-patterns.** A `|` across a whole arm lowers each alternative in turn and
joins at the body. A nested `|` is tested once and joins before the next
question, so independent choices add blocks instead of multiplying them. Where
a name's place depends on the alternative, the `|` is told apart once more
before any of its names are bound, and a guard reads that name through a
temporary reference.

While testing such a `|`, the lowering notes in a `usize` temporary which
alternative passed, and binds from that note without asking the value again. A
guard can change the value in between, and testing a nested `|` a second time
would repeat every test inside it.

**`let` and parameters.** A plain name stores into its local. A pattern is
tested and bound as a `match` arm is, except that one of its alternatives must
match.

**Order of evaluation** is the order of statements. Where later code could change
something already read, the earlier value is first saved in a temporary.

## Verification

`verifyBody` rejects a body that names a block or a local that does not exist, or
that uses a local after its scope has ended. It does not check that a local is
assigned before it is read; that belongs to move analysis.

## Move checking

`ownership/move-analysis.ts` runs a forward dataflow over each body. For every
named local it records whether the value is held, unset, moved, or moved in part,
and which paths agree on that. A use of anything but a held value is reported
once. `ownership/move-limits.ts` holds the places a value may not be moved out
of: behind a reference, out of a type with a `Drop` impl, out of a `mut` binding
and out of an indexed element.

## Printing a body

After `npm run build`, a script can print any function:

```js
import { analyzeSource } from "./toolchain/compiler/dist/testing/analyze-source.js";
import { buildMir } from "./toolchain/compiler/dist/mir/build.js";
import { dumpMir } from "./toolchain/compiler/dist/mir/dump.js";

const source = "fn f(n: i32) -> i32 { n + 1 }";
const { program, facts, dropImplApplies } = analyzeSource(source);
for (const body of buildMir(program, facts, dropImplApplies).bodies) {
  console.log(dumpMir(body));
}
```

`analyzeSource` does not include the prelude, so a source that implements `Drop`
has to declare `trait Drop { fn drop(&mut self); }` itself.
