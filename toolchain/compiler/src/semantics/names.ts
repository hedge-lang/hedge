import type { AnalysisContext } from "./model.js";
import type { TargetArgSlot } from "./facts.js";
import { type Option, isSome, none, some } from "../option.js";
import type { IntSuffix } from "../lexer/token.js";
import { assertNever } from "../assert.js";
import type * as Parser from "../parser/ast.js";
import type * as Semantics from "./ast.js";

/** An identifier-safe, injective encoding of `text` - every character outside
 * `[A-Za-z0-9_]` (`$` included, so it only ever appears as part of an escape)
 * becomes `$<code>$`. Unlike a lossy collapse (mapping every such character
 * to the same `_`), this never conflates two different structural identities
 * that happen to sanitize to the same text - see `witnessParamName`'s own
 * doc comment for the case that motivated it. */
function escapeForIdentifier(text: string): string {
  return text.replace(/\W/g, (ch) => `$${ch.codePointAt(0)}$`);
}

/** `escapeForIdentifier(text)`, length-prefixed (`<length>_<text>`) so
 * concatenating several of these stays injective - a plain `_`-join between
 * two already-escaped, multi-argument segments is not: `["A_B", "C"]` and
 * `["A", "B_C"]` both join to `"A_B_C"`, since the separator is just another
 * `_` indistinguishable from one already inside an escaped segment. The
 * length prefix fixes exactly where each segment ends, so decoding one
 * fixed way (read digits, then `_`, then exactly that many characters)
 * always recovers the original split. */
export function lengthPrefixedIdentifier(text: string): string {
  const escaped = escapeForIdentifier(text);
  return `${escaped.length}_${escaped}`;
}

/** The one place the `_witness_<param>_<trait>` naming scheme is defined -
 * `param` is a type-parameter name or `Self` (a trait default body), `trait`
 * is a bare trait name. `typeArguments`, when non-empty, disambiguates two
 * bounds on the same parameter naming the same parameterized trait with
 * different arguments (`T: Convert<i32> + Convert<str>`) - without it both
 * would produce the identical raw name, and `reserveWitnessParamName`'s
 * `witnessParamNames` map would silently resolve every forwarding reference
 * to whichever bound was declared last. Each argument's `monomorphizedTypeIdentity`
 * (which preserves nesting via literal `<`/`>`/`,`) is escaped and
 * length-prefixed before concatenating - see `lengthPrefixedIdentifier`'s own
 * doc comment for why a plain `_`-join between multiple arguments isn't
 * enough on its own. */
export function witnessParamName(
  param: string,
  trait: string,
  typeArguments: readonly Semantics.Type[] = [],
): string {
  if (typeArguments.length === 0) return `_witness_${param}_${trait}`;
  const argsSuffix = typeArguments
    .map((arg) => lengthPrefixedIdentifier(monomorphizedTypeIdentity(arg)))
    .join("_");
  return `_witness_${param}_${trait}_${argsSuffix}`;
}

/** Synthetic unit type used for nodes that produce no value. */
export const UNIT: Semantics.UnitType = { kind: "UnitType", tokenId: 0 };

/**
 * The ways to get an `ErrorType` without calling `emitError`, which returns
 * one. Each names why nothing is reported at the point of use.
 */
/** An earlier step reported the failure and kept only the fact of it. */
export const ALREADY_REPORTED: Semantics.ErrorType = {
  kind: "ErrorType",
  reported: true,
};
/** A signature resolved ahead of its declaration's own check, which reports. */
export const REPORTED_LATER: Semantics.ErrorType = {
  kind: "ErrorType",
  reported: true,
};
/** Accepted code whose type the type system cannot express yet. */
export const NO_TYPE_YET: Semantics.ErrorType = {
  kind: "ErrorType",
  reported: false,
};

// eslint-disable-next-line complexity -- Routing function
export function namedTypeToPrimitive(
  name: string,
): Option<Semantics.PrimitiveType> {
  switch (name) {
    case "bool":
      return some({ kind: "PrimitiveBooleanType" });
    case "str":
      return some({ kind: "PrimitiveStringType" });
    case "char":
      return some({ kind: "PrimitiveCharType" });
    case "i8":
      return some({ kind: "PrimitiveI8Type" });
    case "i16":
      return some({ kind: "PrimitiveI16Type" });
    case "i32":
      return some({ kind: "PrimitiveI32Type" });
    case "i64":
      return some({ kind: "PrimitiveI64Type" });
    case "u8":
      return some({ kind: "PrimitiveU8Type" });
    case "u16":
      return some({ kind: "PrimitiveU16Type" });
    case "u32":
      return some({ kind: "PrimitiveU32Type" });
    case "u64":
      return some({ kind: "PrimitiveU64Type" });
    case "usize":
      return some({ kind: "PrimitiveUsizeType" });
    case "isize":
      return some({ kind: "PrimitiveIsizeType" });
    case "f32":
      return some({ kind: "PrimitiveF32Type" });
    case "f64":
      return some({ kind: "PrimitiveF64Type" });
    default:
      return none();
  }
}

export function intSuffixToPrimitive(
  suffix: IntSuffix,
): Semantics.PrimitiveType {
  switch (suffix) {
    case "i8":
      return { kind: "PrimitiveI8Type" };
    case "i16":
      return { kind: "PrimitiveI16Type" };
    case "i32":
      return { kind: "PrimitiveI32Type" };
    case "i64":
      return { kind: "PrimitiveI64Type" };
    case "isize":
      return { kind: "PrimitiveIsizeType" };
    case "u8":
      return { kind: "PrimitiveU8Type" };
    case "u16":
      return { kind: "PrimitiveU16Type" };
    case "u32":
      return { kind: "PrimitiveU32Type" };
    case "u64":
      return { kind: "PrimitiveU64Type" };
    case "usize":
      return { kind: "PrimitiveUsizeType" };
    default:
      return assertNever(suffix, `Unexpected int suffix: ${String(suffix)}`);
  }
}

/** A struct or enum type - the one shape a `Self` target, an impl target, or
 * a UFCS receiver ever resolves to nominally. */
export function isNominalType(
  type: Semantics.Type,
): type is Semantics.StructType | Semantics.EnumType {
  return type.kind === "StructType" || type.kind === "EnumType";
}

/**
 * A concrete type's own real identity for registry lookup - the full
 * scoped name for a struct/enum (matching what `resolveStructOrEnumIdentity`
 * independently produces for the same declaration, so a call site's
 * resolved argument type and an impl's own resolved target always compare
 * equal when they mean the same declaration). An array or reference carries
 * its element's own scoped identity, so two same-named declarations in
 * different scopes stay distinct inside it; any other type is the same as
 * `describeType`, which carries no shadowing ambiguity to begin with.
 */
export function typeIdentity(type: Semantics.Type): string {
  if (isNominalType(type)) return type.name;
  switch (type.kind) {
    case "ArrayType":
      return `[${monomorphizedTypeIdentity(type.elementType)}; ${String(type.length)}]`;
    case "ReferenceType":
      return `&${type.mutable ? "mut " : ""}${monomorphizedTypeIdentity(type.referent)}`;
    default:
      return describeType(type);
  }
}

/** A nominal type's own resolved type arguments, or none for anything else -
 * the shape `findRegisteredImpl`'s new instantiation filter and
 * `methodCandidates`' own filter both need from an already-resolved
 * receiver/operand. */
export function nominalTypeArguments(
  type: Semantics.Type,
): readonly Semantics.Type[] {
  return isNominalType(type) ? type.typeArguments : [];
}

/**
 * `typeIdentity` widened to fold in a nominal type's own type arguments
 * (`Pair<i32>` vs `Pair<str>`) - used only where the type is already fully
 * concrete (a call site's own resolved receiver/operand, or a non-blanket
 * impl's own resolved target), never for `methodIndex`/`findRegisteredImpl`'s
 * own grouping lookups, which must stay bare so a fully generic impl
 * (`impl<T> Draw for Pair<T>`) is still found for every instantiation - see
 * `TargetArgSlot`'s own `Wildcard` matching for that filter instead. Two
 * distinct instantiations sharing one bare identity is exactly what let
 * `impl Draw for Pair<i32>` and `impl Draw for Pair<str>` silently collapse
 * onto the same emitted free function / hoisted witness const.
 */
export function monomorphizedTypeIdentity(type: Semantics.Type): string {
  return isNominalType(type)
    ? monomorphizeIdentity(type.name, type.typeArguments)
    : typeIdentity(type);
}

/** Same as `monomorphizedTypeIdentity`, from an already-bare identity string
 * plus a separately-carried type-argument list - the shape a `typeName`
 * threaded through `findRegisteredImpl`'s own call chain comes in as. */
export function monomorphizeIdentity(
  name: string,
  typeArguments: readonly Semantics.Type[],
): string {
  if (typeArguments.length === 0) return name;
  return `${name}<${typeArguments.map(monomorphizedTypeIdentity).join(",")}>`;
}

/** A `TargetArgSlot`'s own stable identity string, for keying an impl's own
 * declared (not caller-requested) trait/target argument list - `Wildcard`
 * stringifies to its bare `paramName` rather than a bound concrete type,
 * which is fine for this purpose: coherence already treats any `Wildcard`
 * slot as conflicting with every other impl of the same trait for the same
 * target, so a `Wildcard`-bearing impl is always alone there and never needs
 * to be told apart from a sibling. */
function targetArgSlotIdentity(slot: TargetArgSlot): string {
  switch (slot.kind) {
    case "Wildcard":
      return slot.paramName;
    case "Concrete":
      return monomorphizedTypeIdentity(slot.type);
    case "Nominal":
      return targetArgSlotsIdentity(slot.name, slot.typeArguments);
    case "Array":
      return `[${targetArgSlotIdentity(slot.elementType)};${slot.length}]`;
    case "Reference":
      return `${slot.mutable ? "&mut " : "&"}${targetArgSlotIdentity(slot.referent)}`;
    default:
      return assertNever(slot, `target arg slot: ${JSON.stringify(slot)}`);
  }
}

/** `monomorphizeIdentity`'s own counterpart for a `TargetArgSlot` list - see
 * `targetArgSlotIdentity`. */
export function targetArgSlotsIdentity(
  name: string,
  slots: readonly TargetArgSlot[],
): string {
  if (slots.length === 0) return name;
  return `${name}<${slots.map(targetArgSlotIdentity).join(",")}>`;
}

const PRIMITIVE_TYPE_KINDS: ReadonlySet<string> = new Set([
  "PrimitiveBooleanType",
  "PrimitiveStringType",
  "PrimitiveCharType",
  "PrimitiveI8Type",
  "PrimitiveI16Type",
  "PrimitiveI32Type",
  "PrimitiveI64Type",
  "PrimitiveU8Type",
  "PrimitiveU16Type",
  "PrimitiveU32Type",
  "PrimitiveU64Type",
  "PrimitiveUsizeType",
  "PrimitiveIsizeType",
  "PrimitiveF32Type",
  "PrimitiveF64Type",
]);

export function isPrimitiveType(type: Semantics.Type): boolean {
  return PRIMITIVE_TYPE_KINDS.has(type.kind);
}

export function primitiveTargetType(name: string): Semantics.Type | undefined {
  const primitive = namedTypeToPrimitive(name);
  return isSome(primitive) ? primitive.value : undefined;
}

/** Strips a struct/enum's real scoped identity back to its bare,
 * user-facing name for a diagnostic message - the same stripping
 * `describeType`'s own `StructType`/`EnumType` case applies. */
export function bareTypeName(identity: string): string {
  return identity.split("::").pop() ?? identity;
}

/** Strips every scope qualifier from an identity, including those of nested
 * element types, for text a person reads (an emitted type tag). */
export function unscopedTypeName(identity: string): string {
  return identity.replace(/scoped\(\d+\)::/g, "");
}

/** A witness names its trait by instance (`Tag<i32>`), while per-trait tables
 * are keyed by the declaration (`Tag`); trait arguments are the only `<` an
 * identity can contain. */
export function traitDeclarationId(traitInstanceId: string): string {
  const open = traitInstanceId.indexOf("<");
  return open === -1 ? traitInstanceId : traitInstanceId.slice(0, open);
}

export const NUMERIC_TYPE_NAME: ReadonlyMap<string, string> = new Map([
  ["PrimitiveI8Type", "i8"],
  ["PrimitiveI16Type", "i16"],
  ["PrimitiveI32Type", "i32"],
  ["PrimitiveI64Type", "i64"],
  ["PrimitiveIsizeType", "isize"],
  ["PrimitiveU8Type", "u8"],
  ["PrimitiveU16Type", "u16"],
  ["PrimitiveU32Type", "u32"],
  ["PrimitiveU64Type", "u64"],
  ["PrimitiveUsizeType", "usize"],
  ["PrimitiveF32Type", "f32"],
  ["PrimitiveF64Type", "f64"],
]);

/**
 * Renders a {@link Semantics.Type} as the name a diagnostic should show the
 * user (`i32`, `bool`, `str`, a struct's simple name, `()`). Complements
 * {@link NUMERIC_TYPE_NAME}, which only covers the numeric kinds.
 */
// eslint-disable-next-line complexity -- Routing function over the full Type union
export function describeType(type: Semantics.Type): string {
  switch (type.kind) {
    case "PrimitiveBooleanType":
      return "bool";
    case "PrimitiveStringType":
      return "str";
    case "PrimitiveCharType":
      return "char";
    case "StructType":
    case "EnumType": {
      const bareName = type.name.split("::").pop() ?? type.name;
      return type.typeArguments.length === 0
        ? bareName
        : `${bareName}<${type.typeArguments.map(describeType).join(", ")}>`;
    }
    case "UnitType":
      return "()";
    case "ErrorType":
      return "{unknown}";
    case "ReferenceType":
      return `&${type.mutable ? "mut " : ""}${describeType(type.referent)}`;
    case "ArrayType":
      return `[${describeType(type.elementType)}; ${String(type.length)}]`;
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
      return NUMERIC_TYPE_NAME.get(type.kind) ?? type.kind;
    case "NamedType":
      return type.path.segments.at(-1) ?? "unknown";
    case "FunctionType":
      return `fn(${type.params.map(describeType).join(", ")}) -> ${describeType(type.returnType)}`;
    case "Projection":
      return `${describeType(type.selfType)}::${type.assocName}`;
    case "DynType":
      return `dyn ${bareTypeName(type.traitId)}`;
    default:
      return assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

/** A bound trait ref's diagnostic-facing name, including its own type
 * arguments when parameterized (`Convert<i32>`), matching `describeType`'s
 * `StructType`/`EnumType` rendering. */
export function describeTraitRef(ref: Semantics.BoundTraitRef): string {
  const bareName = bareTypeName(ref.name);
  return ref.typeArguments.length === 0
    ? bareName
    : `${bareName}<${ref.typeArguments.map(describeType).join(", ")}>`;
}

/** Whether a resolved type is an abstract `Self` (through any `&`/`&mut`) -
 * a trait method's `-> Self` before the concrete receiver is substituted. */
export function isAbstractSelfType(type: Semantics.Type): boolean {
  if (type.kind === "ReferenceType") return isAbstractSelfType(type.referent);
  return (
    type.kind === "NamedType" &&
    type.path.segments.length === 1 &&
    type.path.segments[0] === "Self"
  );
}

export const USIZE_TYPE: Semantics.PrimitiveType = {
  kind: "PrimitiveUsizeType",
};

export function analyzeIdentifier(
  _ctx: AnalysisContext,
  identifier: Parser.Identifier,
  type: Semantics.Type,
): Semantics.Identifier {
  return { ...identifier, type };
}

/** `describeType` drops which declaration a struct/enum name refers to, so
 * two same-named types from different scopes would share a key; this keeps
 * each nominal type's scoped name at every nesting depth. */
export function nominalTypeIdentity(type: Semantics.Type): string {
  if (type.kind === "ReferenceType") {
    return `${type.mutable ? "&mut " : "&"}${nominalTypeIdentity(type.referent)}`;
  }
  if (type.kind === "ArrayType") {
    return `[${nominalTypeIdentity(type.elementType)};${String(type.length)}]`;
  }
  if (isNominalType(type)) {
    return type.typeArguments.length === 0
      ? type.name
      : `${type.name}<${type.typeArguments.map(nominalTypeIdentity).join(",")}>`;
  }
  return describeType(type);
}

/** The callee's source-level name for a diagnostic. */
export function calleeName(call: Parser.CallExpression): string {
  if (call.callee.kind === "PathExpression") {
    return call.callee.path.segments.join("::");
  }
  return "this call";
}

/** Whether a value of `type` may turn out to have nothing to release. */
export function isAbstract(type: Semantics.Type): boolean {
  return type.kind === "NamedType" || type.kind === "Projection";
}
