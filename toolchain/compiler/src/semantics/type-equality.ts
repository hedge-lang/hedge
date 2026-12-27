import { assertNever } from "../assert.js";
import type * as Semantics from "./ast.js";

/**
 * Structural equality of two resolved types. A `NamedType` here is a
 * still-abstract generic parameter, compared by name. `FunctionType` is
 * compared by kind alone - its parameter and return types are not checked.
 * The final group is every payload-free primitive plus
 * `UnitType`: matching `kind` (already established by the guard) is the
 * whole comparison, and the exhaustive switch forces a new payload-bearing
 * `Type` variant to be classified here rather than silently landing in it.
 */
function typeArgumentsEqual(
  a: readonly Semantics.Type[],
  b: readonly Semantics.Type[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((arg, i) => {
    const other = b[i];
    return other !== undefined && typesEqual(arg, other);
  });
}

// eslint-disable-next-line complexity -- Routing function over the full Type union
export function typesEqual(a: Semantics.Type, b: Semantics.Type): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "StructType":
      return (
        b.kind === "StructType" &&
        a.name === b.name &&
        typeArgumentsEqual(a.typeArguments, b.typeArguments)
      );
    case "EnumType":
      return (
        b.kind === "EnumType" &&
        a.name === b.name &&
        typeArgumentsEqual(a.typeArguments, b.typeArguments)
      );
    case "NamedType":
      return (
        b.kind === "NamedType" &&
        a.path.segments.join("::") === b.path.segments.join("::")
      );
    case "ReferenceType":
      return (
        b.kind === "ReferenceType" &&
        a.mutable === b.mutable &&
        typesEqual(a.referent, b.referent)
      );
    case "ArrayType":
      return (
        b.kind === "ArrayType" &&
        a.length === b.length &&
        typesEqual(a.elementType, b.elementType)
      );
    case "Projection":
      return (
        b.kind === "Projection" &&
        a.traitName === b.traitName &&
        a.assocName === b.assocName &&
        typesEqual(a.selfType, b.selfType)
      );
    case "DynType":
      return b.kind === "DynType" && a.traitId === b.traitId;
    case "FunctionType":
    case "UnitType":
    case "ErrorType":
    case "PrimitiveI8Type":
    case "PrimitiveI16Type":
    case "PrimitiveI32Type":
    case "PrimitiveI64Type":
    case "PrimitiveIsizeType":
    case "PrimitiveU8Type":
    case "PrimitiveU16Type":
    case "PrimitiveU32Type":
    case "PrimitiveU64Type":
    case "PrimitiveUsizeType":
    case "PrimitiveF32Type":
    case "PrimitiveF64Type":
    case "PrimitiveBooleanType":
    case "PrimitiveCharType":
    case "PrimitiveStringType":
      return true;
    default:
      return assertNever(a, `Unexpected type: ${JSON.stringify(a)}`);
  }
}

export function isIntegerType(type: Semantics.Type): boolean {
  return (
    type.kind === "PrimitiveI8Type" ||
    type.kind === "PrimitiveI16Type" ||
    type.kind === "PrimitiveI32Type" ||
    type.kind === "PrimitiveI64Type" ||
    type.kind === "PrimitiveIsizeType" ||
    type.kind === "PrimitiveU8Type" ||
    type.kind === "PrimitiveU16Type" ||
    type.kind === "PrimitiveU32Type" ||
    type.kind === "PrimitiveU64Type" ||
    type.kind === "PrimitiveUsizeType"
  );
}

/**
 * Whether `type` is, or is built from, a type that is not
 * known, so nothing more can be checked against it.
 */
// eslint-disable-next-line complexity -- Routing function over the full Type union
export function mentionsErrorType(type: Semantics.Type): boolean {
  switch (type.kind) {
    case "ErrorType":
      return true;
    case "ReferenceType":
      return mentionsErrorType(type.referent);
    case "ArrayType":
      return mentionsErrorType(type.elementType);
    case "StructType":
    case "EnumType":
      return type.typeArguments.some(mentionsErrorType);
    case "Projection":
      return mentionsErrorType(type.selfType);
    case "FunctionType":
    case "NamedType":
    case "UnitType":
    case "DynType":
    case "PrimitiveI8Type":
    case "PrimitiveI16Type":
    case "PrimitiveI32Type":
    case "PrimitiveI64Type":
    case "PrimitiveIsizeType":
    case "PrimitiveU8Type":
    case "PrimitiveU16Type":
    case "PrimitiveU32Type":
    case "PrimitiveU64Type":
    case "PrimitiveUsizeType":
    case "PrimitiveF32Type":
    case "PrimitiveF64Type":
    case "PrimitiveBooleanType":
    case "PrimitiveCharType":
    case "PrimitiveStringType":
      return false;
    default:
      return assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

/**
 * Whether a value of one type may stand where the other is wanted, as far as
 * diagnostics go: an unresolved type agrees with everything. Use `typesEqual`
 * where the answer picks an impl or an identity.
 */
export function typesAgree(a: Semantics.Type, b: Semantics.Type): boolean {
  return mentionsErrorType(a) || mentionsErrorType(b) || typesEqual(a, b);
}
