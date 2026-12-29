/** Whether a value of a type has anything to release when it goes away: a
 * `Drop` impl of its own, or a field, payload or element that has one. */

import { assertNever } from "../assert.js";
import { isSome } from "../option.js";
import type * as Semantics from "./ast.js";
import type { GenericBindings } from "./model.js";
import { monomorphizedTypeIdentity } from "./names.js";
import { substituteGenericType } from "./substitute.js";

export type NeedsDrop = (type: Semantics.Type) => boolean;

/** Past this many nestings of one declaration, a type whose arguments keep
 * growing is taken to need dropping. */
const NESTING_LIMIT = 8;

type TypeDecl = Semantics.StructDecl | Semantics.EnumDecl;

interface Query {
  readonly decls: ReadonlyMap<string, TypeDecl>;
  readonly dropImplApplies: (type: Semantics.StructType) => boolean;
  /** The declared types being looked into, outermost first. */
  readonly inside: { readonly name: string; readonly type: string }[];
}

function declaredFields(decl: TypeDecl): Semantics.Type[] {
  if (decl.kind === "Struct") {
    if (decl.body.kind === "Unit") return [];
    return decl.body.fields.map((field) => field.type);
  }
  return decl.variants.flatMap((variant) => {
    if (!isSome(variant.body)) return [];
    return variant.body.value.fields.map((field) => field.type);
  });
}

/** What `type` puts in place of each of its declaration's parameters. */
export function genericBindings(
  decl: TypeDecl,
  type: Semantics.StructType | Semantics.EnumType,
): GenericBindings {
  const bindings: GenericBindings = new Map();
  decl.generics.forEach((generic, index) => {
    const argument = type.typeArguments[index];
    if (argument !== undefined) {
      bindings.set(generic, { type: argument, tokenId: decl.tokenId });
    }
  });
  return bindings;
}

function anyFieldNeedsDrop(
  query: Query,
  type: Semantics.StructType | Semantics.EnumType,
): boolean {
  const key = monomorphizedTypeIdentity(type);
  // A type met again inside itself adds nothing that is not already asked.
  if (query.inside.some((each) => each.type === key)) return false;
  const nested = query.inside.filter((each) => each.name === type.name);
  if (nested.length >= NESTING_LIMIT) return true;
  const decl = query.decls.get(type.name);
  if (decl === undefined) return true;
  const bindings = genericBindings(decl, type);
  query.inside.push({ name: type.name, type: key });
  const needed = declaredFields(decl).some((field) =>
    ask(query, substituteGenericType(field, bindings)),
  );
  query.inside.pop();
  return needed;
}

// eslint-disable-next-line complexity -- Routing function over the full Type union
function ask(query: Query, type: Semantics.Type): boolean {
  switch (type.kind) {
    // A generic parameter or a trait object may hold anything.
    case "NamedType":
    case "Projection":
    case "DynType":
      return true;
    case "ArrayType":
      return ask(query, type.elementType);
    case "StructType":
      return query.dropImplApplies(type) || anyFieldNeedsDrop(query, type);
    case "EnumType":
      return anyFieldNeedsDrop(query, type);
    case "ReferenceType":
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
      return false;
    default:
      return assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

/** The question, for a program that declares `decls`. */
export function needsDropIn(
  decls: readonly TypeDecl[],
  dropImplApplies: (type: Semantics.StructType) => boolean,
): NeedsDrop {
  const byName = new Map<string, TypeDecl>();
  for (const decl of decls) {
    if (decl.type.kind === "StructType" || decl.type.kind === "EnumType") {
      byName.set(decl.type.name, decl);
    }
  }
  return (type) => ask({ decls: byName, dropImplApplies, inside: [] }, type);
}
