# Review instructions

Hedge is a Rust-inspired language that compiles to JavaScript, not WASM. The compiler is written in TypeScript and is meant to become self-hosted. Its users are Rust developers who expect Rust semantics on JavaScript runtimes.

Pipeline: lex, parse, semantic analysis, borrow check, optimize, JSIM lowering, codegen (JavaScript and `.d.ts`). JSIM is the AST between the semantic AST and code generation.

## What to report

In order of importance:

1. Miscompilation: emitted JavaScript that behaves differently from what the source means.
2. Soundness: a program the type checker or borrow checker accepts but should reject, or the reverse.
3. A compiler crash, or emitted JavaScript that fails to load.
4. A changed behavior with no test, including its edge and adversarial cases.
5. Disagreement with `specification/` or an accepted ADR in `docs/adr/`.

When a restriction is lifted, check every other code path that relied on it.

## What not to report

- Formatting, lint and type errors. Prettier, oxlint and `tsc` run as a required check.
- Complexity, duplication and parameter-count findings. Codacy and SonarCloud report these.

## Settled semantics

These are deliberate. Do not suggest changing them.

- Integer arithmetic wraps. `i32` division truncates toward zero through `|0`, never `Math.trunc`.
- Float division by zero follows IEEE 754, with no zero guard.
- There is no `as` cast. Conversions use `into`, `try_into` or named methods.
- `()` is `undefined` wherever it appears as a value.
- `&T` and `&mut T` are always `Copy`. A `&mut` reference lowers to a getter/setter cell over the borrowed place.
- There is no `Sized`.

## Comments and tests

- Comments explain why, not what. They do not cite issue numbers, except `TODO(Hedge-NNN):`, or give another language's behavior as the reason something is correct.
- A test title reads as a sentence after "it" and describes what the test asserts.
