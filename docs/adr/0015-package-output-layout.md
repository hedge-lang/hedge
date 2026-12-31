# 0015. A package's JavaScript layout is not part of its interface

- Status: Proposed
- Date: 2026-12-31

## Context

A package is a tree of modules, one per source file. The specification maps each
module to its own ES module, which makes the output's file layout something
consumers can depend on and requires imports, shared runtime code and load-order
handling.

## Decision

A package compiles to ES modules whose internal layout is not part of its
interface. The compiler currently emits one file. Consumers use only the
package's declared entry point.

Modules within a package may refer to each other freely. Loading the output
declares items and runs no user code other than the program's `main`. A cycle
among constants is a compile error. Reading a `static` during its own
initialization is a runtime error.

An exported name is determined by the item's path in the package, not by how the
output is arranged.

## Alternatives considered

- **One ES module per source module**: output that reads file for file, but more
  to build before a multi-module package runs. It remains available because the
  layout is not promised.
- **Leaving load behaviour to ES modules**: a program's meaning would depend on
  the layout.

## Consequences

The compiler must rename colliding items and order declarations. Output no longer
mirrors the source tree, so source maps matter more. Specification chapter 0018
changes.
