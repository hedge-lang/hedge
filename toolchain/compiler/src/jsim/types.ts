import type { DisposableField } from "../semantics/facts.js";
import { isAbstract } from "../semantics/names.js";
import { jsimFieldAccess } from "./nodes.js";
import { hasCapability } from "../semantics/type-capabilities.js";
import { type Option, isSome, none, some } from "../option.js";
import { assertNever } from "../assert.js";
import type * as JSIM from "./ast.js";
import type * as Semantics from "../semantics/ast.js";

/** A shared `&x` binding is transparent (no cell), so binding it to a `&mut` initializer's accessor cell would leave `x` holding the cell itself. */
export function readSharedBindingThroughMutRef(
  pattern: Semantics.Pattern,
  initializer: Semantics.Expression,
  lowered: JSIM.Expression,
): JSIM.Expression {
  return pattern.kind === "BindingPattern" &&
    pattern.byRef &&
    !pattern.mutable &&
    isMutableReferenceTyped(initializer)
    ? jsimFieldAccess(lowered, "v")
    : lowered;
}

export function isMutableReferenceType(type: Semantics.Type): boolean {
  return type.kind === "ReferenceType" && type.mutable;
}

// eslint-disable-next-line complexity -- Routing function
export function semanticTypeToJsPrimitive(
  type: Semantics.Type,
): Option<JSIM.PrimitiveType> {
  switch (type.kind) {
    case "PrimitiveStringType":
    case "PrimitiveCharType":
      return some({ kind: "PrimitiveType", value: "string" });
    case "PrimitiveBooleanType":
      return some({ kind: "PrimitiveType", value: "boolean" });
    case "PrimitiveI64Type":
    case "PrimitiveU64Type":
      return some({ kind: "PrimitiveType", value: "bigint" });
    case "PrimitiveI8Type":
    case "PrimitiveI16Type":
    case "PrimitiveI32Type":
    case "PrimitiveIsizeType":
    case "PrimitiveU8Type":
    case "PrimitiveU16Type":
    case "PrimitiveU32Type":
    case "PrimitiveUsizeType":
    case "PrimitiveF32Type":
    case "PrimitiveF64Type":
      return some({ kind: "PrimitiveType", value: "number" });
    case "UnitType":
      // Matches the runtime value a () literal (and a unit-returning
      // function's implicit return) actually produce - see codegen's
      // TupleExpression case and jsimTailStatements.
      return some({ kind: "PrimitiveType", value: "undefined" });
    case "ReferenceType":
      // References erase transparently - no { v } cell boxing exists yet
      // (that's the still-guardrailed `&mut`-cell lowering work), so a
      // reference-typed value's JS representation is just its referent's.
      return semanticTypeToJsPrimitive(type.referent);
    case "ArrayType":
      // The array erases to no JS primitive of its own; recurse only so a
      // nested `dyn` element still reaches the throw below.
      semanticTypeToJsPrimitive(type.elementType);
      return none();
    case "NamedType":
    case "StructType":
    case "EnumType":
    case "FunctionType":
    case "Projection":
      // No JS primitive to erase to; the caller renders these itself.
      return none();
    case "DynType":
      // A `dyn Trait` value is a `{ value, witness }` object with no JS
      // primitive of its own; a `.d.ts` position renders it `unknown`, same
      // as a struct (struct `.d.ts` generation is a later ticket).
      return none();
    case "ErrorType":
      // Only a tuple or range has no type here; analysis rejects the rest.
      return none();
    default:
      return assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

/** The numeric kind of the typed array that can store elements of `type`,
 * `none()` when only a plain array can. A `&mut` reference is an accessor
 * object, which a typed array would coerce to a number. */
export function arrayElementNumericKind(
  type: Semantics.Type,
): Option<JSIM.NumericKind> {
  return holdsAccessorCell(type) ? none() : hedgeTypeToNumericKind(type);
}

function holdsAccessorCell(type: Semantics.Type): boolean {
  if (type.kind !== "ReferenceType") return false;
  return type.mutable || holdsAccessorCell(type.referent);
}

// eslint-disable-next-line complexity -- Routing function
export function hedgeTypeToNumericKind(
  type: Semantics.Type,
): Option<JSIM.NumericKind> {
  switch (type.kind) {
    case "PrimitiveI8Type":
      return some({ kind: "signed", bits: 8 });
    case "PrimitiveI16Type":
      return some({ kind: "signed", bits: 16 });
    case "PrimitiveI32Type":
      return some({ kind: "signed", bits: 32 });
    case "PrimitiveIsizeType":
      return some({ kind: "signed", bits: 32 });
    case "PrimitiveU8Type":
      return some({ kind: "unsigned", bits: 8 });
    case "PrimitiveU16Type":
      return some({ kind: "unsigned", bits: 16 });
    case "PrimitiveU32Type":
      return some({ kind: "unsigned", bits: 32 });
    case "PrimitiveUsizeType":
      return some({ kind: "unsigned", bits: 32 });
    case "PrimitiveI64Type":
      return some({ kind: "bigint", signed: true });
    case "PrimitiveU64Type":
      return some({ kind: "bigint", signed: false });
    case "PrimitiveF32Type":
      return some({ kind: "float", bits: 32 });
    case "PrimitiveF64Type":
      return some({ kind: "float", bits: 64 });
    case "ReferenceType":
      return hedgeTypeToNumericKind(type.referent);
    case "PrimitiveBooleanType":
    case "PrimitiveCharType":
    case "PrimitiveStringType":
    case "NamedType":
    case "UnitType":
    case "ErrorType":
    case "StructType":
    case "EnumType":
    case "FunctionType":
    case "ArrayType":
    case "Projection":
    case "DynType":
      // Not numeric, so no wrapping applies.
      return none();
    default:
      return assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

/**
 * Renders a variant field's type as `.d.ts` type text. A field typed as
 * another enum resolves to that enum's own type name; a struct-typed field
 * falls back to `unknown` - struct `.d.ts` generation doesn't exist yet.
 */
export function enumFieldDtsType(type: Semantics.Type): string {
  const primitive = semanticTypeToJsPrimitive(type);
  if (isSome(primitive)) return primitive.value.value;
  if (type.kind === "EnumType") return type.name.split("::").pop() ?? type.name;
  return "unknown";
}

/** Whether lowering `expr` twice is safe - side-effect-free, so `d.witness`
 * and `d.value` can each re-emit it. */
export function isRepeatablePlace(expr: Semantics.Expression): boolean {
  switch (expr.kind) {
    case "PathExpression":
      // A local, a const path, or an enum-variant path - never side-effecting.
      return true;
    case "FieldAccessExpression":
      return isRepeatablePlace(expr.object);
    case "DereferenceExpression":
      return isRepeatablePlace(expr.operand);
    case "IndexExpression":
      return (
        isRepeatablePlace(expr.object) &&
        (expr.index.kind === "IntLiteral" ||
          expr.index.kind === "PathExpression")
      );
    default:
      return false;
  }
}

/**
 * Indexing reaches through a reference automatically (mirrors field access) -
 * resolve against the referent before checking for a real `ArrayType`.
 */
export function isArrayIndexTarget(objectType: Semantics.Type): boolean {
  const resolved =
    objectType.kind === "ReferenceType" ? objectType.referent : objectType;
  return resolved.kind === "ArrayType";
}

/** Fields whose values own something the struct's disposer must release. */
export function nonCopyFieldNames(
  fields: readonly Semantics.FieldInit[],
): readonly DisposableField[] {
  return fields
    .filter((f) => !hasCapability(f.type, "copy"))
    .map((f) => ({ name: f.name.text, abstract: isAbstract(f.type) }));
}

/** A match over `&Enum` dispatches on the same tagged object as one over
 * `Enum`. */
export function peelReferences(type: Semantics.Type): Semantics.Type {
  return type.kind === "ReferenceType" ? peelReferences(type.referent) : type;
}

export function isMutableDynReference(type: Semantics.Type): boolean {
  return (
    type.kind === "ReferenceType" &&
    type.mutable &&
    type.referent.kind === "DynType"
  );
}

/** A `&mut dyn` is the `dyn` box itself (see `parseMutableReferenceExpression`),
 * so there is no cell to read through. */
function isMutableReferenceTyped(expression: Semantics.Expression): boolean {
  const type = expression.type;
  return (
    type.kind === "ReferenceType" &&
    type.mutable &&
    type.referent.kind !== "DynType"
  );
}

/**
 * Applies the `.v` hop needed to read through a `&mut` borrow's cell before
 * projecting into its referent. No-op unless `semanticExpr`'s type is a
 * mutable `ReferenceType` - a shared reference's `lowered` form is already
 * transparent.
 */
export function throughMutableReferenceCell(
  lowered: JSIM.Expression,
  semanticExpr: Semantics.Expression,
): JSIM.Expression {
  return isMutableReferenceTyped(semanticExpr)
    ? { kind: "FieldAccessExpression", object: lowered, field: "v" }
    : lowered;
}

/** Whether `expression` is a new value, or a place inside one. */
export function isNewValuePlace(expression: Semantics.Expression): boolean {
  if (
    expression.kind === "PathExpression" ||
    expression.kind === "DereferenceExpression"
  ) {
    return false;
  }
  if (
    expression.kind !== "FieldAccessExpression" &&
    expression.kind !== "IndexExpression"
  ) {
    return true;
  }
  const { object } = expression;
  return object.type.kind !== "ReferenceType" && isNewValuePlace(object);
}

export function namesPlace(expression: Semantics.Expression): boolean {
  return (
    expression.kind === "PathExpression" ||
    expression.kind === "FieldAccessExpression" ||
    expression.kind === "IndexExpression"
  );
}

/** The value behind any number of references: each `&mut` one is a cell. */
export function readThroughMutableReferences(
  lowered: JSIM.Expression,
  type: Semantics.Type,
): JSIM.Expression {
  if (type.kind !== "ReferenceType") return lowered;
  let value = lowered;
  if (type.mutable) value = jsimFieldAccess(lowered, "v");
  return readThroughMutableReferences(value, type.referent);
}
