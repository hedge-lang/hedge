import type { UnsizeCoercion } from "../semantics/facts.js";
import { reserveLocalName, reserveTopLevelName } from "./rename.js";
import {
  ENUM_PAYLOAD_DISPOSABLE_FIELDS,
  jsimEnumDataField,
  jsimEnumTagField,
  jsimField,
  orderingTagLiteral,
} from "./nodes.js";
import type { HoistedWitness, JsimContext } from "./context.js";
import { findDropTarget } from "../semantics/traits/slots.js";
import {
  traitDeclarationId,
  unscopedTypeName,
  witnessParamName,
} from "../semantics/names.js";
import type {
  DowncastForm,
  FreeMethodTarget,
  Specialization,
  WitnessMethod,
  WitnessRef,
} from "../semantics/facts.js";
import { type Option, isSome, none, some, unwrapSomeOr } from "../option.js";
import { assert, assertNever } from "../assert.js";
import type * as JSIM from "./ast.js";
import { WITNESS_CACHE_HELPER_NAME } from "./ast.js";
import type * as Semantics from "../semantics/ast.js";

/** Reserves a collision-safe emitted name for a hidden witness parameter
 * (`_witness_T_Draw`) and records the mapping for `resolvedWitnessParamName`
 * to resolve. Called once, at the parameter's own declaration site, before
 * the body lowers - same ordering `emitFunctionParams` uses for a real
 * parameter, so a colliding body-local gets alpha-renamed instead. */
export function reserveWitnessParamName(
  ctx: JsimContext,
  rawName: string,
): string {
  const emitted = reserveLocalName(ctx, rawName);
  ctx.witnessParamNames.at(-1)?.set(rawName, emitted);
  return emitted;
}

/** The emitted name a hidden witness parameter's raw synthesized name
 * (`_witness_T_Draw`) resolves to in the current function - see
 * `witnessParamNames`'s own doc comment for why this isn't resolved by
 * source name.
 * Falls back to `rawName` itself if nothing reserved it (a test lowering a
 * body in isolation, with no enclosing `reserveWitnessParamName` call). */
export function resolvedWitnessParamName(
  ctx: JsimContext,
  rawName: string,
): string {
  return ctx.witnessParamNames.at(-1)?.get(rawName) ?? rawName;
}

/**
 * Reserves every specialized copy's name before any function body lowers, so
 * a body-local or parameter named like one is alpha-renamed instead of
 * shadowing the copy at a call site. A callee that is not a top-level
 * function has no emitted JS function to copy and is left out.
 */
export function reserveSpecializedNames(ctx: JsimContext): void {
  for (const specialization of ctx.facts.specializations.values()) {
    const calleeName = ctx.topLevelFunctionNames.get(
      specialization.calleeTokenId,
    );
    const key = specializationKey(specialization);
    if (calleeName === undefined || ctx.specializedNames.has(key)) continue;
    ctx.specializedNames.set(key, {
      calleeName,
      name: reserveTopLevelName(
        ctx,
        `${calleeName}$${specialization.nameSuffix}`,
      ),
    });
  }
}

function specializationKey(specialization: Specialization): string {
  return `${String(specialization.calleeTokenId)}:${specialization.typeKey}`;
}

export function specializedCalleeName(
  ctx: JsimContext,
  callTokenId: number,
): Option<string> {
  const specialization = ctx.facts.specializations.get(callTokenId);
  const copy =
    specialization === undefined
      ? undefined
      : ctx.specializedNames.get(specializationKey(specialization));
  return copy === undefined ? none() : some(copy.name);
}

/** The readable `<Type>$<method>` (inherent) / `<Type>$<Trait>$<method>`
 * (trait impl) name a method's free function emits under, before collision
 * resolution. Uses the bare `typeName`; two shadowed types share it, which
 * is what `methodKey` disambiguates. `default`/`blanket` are keyed by trait
 * alone - neither has a per-concrete-type free function to name. */
function methodFreeFnName(target: FreeMethodTarget): string {
  if (target.emitKind !== "concrete" && isSome(target.traitName)) {
    return `${target.traitName.value}$${target.methodName}$${target.emitKind}`;
  }
  const traitSegment = isSome(target.traitName)
    ? `${target.traitName.value}$`
    : "";
  return `${target.typeName}$${traitSegment}${target.methodName}`;
}

/** The per-declaration identity of a method free function, used to look up
 * its collision-resolved name - `target.scopeId` (a struct/enum's own scoped
 * identity for `concrete`, a trait's own scoped `traitRegistry` key for
 * `default`/`blanket`), not the bare `typeName`/`traitName` display text two
 * different declarations can share (a block-local type/trait shadowing a
 * top-level one, most concretely). */
function methodKey(target: FreeMethodTarget): string {
  const trait = isSome(target.traitName) ? target.traitName.value : "";
  return `${target.emitKind}#${target.scopeId}#${trait}#${target.methodName}`;
}

/** The name a method's free function actually emits and every call site
 * calls - the readable name unless it collided with a user top-level binding
 * and was suffixed (`reserveMethodFreeFnNames`). */
export function resolvedMethodFreeFnName(
  ctx: JsimContext,
  target: FreeMethodTarget,
): string {
  return (
    ctx.methodFreeFnNames.get(methodKey(target)) ?? methodFreeFnName(target)
  );
}

/** The collision-safe name for the shared primitive-eq witness const,
 * reserved (once) on first reference - mirrors `witnessConstName`'s own
 * allocate-once-and-cache shape. */
function primitiveEqWitnessName(ctx: JsimContext): string {
  ctx.primitiveEqWitness.name ??= reserveTopLevelName(
    ctx,
    "__witnessPrimitiveEq",
  );
  return ctx.primitiveEqWitness.name;
}

/** Same as `primitiveEqWitnessName`, for the shared primitive-ord witness. */
function primitiveOrdWitnessName(ctx: JsimContext): string {
  ctx.primitiveOrdWitness.name ??= reserveTopLevelName(
    ctx,
    "__witnessPrimitiveOrd",
  );
  return ctx.primitiveOrdWitness.name;
}

/** Which shared primitive witness const a `Primitive` witness ref's own
 * trait resolves to - `PartialEq`/`Eq` share one object (`eq` is the only
 * method either needs), `PartialOrd`/`Ord` share the other (`partial_cmp`
 * is the only method operator dispatch ever calls, regardless of which of
 * the two bound the call site). */
function resolvedPrimitiveWitnessName(
  ctx: JsimContext,
  traitName: string,
): string {
  return traitName === "PartialOrd" || traitName === "Ord"
    ? primitiveOrdWitnessName(ctx)
    : primitiveEqWitnessName(ctx);
}

/** The `FreeMethodTarget` for one method a `(typeId, trait)` witness carries,
 * used to resolve the free-function name the slot points at. Keyed on the
 * method's *defining* trait, not the witness's - a flattened supertrait
 * method's free function is named for the trait that declared it. Classified
 * per method (`method.blanketBoundWitnesses`), not from whatever the
 * enclosing witness happens to be - one flattened witness can carry methods
 * from more than one impl of more than one trait, and those impls need not
 * agree on blanket-ness. A method a blanket impl provides directly has no
 * per-concrete-type free function - it resolves to the trait-scoped
 * `Trait$m$blanket` instead. */
function witnessSlotTarget(
  witness: HoistedWitness,
  method: WitnessMethod,
): FreeMethodTarget {
  if (method.source === "default") {
    return {
      kind: "free",
      witness: none(),
      scopeId: method.definingTraitId,
      typeName: method.definingTrait,
      traitName: some(method.definingTrait),
      methodName: method.name,
      emitKind: "default",
    };
  }
  if (isSome(method.blanketBoundWitnesses)) {
    return {
      kind: "free",
      witness: none(),
      scopeId: isSome(method.blanketImplScopeId)
        ? method.blanketImplScopeId.value
        : method.definingTraitId,
      typeName: method.definingTrait,
      traitName: some(method.definingTrait),
      methodName: method.name,
      emitKind: "blanket",
    };
  }
  return {
    kind: "free",
    witness: none(),
    scopeId: isSome(method.concreteImplScopeId)
      ? method.concreteImplScopeId.value
      : `${witness.typeId}#${witness.traitId}`,
    typeName: witness.typeName,
    traitName: some(method.definingTrait),
    methodName: method.name,
    emitKind: "concrete",
  };
}

/** The witnesses built into a witness object, by its methods and bounds. */
function builtInWitnesses(
  methods: readonly WitnessMethod[],
  boundWitnesses: readonly WitnessRef[],
): readonly WitnessRef[] {
  const inMethods = methods.flatMap((method) => [
    ...unwrapSomeOr(method.blanketBoundWitnesses, []),
    ...unwrapSomeOr(method.concreteBoundWitnesses, []),
  ]);
  return [...inMethods, ...boundWitnesses];
}

/** The witness parameters a witness object is built from, at any depth. */
function witnessParams(
  methods: readonly WitnessMethod[],
  boundWitnesses: readonly WitnessRef[],
): readonly string[] {
  const names = builtInWitnesses(methods, boundWitnesses).flatMap(
    (ref): readonly string[] => {
      switch (ref.kind) {
        case "Impl":
          return witnessParams(ref.methods, []);
        case "Composed":
          return witnessParams(ref.methods, ref.boundWitnesses);
        case "Forwarded":
          return [witnessRefKey(ref)];
        case "Primitive":
          return [];
        default:
          return assertNever(ref, `witness ref: ${JSON.stringify(ref)}`);
      }
    },
  );
  return [...new Set(names)];
}

function witnessFactory(
  cache: string,
  {
    methods,
    boundWitnesses,
  }: {
    readonly methods: readonly WitnessMethod[];
    readonly boundWitnesses: readonly WitnessRef[];
  },
): Option<JSIM.WitnessFactory> {
  const params = witnessParams(methods, boundWitnesses);
  if (params.length === 0) return none();
  return some({ cache, params });
}

/** What tells apart two witness objects for one impl target: the witnesses
 * built into them. A generic impl has one such set per instantiation. */
function boundsKey(
  methods: readonly WitnessMethod[],
  boundWitnesses: readonly WitnessRef[],
): string {
  return builtInWitnesses(methods, boundWitnesses).map(witnessRefKey).join(",");
}

function witnessRefKey(ref: WitnessRef): string {
  switch (ref.kind) {
    case "Impl":
      return `${ref.typeId}#${ref.traitId}[${boundsKey(ref.methods, [])}]`;
    case "Composed":
      return `${ref.typeId}#${ref.traitId}[${boundsKey(ref.methods, ref.boundWitnesses)}]`;
    case "Forwarded":
      return witnessParamName(ref.paramName, ref.traitName, ref.typeArguments);
    case "Primitive":
      return ref.traitName;
    default:
      return assertNever(ref, `witness ref: ${JSON.stringify(ref)}`);
  }
}

/** The hoisted `const` name for the `(typeId, traitId)` witness object,
 * allocated (collision-safe) and remembered on first reference - keyed on
 * `traitId` (the scoped `traitRegistry` identity), not the bare `traitName`
 * used for the readable const text, so two shadowed same-named traits each
 * satisfied for the same concrete type get their own separate hoisted
 * consts instead of collapsing onto one. On first creation, also reserves
 * each of the witness's own methods' individual blanket bound witnesses
 * (`WitnessMethod.blanketBoundWitnesses`), which can differ per method and
 * aren't otherwise reachable from `boundWitnesses` (the *enclosing*
 * witness's own bounds, a separate, narrower set only a concrete-receiver
 * call site's trailing arguments need). */
function witnessConstName(
  ctx: JsimContext,
  typeId: string,
  typeName: string,
  traitName: string,
  traitId: string,
  methods: readonly WitnessMethod[],
  boundWitnesses: readonly WitnessRef[] = [],
): string {
  const key = `${typeId}#${traitId}[${boundsKey(methods, boundWitnesses)}]`;
  const params = witnessParams(methods, boundWitnesses);
  const existing = ctx.hoistedWitnesses.get(key);
  if (existing !== undefined) return witnessUse(ctx, existing.name, params);
  const readable = `${traitName}_${unscopedTypeName(typeName)}`.replace(
    /[^\w$]/g,
    "_",
  );
  const name = reserveTopLevelName(ctx, `__witness_${readable}`);
  ctx.hoistedWitnesses.set(key, {
    name,
    typeId,
    typeName,
    traitName,
    traitId,
    methods,
    boundWitnesses,
  });
  for (const method of methods) {
    if (isSome(method.blanketBoundWitnesses)) {
      for (const bound of method.blanketBoundWitnesses.value) {
        reserveWitnessRef(ctx, bound);
      }
    }
    if (isSome(method.concreteBoundWitnesses)) {
      for (const bound of method.concreteBoundWitnesses.value) {
        reserveWitnessRef(ctx, bound);
      }
    }
  }
  return witnessUse(ctx, name, params);
}

/** The code reading a hoisted witness where it is used: a call, when it is
 * built from the witness parameters in scope there. */
function witnessUse(
  ctx: JsimContext,
  name: string,
  params: readonly string[],
): string {
  if (params.length === 0) return name;
  const args = params.map((param) => resolvedWitnessParamName(ctx, param));
  return `${name}(${args.join(", ")})`;
}

/** The witness argument for one resolved bound at a generic call site. */
function witnessArgExpression(
  ctx: JsimContext,
  ref: WitnessRef,
): JSIM.Expression {
  return { kind: "Identifier", value: witnessRefName(ctx, ref), type: none() };
}

export function witnessRefName(ctx: JsimContext, ref: WitnessRef): string {
  switch (ref.kind) {
    case "Impl":
      return witnessConstName(
        ctx,
        ref.typeId,
        ref.typeName,
        ref.traitName,
        ref.traitId,
        ref.methods,
      );
    case "Forwarded":
      return resolvedWitnessParamName(
        ctx,
        witnessParamName(ref.paramName, ref.traitName, ref.typeArguments),
      );
    case "Primitive":
      return resolvedPrimitiveWitnessName(ctx, ref.traitName);
    case "Composed":
      return witnessConstName(
        ctx,
        ref.typeId,
        ref.typeName,
        ref.traitName,
        ref.traitId,
        ref.methods,
        ref.boundWitnesses,
      );
    default:
      return assertNever(ref, `witness ref: ${JSON.stringify(ref)}`);
  }
}

/** The hidden witness arguments a generic call at `callTokenId` passes,
 * appended after the real arguments. */
export function witnessArguments(
  ctx: JsimContext,
  callTokenId: number,
): readonly JSIM.Expression[] {
  return (ctx.facts.witnesses.get(callTokenId) ?? []).map((ref) =>
    witnessArgExpression(ctx, ref),
  );
}

/** The trailing witness argument a concrete-receiver call to `Trait$m$default`
 * passes - the `(type, trait)` witness object (pre-reserved from
 * `SemanticFacts.extraWitnesses`). A `blanket` target instead gets its
 * trailing witness arguments from `methodCallWitnessArgs` (the receiver's
 * own witness for each of the blanket impl's bounds, not a `(type, trait)`
 * witness for this call's own trait). */
export function defaultBodyWitnessArg(
  ctx: JsimContext,
  target: FreeMethodTarget,
): readonly JSIM.Expression[] {
  if (target.emitKind !== "default" || !isSome(target.witness)) return [];
  return [witnessArgExpression(ctx, target.witness.value)];
}

/** The trailing witness arguments a concrete-receiver call to a method with
 * its own bounded generic parameters passes - one per
 * `SemanticFacts.methodCallWitnesses` entry, in resolved-bound order
 * (matching the order `recordWitnessParams` appended the callee's own hidden
 * witness parameters in). */
export function methodCallWitnessArgs(
  ctx: JsimContext,
  methodTokenId: number,
): readonly JSIM.Expression[] {
  return (ctx.facts.methodCallWitnesses.get(methodTokenId) ?? []).map((ref) =>
    witnessArgExpression(ctx, ref),
  );
}

/** Reserves the hoisted `const` name a single resolved bound needs, if any -
 * `Impl`/`Composed` their own `(type, trait)` const (a `Composed` witness
 * also needs each of its own bound witnesses reserved first, so a blanket
 * method's closure slot can reference them), `Primitive` the shared
 * `__witnessPrimitiveEq`/`__witnessPrimitiveOrd`, `Forwarded` nothing (it
 * resolves through the caller's own witness parameter, not a top-level
 * const). */
function reserveWitnessRef(ctx: JsimContext, ref: WitnessRef): void {
  switch (ref.kind) {
    case "Impl":
      witnessConstName(
        ctx,
        ref.typeId,
        ref.typeName,
        ref.traitName,
        ref.traitId,
        ref.methods,
      );
      return;
    case "Composed":
      for (const bound of ref.boundWitnesses) reserveWitnessRef(ctx, bound);
      witnessConstName(
        ctx,
        ref.typeId,
        ref.typeName,
        ref.traitName,
        ref.traitId,
        ref.methods,
        ref.boundWitnesses,
      );
      return;
    case "Primitive":
      resolvedPrimitiveWitnessName(ctx, ref.traitName);
      return;
    case "Forwarded":
      return;
    default:
      assertNever(ref, `witness ref: ${JSON.stringify(ref)}`);
  }
}

/**
 * Pre-reserves every hoisted witness const's name before any function body
 * lowers - a witness reference (`witnessRefName`) bakes the raw name
 * directly into an `Identifier`, with no shadow protection of its own at the
 * use site, so the name has to already be in `ctx.topLevelNames` by the time
 * the *first* function's own locals are bound, not just by the time the
 * witness is actually referenced - otherwise an earlier-lowered function's
 * local can claim the bare name first (`probeFreeName` only checks names
 * already known), and the const that gets hoisted later collides with it
 * wherever that local is still in scope.
 */
export function reserveHoistedWitnessConsts(ctx: JsimContext): void {
  for (const ref of ctx.facts.extraWitnesses) reserveWitnessRef(ctx, ref);
  for (const refs of ctx.facts.witnesses.values()) {
    for (const ref of refs) reserveWitnessRef(ctx, ref);
  }
  for (const coercion of ctx.facts.unsizeCoercions.values()) {
    reserveWitnessRef(ctx, coercion.witness);
  }
  for (const refs of ctx.facts.methodCallWitnesses.values()) {
    for (const ref of refs) reserveWitnessRef(ctx, ref);
  }
  for (const refs of ctx.facts.dropWitnesses.values()) {
    for (const ref of refs) reserveWitnessRef(ctx, ref);
  }
}

/** The hoisted witness-object and primitive-witness declarations, built
 * from what was referenced during lowering - prepended to the program. */
export function hoistedWitnessDecls(ctx: JsimContext): JSIM.Item[] {
  const cache = reserveTopLevelName(ctx, WITNESS_CACHE_HELPER_NAME);
  const decls: JSIM.Item[] = [];
  if (ctx.primitiveEqWitness.name !== undefined) {
    decls.push({
      kind: "WitnessObjectDecl",
      name: ctx.primitiveEqWitness.name,
      factory: none(),
      directSlots: [
        {
          method: "eq",
          value: "(a, b) => a === b",
          extraArgs: [],
          ownWitnessParamCount: 0,
        },
      ],
      closureSlots: [],
      typeTag: none(),
    });
  }
  if (ctx.primitiveOrdWitness.name !== undefined) {
    decls.push({
      kind: "WitnessObjectDecl",
      name: ctx.primitiveOrdWitness.name,
      factory: none(),
      directSlots: [
        {
          method: "partial_cmp",
          value: `(a, b) => (a < b ? ${orderingTagLiteral("Less")} : a > b ? ${orderingTagLiteral("Greater")} : ${orderingTagLiteral("Equal")})`,
          extraArgs: [],
          ownWitnessParamCount: 0,
        },
      ],
      closureSlots: [],
      typeTag: none(),
    });
  }
  for (const witness of ctx.hoistedWitnesses.values()) {
    const direct: JSIM.WitnessSlot[] = [];
    const closure: JSIM.WitnessSlot[] = [];
    for (const method of witness.methods) {
      const value = resolvedMethodFreeFnName(
        ctx,
        witnessSlotTarget(witness, method),
      );
      const ownWitnessParamCount = method.ownWitnessParamCount;
      if (method.source === "default") {
        closure.push({
          method: method.name,
          value,
          extraArgs: ["w"],
          ownWitnessParamCount,
        });
      } else if (isSome(method.blanketBoundWitnesses)) {
        const extraArgs = method.blanketBoundWitnesses.value.map((ref) =>
          witnessRefName(ctx, ref),
        );
        closure.push({
          method: method.name,
          value,
          extraArgs,
          ownWitnessParamCount,
        });
      } else if (isSome(method.concreteBoundWitnesses)) {
        const extraArgs = method.concreteBoundWitnesses.value.map((ref) =>
          witnessRefName(ctx, ref),
        );
        closure.push({
          method: method.name,
          value,
          extraArgs,
          ownWitnessParamCount,
        });
      } else {
        direct.push({
          method: method.name,
          value,
          extraArgs: [],
          ownWitnessParamCount: 0,
        });
      }
    }
    decls.push({
      kind: "WitnessObjectDecl",
      name: witness.name,
      factory: witnessFactory(cache, witness),
      directSlots: direct,
      closureSlots: closure,
      typeTag: witnessTypeTag(ctx, witness),
    });
  }
  return decls;
}

interface EmittableMethod {
  readonly method: Semantics.FunctionDef;
  readonly target: FreeMethodTarget;
}

/** Each of an `impl`/`trait` method body the analyzer marked for emission
 * (`SemanticFacts.implMethodTargets`), paired with its `MethodTarget`. */
export function emittableMethods(
  ctx: JsimContext,
  owner: Semantics.ImplDecl | Semantics.TraitDecl,
): readonly EmittableMethod[] {
  return owner.methodBodies.flatMap((method): readonly EmittableMethod[] => {
    const target = ctx.facts.implMethodTargets.get(method.tokenId);
    return target === undefined ? [] : [{ method, target }];
  });
}

/** Claims a top-level JS name for every method free function before any item
 * is lowered, so a readable name that collides with a user function gets a
 * suffix and every call site resolves to the same suffixed name. */
export function reserveMethodFreeFnNames(
  ctx: JsimContext,
  owners: readonly (Semantics.ImplDecl | Semantics.TraitDecl)[],
): void {
  for (const owner of owners) {
    for (const { target } of emittableMethods(ctx, owner)) {
      ctx.methodFreeFnNames.set(
        methodKey(target),
        reserveTopLevelName(ctx, methodFreeFnName(target)),
      );
    }
  }
}

function witnessTypeTag(
  ctx: JsimContext,
  witness: HoistedWitness,
): Option<JSIM.WitnessTypeTag> {
  const field = ctx.facts.downcastTagFields.get(
    traitDeclarationId(witness.traitId),
  );
  return field === undefined
    ? none()
    : some({ field, value: typeTagFor(ctx, witness.typeId) });
}

/** The bare type name keeps the emitted tag readable and independent of
 * token ids; a numeric suffix tells apart two same-named types from different
 * scopes. */
export function typeTagFor(ctx: JsimContext, typeId: string): string {
  const existing = ctx.typeTags.get(typeId);
  if (existing !== undefined) return existing;
  const bare = unscopedTypeName(typeId);
  const taken = new Set(ctx.typeTags.values());
  let tag = bare;
  let suffix = 0;
  while (taken.has(tag)) {
    suffix += 1;
    tag = `${bare}#${String(suffix)}`;
  }
  ctx.typeTags.set(typeId, tag);
  return tag;
}

/** A `&mut T` payload reads and writes the box's own `value`, like the cell a
 * `&mut self` dyn dispatch builds, so a whole-value write reaches the owner. */
export function downcastPayload(
  box: JSIM.Expression,
  form: DowncastForm,
): JSIM.Expression {
  const value = jsimField(box, "value");
  switch (form) {
    case "mut":
      return { kind: "RefCellExpression", place: value };
    case "ref":
    case "owned":
      return value;
    default:
      return assertNever(form);
  }
}

/** The free function name and resolved bound witness arguments of a struct
 * type's `Drop::drop` body. Enum `Drop` is not wired yet (a later ticket).
 * `tokenId` is the constructing expression's own tokenId -
 * `SemanticFacts.dropWitnesses`' key for a generic impl's own bound(s). */
export function structDropFn(
  ctx: JsimContext,
  type: Semantics.Type,
  tokenId: number,
): Option<{ name: string; witnessArgs: readonly string[] }> {
  if (type.kind !== "StructType") return none();
  if (ctx.facts.dropBoundsUnsatisfied.has(tokenId)) return none();
  const target = findDropTarget(
    ctx.facts.dropImpls,
    type.name,
    type.typeArguments,
  );
  if (target === undefined) return none();
  return some({
    name: resolvedMethodFreeFnName(ctx, target),
    witnessArgs: (ctx.facts.dropWitnesses.get(tokenId) ?? []).map((ref) =>
      witnessRefName(ctx, ref),
    ),
  });
}

/** A tagged object with no `data` payload - a unit variant has no fields. */
export function jsimEnumUnitVariantConstruction(
  segments: readonly string[],
): JSIM.Expression {
  const variantName = segments[1];
  assert(variantName !== undefined, "Unexpected undefined segment");
  return {
    kind: "StructExpression",
    fields: [jsimEnumTagField(variantName)],
    disposableFields: [],
    dropFn: none(),
  };
}

/** Payload lowers to `JSIM.ArrayExpression` so it reaches the array dispose
 * helper: the wrapper drops `data` as a unit, and a bare tuple carries no
 * disposer of its own. It stays a plain array (never a TypedArray) because a
 * variant's payload has no Vec/array runtime semantics. */
export function jsimEnumPayloadVariant(
  segments: readonly string[],
  elements: readonly JSIM.Expression[],
  ownsPayload: boolean,
): JSIM.Expression {
  const variantName = segments[1];
  assert(variantName !== undefined, "Unexpected undefined segment");
  return {
    kind: "StructExpression",
    fields: [
      jsimEnumTagField(variantName),
      jsimEnumDataField({
        kind: "ArrayExpression",
        elements,
        numericKind: none(),
      }),
    ],
    disposableFields: ownsPayload ? ENUM_PAYLOAD_DISPOSABLE_FIELDS : [],
    dropFn: none(),
  };
}

/** The object a field is read from shares its token with the field, so only
 * the expression whose type became the trait object is the one converted. */
export function coercionOf(
  ctx: JsimContext,
  expression: Semantics.Expression,
): UnsizeCoercion | undefined {
  const { type } = expression;
  const target = type.kind === "ReferenceType" ? type.referent : type;
  if (target.kind !== "DynType") return undefined;
  return ctx.facts.unsizeCoercions.get(expression.tokenId);
}
