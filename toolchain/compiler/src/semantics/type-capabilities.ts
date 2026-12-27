import type * as Semantics from "./ast.js";

export type TypeCapability =
  "equality" | "ordering" | "arithmetic" | "bitwise" | "logical" | "copy";

const INTEGER_CAPS: ReadonlySet<TypeCapability> = new Set([
  "equality",
  "ordering",
  "arithmetic",
  "bitwise",
  "copy",
]);

const INTEGER_KINDS: readonly Semantics.PrimitiveIntegerTypeKind[] = [
  "PrimitiveI8Type",
  "PrimitiveI16Type",
  "PrimitiveI32Type",
  "PrimitiveI64Type",
  "PrimitiveIsizeType",
  "PrimitiveU8Type",
  "PrimitiveU16Type",
  "PrimitiveU32Type",
  "PrimitiveU64Type",
  "PrimitiveUsizeType",
];

/**
 * Static capability table for Slice-1 primitive types.
 * Slot for trait-based operator dispatch when traits land. Each entry will
 * become the set of traits the type implements. `StructType` has no entry,
 * so it is never `copy`. Every struct is move-only in Slice 1 (no `Copy`
 * derivation via all-fields-Copy-and-no-Drop yet; that needs the trait
 * machinery landing in Slice 4). `ArrayType` also has no entry - deliberately
 * never `Copy` even when its element type is, regardless of what a real
 * per-element Copy rule would say: a JS `Array`/`TypedArray` is itself a
 * reference type, so a naive "copy" (`const b = a;`) would alias the same
 * underlying storage rather than duplicating it, silently breaking Copy's
 * own value-semantics guarantee. Move-only sidesteps that hazard entirely
 * (only one binding can ever be live), at the cost of arrays needing the
 * same scope-end disposal story every other move-only type does - see
 * `codegen/generator.ts`'s array-disposal helper.
 *
 * `UnitType` is `copy`: it covers both a genuine zero-sized unit value and
 * the ambiguous placeholder type hard-coded onto Slice-1-not-yet-implemented
 * constructs (`TupleExpression`, `IndexExpression`, `MethodCallExpression`,
 * `ReferenceExpression`, `RangeExpression`, see `isAmbiguousUnitExpr` in
 * `type-equality.ts`). None of those constructs' codegen emits a `[Symbol.
 * dispose]` method, so without this entry `recordDrops` (ownership/move-
 * check.ts) would mark a `let`-bound value of one of these kinds for
 * scope-end `using`, producing a runtime `TypeError` on drop.
 *
 * Note: `copy` also suppresses use-after-move tracking for these same
 * constructs (see `useOrMove` in ownership/move-check.ts, the only other
 * `copy` call site); a `let`-bound Tuple/Index/MethodCall/Reference/Range
 * value can now be aliased across bindings without a move diagnostic, and
 * since their codegen lowers to JS reference types (arrays/objects), two
 * such bindings share the same underlying value. A real per-construct move
 * semantics design is still Slice 4+ work; this is an accepted interim gap,
 * not an intentional design choice.
 *
 * `UnitType` is also `equality`: every unit value is trivially equal to
 * every other. This only matters for the genuine-unit-value bucket above -
 * `inferBinaryType` (operators.ts) already skips the capability check
 * entirely for the ambiguous-placeholder bucket via `isAmbiguousUnitExpr`,
 * so this entry doesn't change those constructs' behavior at all.
 */
const TYPE_CAPABILITIES: ReadonlyMap<
  string,
  ReadonlySet<TypeCapability>
> = new Map<string, ReadonlySet<TypeCapability>>([
  ["PrimitiveBooleanType", new Set(["equality", "logical", "copy"])],
  ["PrimitiveCharType", new Set(["equality", "ordering", "copy"])],
  ["PrimitiveStringType", new Set(["equality", "copy"])],
  ["PrimitiveF32Type", new Set(["equality", "ordering", "arithmetic", "copy"])],
  ["PrimitiveF64Type", new Set(["equality", "ordering", "arithmetic", "copy"])],
  // Every unit value is trivially equal to every other, matching Rust's own
  // `()` (which implements `PartialEq`/`Eq` unconditionally).
  ["UnitType", new Set(["equality", "copy"])],
  // A reference is always Copy, regardless of what it points to - copying
  // `&T`/`&mut T` duplicates the reference itself (a pointer), never the
  // referent, and never changes ownership of the underlying value. Without
  // this entry, `recordDrops` (ownership/move-check.ts) would treat a
  // reference-typed parameter as move-only and mark it for scope-end
  // `using`, producing a runtime TypeError (plain values have no
  // `[Symbol.dispose]`).
  ["ReferenceType", new Set(["copy"])],
  // A bare generic-parameter type deliberately has no entry here, unlike
  // ReferenceType above: an uninstantiated `T` must stay move-only for move
  // tracking, since a real instantiation could always be a move-only type
  // (no trait bounds are checked yet, so nothing rules that out). The
  // *drop-generation* side of this (a generic-typed binding gets a
  // scope-end `using` it can't actually satisfy, since no witness-based
  // Drop exists yet) is a separate, narrower problem, handled directly in
  // `ownership/move-check.ts`'s `recordDrops` instead of here.
  ...INTEGER_KINDS.map((k): [string, ReadonlySet<TypeCapability>] => [
    k,
    INTEGER_CAPS,
  ]),
]);

export function hasCapability(
  type: Semantics.Type,
  cap: TypeCapability,
): boolean {
  return TYPE_CAPABILITIES.get(type.kind)?.has(cap) ?? false;
}

/**
 * Whether a primitive type satisfies the prelude `Eq` (total equality): every
 * type comparable with `==` except the raw floats, whose NaN breaks
 * reflexivity - `specification/0010-primitive-types.md` "Floating point"
 * makes `f32`/`f64` `PartialEq`/`PartialOrd` only. `PartialEq` itself is just
 * `hasCapability(type, "equality")`.
 */
export function primitiveImplementsEq(type: Semantics.Type): boolean {
  return (
    hasCapability(type, "equality") &&
    type.kind !== "PrimitiveF32Type" &&
    type.kind !== "PrimitiveF64Type"
  );
}

/**
 * Whether a primitive type satisfies the prelude `Ord` (total order): every
 * type comparable with `<` except the raw floats, mirroring
 * `primitiveImplementsEq`'s own split for the same NaN-breaks-reflexivity
 * reason - `specification/0010-primitive-types.md` "Floating point" makes
 * `f32`/`f64` `PartialOrd` only. `PartialOrd` itself is just
 * `hasCapability(type, "ordering")`.
 */
export function primitiveImplementsOrd(type: Semantics.Type): boolean {
  return (
    hasCapability(type, "ordering") &&
    type.kind !== "PrimitiveF32Type" &&
    type.kind !== "PrimitiveF64Type"
  );
}
