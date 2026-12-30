# Compiler coding standard

The compiler is written in TypeScript
([ADR 0001](adr/0001-compiler-in-typescript.md)) but must port cleanly to
Hedge for self-hosting (see [`ROADMAP.md`](../ROADMAP.md)). Write "Hedge-shaped
TypeScript": stay within the subset of TypeScript that maps directly onto Hedge.
This is binding from the first commit; retrofitting the discipline is a rewrite.

## Rules

- **Model data as discriminated unions**, tagged with a literal `kind`/`tag`
  field. These map 1:1 onto Hedge enums.
- **Exhaustive matching**: `switch` on the discriminant with a `never` default
  guard. No reliance on fall-through.
- **No TypeScript-only type-level magic** in compiler logic: no
  conditional/mapped/template-literal type gymnastics, nothing without a Hedge
  equivalent.
- **Explicit dispatch** over inheritance or `this`-polymorphism. Prefer free
  functions over data to method hierarchies.
- **Immutable-by-default data**; produce new values rather than mutating, except
  in clearly-scoped, performance-critical passes.
- **Errors are values** where it maps to Hedge's `Result`/diagnostics model;
  reserve `throw` for genuine internal-compiler-error bugs (ICEs).
- **No structural-typing tricks** that Hedge's nominal model cannot express.
- **Make an invalid use fail to type-check** where practical. Give each kind of
  ID its own type, give the result of a required step a different type from its
  input, and do not rely on a caller remembering to wrap or call something.

## Enforced in tooling

Encode what can be mechanical, so tooling enforces the standard where possible:

- `tsconfig`: `strict`, `noUncheckedIndexedAccess`, `noImplicitReturns`,
  `exactOptionalPropertyTypes`.
- oxlint: switch-exhaustiveness, no `any`, no non-null assertions, and restriction
  of the type-level features listed above.

## Module structure

- **Layers.** Each folder under `toolchain/compiler/src` belongs to one layer and
  imports only its own layer or a lower one. Lowest first: `assert`/`option`/
  `result`/`span`, `diagnostics`, `lexer`, `parser`, `semantics`, `ownership`,
  `optimization`, `jsim`, `codegen`, `prelude`, `driver`. This is also the order
  in which modules port to Hedge, since each depends only on modules already
  ported.
- **No import cycles**, type-only imports included. The exception is the four
  parser modules whose recursion is the grammar's own: `type`, `expression`,
  `statement` and `item`.
- **1500 lines per module**, tests excluded. Modules that predate the limit carry
  a named budget in `.oxlintrc.json`; a budget may be lowered, never raised.
- **One entry module per pass.** Other layers import that module and the pass's
  data types, not its internals.
- **No building a node of one AST by spreading a node of another**
  (`{ ...parserNode, type }`). It depends on structural typing; name the fields.
  Existing instances are debt to remove, not precedent.
- **A failed type has a reported error behind it.** Take the `ErrorType` that
  `emitError` returns. The named constants in `semantics/names.ts` are the only
  other source, and each says why nothing is reported at that point. Compare
  types with `typesAgree`; `typesEqual` is only for choosing an impl or an
  identity.

All but the "one entry module" and "no building a node" rules are enforced by
oxlint.

## Rationale

Every TypeScript-only idiom in the compiler is debt that comes due at self-host.
Constraining the code to a Hedge-shaped subset makes the eventual port a
translation rather than a rewrite.
