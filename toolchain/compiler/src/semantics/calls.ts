import { resolveTraitBound } from "./traits/solver.js";
import { bindingOrDefault, substituteGenericType } from "./substitute.js";
import {
  describeTraitRef,
  describeType,
  lengthPrefixedIdentifier,
  nominalTypeIdentity,
} from "./names.js";
import type { AnalysisContext, GenericBindings } from "./model.js";
import type { WitnessRef } from "./facts.js";
import { emitError } from "./context.js";
import { isSome } from "../option.js";
import { mentionsErrorType } from "./type-equality.js";
import { assertNever } from "../assert.js";
import type * as Parser from "../parser/ast.js";
import type * as Semantics from "./ast.js";

/**
 * For each of the callee's declared generic parameters: reports an unsolved
 * generic (`HEDGE-TYPE-006`) if inference never bound it, otherwise checks
 * its resolved type against every trait bound that parameter declares,
 * reporting an unsatisfied one as `HEDGE-TRAIT-002`. Witnesses are
 * accumulated locally and committed to `ctx.facts.witnesses` only once every
 * bound on this call resolved - `SemanticFacts.witnesses` documents that a
 * call with unresolved bounds carries no entry at all, so a partial write
 * (one bound's witness recorded before a later bound on the same call
 * fails) would violate that contract. Split out of `analyzeCall` to keep
 * that function itself under the complexity ceiling.
 */
export function checkCallGenericBounds(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  calleeType: Semantics.FunctionType,
  bindings: GenericBindings,
): void {
  const witnesses: WitnessRef[] = [];
  let allBoundsSatisfied = true;
  for (const paramName of calleeType.genericParams) {
    const binding = bindingOrDefault(
      paramName,
      calleeType.genericParamDefaults,
      bindings,
      call.tokenId,
    );
    if (binding === undefined) {
      emitError(
        ctx,
        { kind: "SemCannotInferGenericParam", paramName },
        call.tokenId,
      );
      allBoundsSatisfied = false;
      continue;
    }
    if (mentionsErrorType(binding.type)) continue;
    for (const traitRef of calleeType.genericParamBounds.get(paramName) ?? []) {
      // A bound's own type arguments (`T: Convert<U>`'s `U`) can themselves
      // name another of this call's generic parameters - resolve against
      // the completed bindings (`U -> i32`), not the literal declared
      // argument, or a valid `impl Convert<i32> for P` is never found.
      const resolvedTraitRef: Semantics.BoundTraitRef = {
        ...traitRef,
        typeArguments: traitRef.typeArguments.map((arg) =>
          substituteGenericType(arg, bindings),
        ),
      };
      const witness = resolveTraitBound(
        ctx,
        binding.type,
        resolvedTraitRef.name,
        resolvedTraitRef.typeArguments,
      );
      if (isSome(witness)) {
        witnesses.push(witness.value);
        continue;
      }
      allBoundsSatisfied = false;
      emitError(
        ctx,
        {
          kind: "SemTraitBoundNotSatisfied",
          typeName: describeType(binding.type),
          trait: describeTraitRef(resolvedTraitRef),
        },
        call.tokenId,
      );
    }
  }
  if (allBoundsSatisfied && witnesses.length > 0) {
    ctx.facts.witnesses.set(call.tokenId, witnesses);
  }
}

/** Whether `type` is fully concrete: no generic parameter, projection, or
 * `dyn Trait` anywhere inside it. A function-typed argument is conservatively
 * non-ground. */
// eslint-disable-next-line complexity -- Routing function over the full Type union
function isGroundType(type: Semantics.Type): boolean {
  switch (type.kind) {
    case "NamedType":
    case "Projection":
    case "DynType":
    case "FunctionType":
    case "ErrorType":
      return false;
    case "ReferenceType":
      return isGroundType(type.referent);
    case "ArrayType":
      return isGroundType(type.elementType);
    case "StructType":
    case "EnumType":
      return type.typeArguments.every(isGroundType);
    case "UnitType":
    case "PrimitiveBooleanType":
    case "PrimitiveStringType":
    case "PrimitiveCharType":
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
      return true;
    default:
      return assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

function specializationTypeKey(
  typeArgs: readonly Semantics.Type[],
  identity: (type: Semantics.Type) => string,
): string {
  return typeArgs
    .map((type) => lengthPrefixedIdentifier(identity(type)))
    .join("_");
}

/** Whether `callee` is a bare name that resolves to a top-level binding
 * (frame 0). Only then does a call provably reach the declaration itself:
 * a local alias can be reassigned and a computed callee can have effects,
 * and rewriting either to the specialized copy would change behavior. */
function isTopLevelDeclarationCallee(
  ctx: AnalysisContext,
  callee: Parser.Expression,
): boolean {
  if (ctx.facts.moduleUses.has(callee.tokenId)) return true;
  if (callee.kind !== "PathExpression" || callee.path.segments.length !== 1) {
    return false;
  }
  const [name] = callee.path.segments;
  if (name === undefined) return false;
  for (let i = ctx.frames.length - 1; i >= 0; i -= 1) {
    if (ctx.frames[i]?.vars.has(name) === true) return i === 0;
  }
  return false;
}

/** Records a specialization for a call to a `#[monomorphize]` function when
 * every one of its generic parameters resolved to a ground type. */
export function recordSpecialization(
  ctx: AnalysisContext,
  call: Parser.CallExpression,
  calleeType: Semantics.FunctionType,
  bindings: GenericBindings,
): void {
  const callTokenId = call.tokenId;
  if (
    !isSome(calleeType.monomorphizeDeclTokenId) ||
    calleeType.genericParams.length === 0 ||
    !isTopLevelDeclarationCallee(ctx, call.callee)
  ) {
    return;
  }
  const typeArgs: Semantics.Type[] = [];
  for (const paramName of calleeType.genericParams) {
    const binding = bindingOrDefault(
      paramName,
      calleeType.genericParamDefaults,
      bindings,
      callTokenId,
    );
    if (binding === undefined || !isGroundType(binding.type)) {
      return;
    }
    typeArgs.push(binding.type);
  }
  ctx.facts.specializations.set(callTokenId, {
    calleeTokenId: calleeType.monomorphizeDeclTokenId.value,
    typeKey: specializationTypeKey(typeArgs, nominalTypeIdentity),
    nameSuffix: specializationTypeKey(typeArgs, describeType),
  });
}
