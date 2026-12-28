---
applyTo: "toolchain/compiler/src/**/*.ts"
---

Follow [the compiler coding standard](../../docs/coding-standard.md). The code must port to Hedge, so report TypeScript that has no Hedge equivalent.

- Model data as discriminated unions and match them exhaustively, with `assertNever` in the default branch.
- Use free functions over data, not inheritance or `this` dispatch.
- Keep data immutable except in clearly scoped, performance-critical passes.
- Report user errors as diagnostics. `throw` is only for internal compiler errors.
- Avoid Node APIs, `instanceof`, `Symbol`, `WeakMap` and `Proxy` in compiler logic.
- A module imports only its own layer or a lower one. Lowest first: `assert`/`option`/`result`/`span`, `diagnostics`, `lexer`, `parser`, `semantics`, `ownership`, `optimization`, `jsim`, `codegen`, `prelude`, `driver`.
- Do not build a node of one AST by spreading a node of another.
- A failed type must have a reported error behind it.
