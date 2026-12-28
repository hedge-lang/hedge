import { some } from "../option.js";
import { none } from "../option.js";
import { isNominalType } from "./names.js";
import type {
  GenericBinding,
  GenericBindings,
  ImplGenericParamPositions,
  ImplParamPathStep,
} from "./model.js";
import type { TargetArgSlot } from "./facts.js";
import { assertNever } from "../assert.js";
import type * as Semantics from "./ast.js";
import type * as Parser from "../parser/ast.js";

/** Attaches a resolved type-argument list to a struct/enum's own type,
 * leaving any other `Semantics.Type` kind untouched. */
export function withTypeArguments(
  type: Semantics.Type,
  typeArguments: readonly Semantics.Type[],
): Semantics.Type {
  return type.kind === "StructType" || type.kind === "EnumType"
    ? { ...type, typeArguments }
    : type;
}

export function withLifetimeArguments(
  type: Semantics.Type,
  written: readonly Parser.Lifetime[],
): Semantics.Type {
  if (written.length === 0) return type;
  return type.kind === "StructType" || type.kind === "EnumType"
    ? {
        ...type,
        lifetimeArguments: written.map((lifetime) => some(lifetime.name)),
      }
    : type;
}

/** Rewrites a trait method's abstract signature against a concrete impl: a
 * bare `Self` (also under `&`/`&mut`) becomes the impl target, and a
 * `Self::Assoc` projection becomes the impl's own `type Assoc = ...`
 * definition. `Self` inside a generic argument (`-> Option<Self>`) is left
 * abstract: `Semantics.NamedType` carries no resolved type-argument list to
 * rewrite, so there is nothing to recurse into. */
export function substituteSelfType(
  type: Semantics.Type,
  target: Semantics.Type,
  associatedTypes: ReadonlyMap<string, Semantics.Type>,
): Semantics.Type {
  if (
    type.kind === "NamedType" &&
    type.path.segments.length === 1 &&
    type.path.segments[0] === "Self"
  ) {
    return target;
  }
  if (
    type.kind === "Projection" &&
    type.selfType.kind === "NamedType" &&
    type.selfType.path.segments[0] === "Self"
  ) {
    return associatedTypes.get(type.assocName) ?? type;
  }
  if (type.kind === "ReferenceType") {
    return {
      ...type,
      referent: substituteSelfType(type.referent, target, associatedTypes),
    };
  }
  if (type.kind === "StructType" || type.kind === "EnumType") {
    return {
      ...type,
      typeArguments: type.typeArguments.map((arg) =>
        substituteSelfType(arg, target, associatedTypes),
      ),
    };
  }
  if (type.kind === "ArrayType") {
    return {
      ...type,
      elementType: substituteSelfType(
        type.elementType,
        target,
        associatedTypes,
      ),
    };
  }
  return type;
}

/** `params`/`returnType` reference a trait's own declared generic parameter
 * names directly (`trait Convert<T> { fn convert(&self) -> T; }`'s `T`) -
 * distinct from `Self`, which `substituteSelfType` already handles.
 * `traitRefTypeArguments` is the impl's own requested instantiation
 * (`impl Convert<i32> for P`'s `[i32]`), positionally zipped against the
 * trait's declared names. `ownGenericParams` excludes any trait-level name
 * the method itself redeclares (`trait Convert<T> { fn id<T>(&self, x: T)
 * -> T; }`'s two `T`s are unrelated) from binding at all - see
 * `IndexedMethod.ownGenericParams`'s own doc comment. */
export function substituteTraitGenericParams(
  type: Semantics.Type,
  traitGenericParams: readonly string[],
  traitRefTypeArguments: readonly Semantics.Type[],
  ownGenericParams: ReadonlySet<string>,
): Semantics.Type {
  const bindings: GenericBindings = new Map();
  for (const [i, name] of traitGenericParams.entries()) {
    if (ownGenericParams.has(name)) continue;
    const arg = traitRefTypeArguments[i];
    if (arg !== undefined) bindings.set(name, { type: arg, tokenId: 0 });
  }
  return substituteGenericType(type, bindings);
}

/** Resolves a classified `TargetArgSlot` back into a real `Semantics.Type` -
 * the inverse of `classifyTargetArgSlot`. `bindings` (typically
 * `findRegisteredImpl`'s own `outBindings`) supplies the concrete type a
 * `Wildcard` slot's impl-level parameter was bound to while matching the
 * impl against a receiver. An unbound `Wildcard` (the parameter appears
 * only in a trait-argument position no binding pass ever populated -
 * e.g. an impl matched with no requested trait arguments at all) falls
 * back to a bare `NamedType` naming the parameter, same abstract shape a
 * caller would have seen before this resolver existed. */
export function resolveTargetArgSlotType(
  slot: TargetArgSlot,
  bindings: ReadonlyMap<string, Semantics.Type>,
  tokenId: number,
): Semantics.Type {
  switch (slot.kind) {
    case "Wildcard":
      return (
        bindings.get(slot.paramName) ?? {
          kind: "NamedType",
          tokenId,
          path: { absolute: false, segments: [slot.paramName] },
        }
      );
    case "Concrete":
      return slot.type;
    case "Nominal":
      return {
        kind: slot.nominalKind,
        name: slot.name,
        lifetimeArguments: [],
        typeArguments: slot.typeArguments.map((s) =>
          resolveTargetArgSlotType(s, bindings, tokenId),
        ),
      };
    case "Array":
      return {
        kind: "ArrayType",
        length: slot.length,
        elementType: resolveTargetArgSlotType(
          slot.elementType,
          bindings,
          tokenId,
        ),
      };
    case "Reference":
      return {
        kind: "ReferenceType",
        tokenId,
        mutable: slot.mutable,
        lifetime: none(),
        referent: resolveTargetArgSlotType(slot.referent, bindings, tokenId),
      };
    default:
      return assertNever(slot, `target arg slot: ${JSON.stringify(slot)}`);
  }
}

/** Every impl-level generic parameter's own concrete binding, read from the
 * constructed/receiving value's own type arguments - a bound's own type
 * arguments (`A: Convert<B>`'s `B`) can themselves name another of the
 * impl's own parameters, so every one needs resolving up front rather than
 * just the single parameter a given bound is declared on. */
export function implGenericParamBindings(
  constructedType: Semantics.Type,
  implGenericParamPositions: ImplGenericParamPositions,
): ReadonlyMap<string, Semantics.Type> {
  const bindings = new Map<string, Semantics.Type>();
  for (const paramName of implGenericParamPositions.keys()) {
    const argType = implGenericParamType(
      constructedType,
      implGenericParamPositions,
      paramName,
    );
    if (argType !== undefined) bindings.set(paramName, argType);
  }
  return bindings;
}

/** Whether `type` (or its referent, through one `&`/`&mut`) is the bare
 * generic parameter `paramName` - the shape a method's own `u: U` param has
 * before any substitution. */
export function namesGenericParam(
  type: Semantics.Type,
  paramName: string,
): boolean {
  const referent = type.kind === "ReferenceType" ? type.referent : type;
  return (
    referent.kind === "NamedType" &&
    referent.path.segments.length === 1 &&
    referent.path.segments[0] === paramName
  );
}

/** `implGenericParamType`'s own single-step walk, one `ImplParamPathStep`
 * at a time - `undefined` when `current`'s own shape doesn't match what
 * the step expects (a `Reference` step over a non-reference type, etc). */
function stepIntoImplGenericParamType(
  current: Semantics.Type,
  step: ImplParamPathStep,
): Semantics.Type | undefined {
  switch (step.kind) {
    case "Arg":
      return isNominalType(current)
        ? current.typeArguments[step.index]
        : undefined;
    case "ArrayElement":
      return current.kind === "ArrayType" ? current.elementType : undefined;
    case "Reference":
      return current.kind === "ReferenceType" ? current.referent : undefined;
    default:
      return assertNever(
        step,
        `impl generic param path step: ${JSON.stringify(step)}`,
      );
  }
}

/** The concrete type bound to an impl-level generic parameter, read from
 * the receiver's own resolved type arguments (post Layer A) by walking the
 * parameter's declared access path in the impl - `undefined` when
 * `paramName` isn't one of the impl's own, or the receiver's own type
 * argument tree doesn't match the path's own shape at every step. */
export function implGenericParamType(
  receiverType: Semantics.Type,
  implGenericParamPositions: ImplGenericParamPositions,
  paramName: string,
): Semantics.Type | undefined {
  const path = implGenericParamPositions.get(paramName);
  if (path === undefined) return undefined;
  let current = receiverType;
  for (const step of path) {
    const next = stepIntoImplGenericParamType(current, step);
    if (next === undefined) return undefined;
    current = next;
  }
  return current;
}

export function getReturnType(
  calleeType: Semantics.FunctionType,
  bindings: GenericBindings,
): Semantics.Type {
  return calleeType.genericParams.length > 0
    ? substituteGenericType(calleeType.returnType, bindings)
    : calleeType.returnType;
}

/** A positional construction's own result type - `expectedType` itself when
 * `checkGenericPositionalConstruction` already reported a conflict against
 * it (matching `analyzeCall`'s identical handling, see
 * `expectedTypeConflicted`'s own doc comment), otherwise the declared type
 * substituted with the resolved type arguments. */
export function constructionResultType(
  expectedTypeConflicted: boolean,
  expectedType: Semantics.Type | undefined,
  declaredType: Semantics.Type,
  typeArguments: readonly Semantics.Type[],
): Semantics.Type {
  if (expectedTypeConflicted && expectedType !== undefined) {
    return expectedType;
  }
  return withTypeArguments(declaredType, typeArguments);
}

/** `paramName`'s existing binding, or its declared default (substituted
 * against `bindings`, so a default referencing an earlier parameter
 * resolves to that parameter's own binding) when nothing else has bound it
 * yet - `undefined` only when neither exists. A resolved default is written
 * into `bindings` so a later parameter's own default can see it too, and so
 * the caller's return-type substitution sees it after this call returns. */
export function bindingOrDefault(
  paramName: string,
  genericParamDefaults: ReadonlyMap<string, Semantics.Type>,
  bindings: GenericBindings,
  tokenId: number,
): GenericBinding | undefined {
  const existing = bindings.get(paramName);
  if (existing !== undefined) return existing;
  const defaultType = genericParamDefaults.get(paramName);
  if (defaultType === undefined) return undefined;
  const binding: GenericBinding = {
    type: substituteGenericType(defaultType, bindings),
    tokenId,
  };
  bindings.set(paramName, binding);
  return binding;
}

/** Unwraps the single reference or array-element hop `declaredType` carries,
 * or `undefined` if it carries neither - the two shapes, alongside a bare
 * `NamedType` itself, that generic-parameter resolution currently supports
 * one level into. Shared by every caller that needs to look past exactly
 * one such hop; none of them recurse further, since a compound position
 * combining more than one hop is never treated as generic. */
export function singleHopNestedType(
  declaredType: Semantics.Type,
): Semantics.Type | undefined {
  if (declaredType.kind === "ReferenceType") return declaredType.referent;
  if (declaredType.kind === "ArrayType") return declaredType.elementType;
  return undefined;
}

/** The generic-parameter name at `declaredType`'s base position - a bare
 * generic-named `NamedType`, or one unwrapped past a single reference/array
 * hop - or `undefined` when that position isn't a generic parameter at all. */
export function genericParamNameAt(
  declaredType: Semantics.Type,
  genericNames: ReadonlySet<string>,
): string | undefined {
  const base = singleHopNestedType(declaredType) ?? declaredType;
  if (base.kind !== "NamedType" || base.path.segments.length !== 1) {
    return undefined;
  }
  const name = base.path.segments[0];
  return name !== undefined && genericNames.has(name) ? name : undefined;
}

/** Whether `declaredType` is a generic-parameter position at all - a bare
 * generic-named `NamedType`, a single reference hop to one, or a single
 * fixed-size-array-element hop to one, the only shapes generic-parameter
 * resolution currently supports. Anything else, including a compound
 * position combining more than one hop, is never treated as generic here. */
export function involvesGenericParam(
  declaredType: Semantics.Type,
  genericNames: ReadonlySet<string>,
): boolean {
  return genericParamNameAt(declaredType, genericNames) !== undefined;
}

/** Whether `declaredType` mentions one of `genericNames` anywhere at all,
 * including nested inside a `StructType`/`EnumType`'s own `typeArguments`
 * (`Box<T>`) - a strictly wider check than `involvesGenericParam`, which
 * only recognizes the shapes unification can actually bind `T` from. A
 * position this finds but `involvesGenericParam` doesn't carries no
 * inferable information (there is no unification through a struct/enum's
 * own type-argument list yet), so a caller finding this true where
 * `involvesGenericParam` is false should skip strict comparison rather than
 * either binding `T` or reporting a false mismatch against the still-open
 * parameter. */
// eslint-disable-next-line complexity -- Routing function over the full Type union
export function mentionsGenericParamAnywhere(
  declaredType: Semantics.Type,
  genericNames: ReadonlySet<string>,
): boolean {
  switch (declaredType.kind) {
    case "NamedType":
      return (
        declaredType.path.segments.length === 1 &&
        genericNames.has(declaredType.path.segments[0] ?? "")
      );
    case "ReferenceType":
      return mentionsGenericParamAnywhere(declaredType.referent, genericNames);
    case "ArrayType":
      return mentionsGenericParamAnywhere(
        declaredType.elementType,
        genericNames,
      );
    case "StructType":
    case "EnumType":
      return declaredType.typeArguments.some((arg) =>
        mentionsGenericParamAnywhere(arg, genericNames),
      );
    case "FunctionType":
    case "UnitType":
    case "ErrorType":
    case "Projection":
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
      return assertNever(
        declaredType,
        `Unexpected type: ${JSON.stringify(declaredType)}`,
      );
  }
}

/** Substitutes every generic-parameter-named `NamedType` position in `type`
 * for its bound concrete type, recursing through a single reference or
 * array-element hop, or through a `StructType`/`EnumType`'s own nominal
 * type arguments (`Wrapper<T>` -> `Wrapper<i32>` once `T` is bound) - the
 * shapes generic-parameter resolution currently supports. A `NamedType`
 * with no binding yet (or not a generic parameter at all) passes through
 * unchanged. */
export function substituteGenericType(
  type: Semantics.Type,
  bindings: GenericBindings,
): Semantics.Type {
  if (type.kind === "NamedType") {
    const name = type.path.segments[0];
    const bound = name === undefined ? undefined : bindings.get(name);
    return bound?.type ?? type;
  }
  if (type.kind === "ReferenceType") {
    return {
      ...type,
      referent: substituteGenericType(type.referent, bindings),
    };
  }
  if (type.kind === "ArrayType") {
    return {
      ...type,
      elementType: substituteGenericType(type.elementType, bindings),
    };
  }
  if (type.kind === "StructType" || type.kind === "EnumType") {
    return {
      ...type,
      typeArguments: type.typeArguments.map((arg) =>
        substituteGenericType(arg, bindings),
      ),
    };
  }
  return type;
}
