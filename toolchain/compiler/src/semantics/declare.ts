import {
  validateSlice1Type,
  resolveGenericParamDefaults,
  resolveSignatureType,
} from "./types/validate.js";
import {
  requiredAssociatedTypeNames,
  toMethodReceiver,
} from "./types/resolve.js";
import { analyzeIdentifier, namedTypeToPrimitive } from "./names.js";
import type { AnalysisContext, ScopeFrame } from "./model.js";
import { analyzeIntLiteral, analyzeStringLiteral } from "./literals.js";
import {
  currentFrame,
  emitError,
  emitWarning,
  genericParamNames,
  lookupEnum,
  lookupStruct,
  popGenericParams,
  pushGenericParams,
  relatedSpanAt,
  scopedTypeName,
} from "./context.js";
import { type Option, isSome, mapSome, none } from "../option.js";
import { assertNever } from "../assert.js";
import type * as Parser from "../parser/ast.js";
import type * as Semantics from "./ast.js";

/**
 * Syntactic, not semantic: walks every named-type mention in a field's own
 * declared type, regardless of whether that position type-checks. A generic
 * parameter mentioned only inside an array's element type or another type's
 * argument list still counts as used, so a position that isn't resolvable
 * yet (see `NamedType`'s own resolution above) doesn't also get flagged as
 * an unused-parameter error on top of its own rejection.
 */
function collectNamedTypeMentions(type: Parser.Type, names: Set<string>): void {
  switch (type.kind) {
    case "NamedType": {
      if (type.path.segments.length === 1) {
        const name = type.path.segments[0];
        if (name !== undefined) names.add(name);
      }
      for (const arg of type.typeArguments) {
        collectNamedTypeMentions(arg, names);
      }
      return;
    }
    case "ReferenceType":
      collectNamedTypeMentions(type.referent, names);
      return;
    case "ArrayType":
      collectNamedTypeMentions(type.elementType, names);
      return;
    case "UnitType":
      return;
    case "DynType":
      for (const arg of type.bound.typeArguments) {
        collectNamedTypeMentions(arg, names);
      }
      return;
    default:
      assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

function structFieldUsedNames(body: Parser.StructBody): Set<string> {
  const names = new Set<string>();
  if (body.kind === "NamedFields" || body.kind === "TupleFields") {
    for (const field of body.fields) {
      collectNamedTypeMentions(field.type, names);
    }
  }
  return names;
}

function enumVariantUsedNames(
  variants: readonly Parser.Variant[],
): Set<string> {
  const names = new Set<string>();
  for (const variant of variants) {
    if (!isSome(variant.body)) continue;
    for (const field of variant.body.value.fields) {
      collectNamedTypeMentions(field.type, names);
    }
  }
  return names;
}

/**
 * Struct/enum only - a function's own type parameter is exempt (never
 * called from `analyzeFunctionDecl`), since a function has no type-identity
 * concern an unused parameter could leave unresolved, unlike a struct or
 * enum field. A bound alone (`T: Draw`) does not count as usage, since only
 * `usedNames` (collected from real field/variant types) is consulted here,
 * never `param.bounds`.
 */
function checkUnusedGenericParams(
  ctx: AnalysisContext,
  generics: readonly Parser.GenericParam[],
  usedNames: ReadonlySet<string>,
): void {
  for (const param of generics) {
    if (param.kind !== "TypeParam") continue;
    if (usedNames.has(param.name.text)) continue;
    emitError(
      ctx,
      { kind: "SemTypeParamNeverUsed", name: param.name.text },
      param.tokenId,
    );
  }
}

/**
 * A generic parameter's default may only reference a type parameter of the
 * same declaration that appears strictly earlier in `generics` - by the
 * point a later default would be substituted, only earlier ones are known.
 * A self-reference is rejected by the same rule (a param is never in
 * `declaredSoFar` while its own default is being checked). Reports at most
 * one diagnostic per param, and only the first bad name within that param's
 * own default, so a mutual forward reference (`<T = U, U = T>`) reports only
 * the genuinely-first violation rather than double-counting.
 */
export function checkGenericDefaultForwardReferences(
  ctx: AnalysisContext,
  generics: readonly Parser.GenericParam[],
): void {
  const declaredNames = genericParamNames(generics);
  const declaredSoFar = new Set<string>();
  for (const param of generics) {
    if (param.kind !== "TypeParam") continue;
    if (isSome(param.default)) {
      const referenced = new Set<string>();
      collectNamedTypeMentions(param.default.value, referenced);
      for (const name of referenced) {
        if (!declaredNames.includes(name) || declaredSoFar.has(name)) continue;
        emitError(
          ctx,
          {
            kind: "SemGenericDefaultForwardReference",
            paramName: param.name.text,
            referencedName: name,
          },
          param.tokenId,
        );
        break;
      }
    }
    declaredSoFar.add(param.name.text);
  }
}

/** Warns when a new struct/enum declaration shadows an outer one already
 * visible in an enclosing frame - matching `HEDGE-LINT-002`'s existing
 * precedent for a shadowed generic parameter. `relatedSpans` names the
 * shadowed declaration and any impl already registered against the
 * shadowing one, since that combination is exactly what makes shadowing
 * easy to get wrong (a value of the shadowing type carries a different
 * trait impl set than a same-named value from the outer scope would). */
function warnIfShadowsOuterDeclaration(
  ctx: AnalysisContext,
  kindLabel: "struct" | "enum",
  name: string,
  tokenId: number,
  ownIdentity: string,
  outerTokenId: number | undefined,
): void {
  if (outerTokenId === undefined) return;
  const relatedSpans = [
    ...relatedSpanAt(ctx, outerTokenId, { kind: "LabelShadowedDeclaration" }),
    ...ctx.implRegistry
      .filter((impl) => impl.targetTypeName === ownIdentity)
      .flatMap((impl) =>
        relatedSpanAt(ctx, impl.tokenId, {
          kind: "LabelImplForThisDeclaration",
        }),
      ),
  ];
  emitWarning(
    ctx,
    { kind: "SemDeclarationShadowsOuter", declKind: kindLabel, name },
    tokenId,
    relatedSpans,
  );
}

/** A struct known by name and identity only, for resolving a reference to it
 * before its body is analyzed. */
export function structPlaceholder(
  item: Parser.StructDecl,
  type: Semantics.StructType,
): Semantics.StructDecl {
  return {
    ...item,
    name: { ...item.name, type },
    generics: genericParamNames(item.generics),
    genericParamDefaults: new Map(),
    body: { kind: "Unit" },
    attributes: [],
    type,
  };
}

function omittedLifetimes(
  generics: readonly Parser.GenericParam[],
): readonly Option<string>[] {
  return generics
    .filter((param) => param.kind === "LifetimeParam")
    .map(() => none());
}

export function structTypeOf(
  name: string,
  tokenId: number,
  generics: readonly Parser.GenericParam[],
): Semantics.StructType {
  return {
    kind: "StructType",
    name: scopedTypeName(tokenId, name),
    lifetimeArguments: omittedLifetimes(generics),
    typeArguments: [],
  };
}

/**
 * Names first, then bodies. Resolving a type reference needs only the
 * declaration's own `type`, which its name alone determines, so the split is
 * what lets types be declared in any order and refer to each other.
 */
function declareStructName(
  ctx: AnalysisContext,
  frame: ScopeFrame,
  item: Parser.StructDecl,
): void {
  if (frame.types.has(item.name.text)) {
    emitError(
      ctx,
      {
        kind: "SemDefinedMoreThanOnce",
        itemKind: "struct",
        name: item.name.text,
      },
      item.name.tokenId,
    );
    return;
  }
  checkGenericDefaultForwardReferences(ctx, item.generics);
  const type = structTypeOf(item.name.text, item.name.tokenId, item.generics);
  warnIfShadowsOuterDeclaration(
    ctx,
    "struct",
    item.name.text,
    item.name.tokenId,
    type.name,
    lookupStruct(ctx, item.name.text)?.name.tokenId,
  );
  frame.types.set(item.name.text, structPlaceholder(item, type));
}

/** An enum known by name and identity only, for resolving a reference to it
 * before its body is analyzed. */
export function enumPlaceholder(
  item: Parser.EnumDecl,
  type: Semantics.EnumType,
): Semantics.EnumDecl {
  return {
    ...item,
    name: { ...item.name, type },
    generics: genericParamNames(item.generics),
    genericParamDefaults: new Map(),
    variants: [],
    attributes: [],
    type,
  };
}

export function enumTypeOf(
  name: string,
  tokenId: number,
  generics: readonly Parser.GenericParam[],
): Semantics.EnumType {
  return {
    kind: "EnumType",
    name: scopedTypeName(tokenId, name),
    lifetimeArguments: omittedLifetimes(generics),
    typeArguments: [],
  };
}

function declareEnumName(
  ctx: AnalysisContext,
  frame: ScopeFrame,
  item: Parser.EnumDecl,
): void {
  if (frame.enums.has(item.name.text)) {
    emitError(
      ctx,
      {
        kind: "SemDefinedMoreThanOnce",
        itemKind: "enum",
        name: item.name.text,
      },
      item.name.tokenId,
    );
    return;
  }
  checkGenericDefaultForwardReferences(ctx, item.generics);
  const type = enumTypeOf(item.name.text, item.name.tokenId, item.generics);
  warnIfShadowsOuterDeclaration(
    ctx,
    "enum",
    item.name.text,
    item.name.tokenId,
    type.name,
    lookupEnum(ctx, item.name.text)?.name.tokenId,
  );
  frame.enums.set(item.name.text, enumPlaceholder(item, type));
}

function declareTraitName(
  ctx: AnalysisContext,
  frame: ScopeFrame,
  item: Parser.TraitDecl,
): void {
  if (frame.traits.has(item.name.text)) {
    emitError(
      ctx,
      {
        kind: "SemDefinedMoreThanOnce",
        itemKind: "trait",
        name: item.name.text,
      },
      item.name.tokenId,
    );
    return;
  }
  checkGenericDefaultForwardReferences(ctx, item.generics);
  frame.traits.set(item.name.text, item.name.tokenId);
}

export function registerTypeDecls(
  ctx: AnalysisContext,
  items: readonly (Parser.Item | Parser.Statement)[],
): void {
  registerTypeNames(ctx, items);
  registerTypeBodies(ctx, items);
}

export function registerTypeNames(
  ctx: AnalysisContext,
  items: readonly (Parser.Item | Parser.Statement)[],
): void {
  const frame = currentFrame(ctx);
  for (const item of items) {
    if (item.kind === "Struct") {
      declareStructName(ctx, frame, item);
    } else if (item.kind === "Enum") {
      declareEnumName(ctx, frame, item);
    } else if (item.kind === "Trait") {
      declareTraitName(ctx, frame, item);
    }
  }
}

export function registerTypeBodies(
  ctx: AnalysisContext,
  items: readonly (Parser.Item | Parser.Statement)[],
): void {
  const frame = currentFrame(ctx);
  // Defaults first, in dependency order, so every field and variant below
  // reads each type's final defaults; the bodies themselves keep source
  // order, since a field's own prerequisites are not default dependencies.
  for (const slot of orderDefaultSlots(ctx, items)) {
    installGenericParamDefault(ctx, slot);
  }
  // A declaration that lost the duplicate check is skipped rather than
  // overwriting the one that won it; `tokenId` distinguishes them, since
  // they share a name.
  for (const item of items) {
    if (item.kind === "Struct") {
      if (frame.types.get(item.name.text)?.name.tokenId === item.name.tokenId) {
        frame.types.set(item.name.text, analyzeStruct(ctx, item));
      }
    } else if (item.kind === "Enum") {
      if (frame.enums.get(item.name.text)?.name.tokenId === item.name.tokenId) {
        frame.enums.set(item.name.text, analyzeEnum(ctx, item));
      }
    }
  }
}

type DefaultedTypeDecl = Parser.StructDecl | Parser.EnumDecl;

/** One generic parameter's default, the unit the default ordering works in:
 * a reference that supplies some arguments reads only the defaults of the
 * parameters it omits, so a declaration's other defaults are not
 * dependencies. */
interface DefaultSlot {
  readonly declaration: DefaultedTypeDecl;
  readonly name: string;
  readonly position: number;
  readonly defaultType: Parser.Type;
}

interface DefaultSlotScope {
  readonly slotsFor: (name: string) => readonly DefaultSlot[];
  readonly own: ReadonlySet<string>;
}

interface DeclaredSlots {
  readonly declaration: DefaultedTypeDecl;
  readonly slots: readonly DefaultSlot[];
}

function defaultSlotsOf(
  declaration: DefaultedTypeDecl,
): readonly DefaultSlot[] {
  const slots: DefaultSlot[] = [];
  let position = 0;
  for (const param of declaration.generics) {
    if (param.kind !== "TypeParam") continue;
    if (isSome(param.default)) {
      slots.push({
        declaration,
        name: param.name.text,
        position,
        defaultType: param.default.value,
      });
    }
    position += 1;
  }
  return slots;
}

/** Resolves one default and adds it to its declaration's placeholder in the
 * current frame, so a default that names the declaration reads it. */
function installGenericParamDefault(
  ctx: AnalysisContext,
  slot: DefaultSlot,
): void {
  const frame = currentFrame(ctx);
  const { declaration } = slot;
  pushGenericParams(ctx, declaration.generics);
  const resolved = resolveSignatureType(
    ctx,
    slot.defaultType,
    slot.defaultType.tokenId,
  );
  popGenericParams(ctx);
  const entry: readonly [string, Semantics.Type] = [slot.name, resolved];
  if (declaration.kind === "Struct") {
    const placeholder = frame.types.get(declaration.name.text);
    if (placeholder !== undefined) {
      frame.types.set(declaration.name.text, {
        ...placeholder,
        genericParamDefaults: new Map([
          ...placeholder.genericParamDefaults,
          entry,
        ]),
      });
    }
    return;
  }
  const placeholder = frame.enums.get(declaration.name.text);
  if (placeholder !== undefined) {
    frame.enums.set(declaration.name.text, {
      ...placeholder,
      genericParamDefaults: new Map([
        ...placeholder.genericParamDefaults,
        entry,
      ]),
    });
  }
}

/** The defaults, of other declarations or this one, that `slot`'s default
 * reads, in first-mention order. A reference supplying every argument reads
 * none of the named declaration's defaults, so it is not a dependency,
 * though its arguments are still searched. */
function defaultSlotDependencies(
  slot: DefaultSlot,
  slotsFor: (name: string) => readonly DefaultSlot[],
): readonly DefaultSlot[] {
  const own = new Set(genericParamNames(slot.declaration.generics));
  const consumed = new Set<DefaultSlot>();
  collectConsumedDefaults(slot.defaultType, { slotsFor, own }, consumed);
  return [...consumed];
}

function collectConsumedDefaults(
  type: Parser.Type,
  scope: DefaultSlotScope,
  consumed: Set<DefaultSlot>,
): void {
  switch (type.kind) {
    case "NamedType":
      recordConsumedDefaults(type, scope, consumed);
      for (const arg of type.typeArguments) {
        collectConsumedDefaults(arg, scope, consumed);
      }
      return;
    case "ReferenceType":
      collectConsumedDefaults(type.referent, scope, consumed);
      return;
    case "ArrayType":
      collectConsumedDefaults(type.elementType, scope, consumed);
      return;
    case "UnitType":
      return;
    case "DynType":
      for (const arg of type.bound.typeArguments) {
        collectConsumedDefaults(arg, scope, consumed);
      }
      return;
    default:
      assertNever(type, `Unexpected type: ${JSON.stringify(type)}`);
  }
}

/** Adds the defaults of the parameters `type` omits from the declaration it
 * names. */
function recordConsumedDefaults(
  type: Parser.NamedType,
  scope: DefaultSlotScope,
  consumed: Set<DefaultSlot>,
): void {
  const name =
    type.path.segments.length === 1 ? type.path.segments[0] : undefined;
  if (name === undefined || scope.own.has(name)) return;
  for (const slot of scope.slotsFor(name)) {
    if (slot.position >= type.typeArguments.length) consumed.add(slot);
  }
}

/** Every generic default of the structs and enums in `items`, ordered after
 * each default it reads, so a default resolves against the named
 * declaration's own final defaults instead of its name-only placeholder
 * (`Outer<T = Inner>` with `Inner<U = i32>` declared later). A default that
 * leads back to itself is reported once, on the declaration the cycle
 * re-enters. */
function orderDefaultSlots(
  ctx: AnalysisContext,
  items: readonly (Parser.Item | Parser.Statement)[],
): readonly DefaultSlot[] {
  const structs = new Map<string, DeclaredSlots>();
  const enums = new Map<string, DeclaredSlots>();
  const roots: DefaultSlot[] = [];
  for (const item of items) {
    if (!isRegisteredTypeDecl(ctx, item)) continue;
    const slots = defaultSlotsOf(item);
    roots.push(...slots);
    (item.kind === "Struct" ? structs : enums).set(item.name.text, {
      declaration: item,
      slots,
    });
  }
  const slotsFor = (name: string): readonly DefaultSlot[] =>
    isSome(namedTypeToPrimitive(name))
      ? []
      : slotsOfResolvedName(name, {
          struct: { found: lookupStruct(ctx, name), declared: structs },
          enum: { found: lookupEnum(ctx, name), declared: enums },
        });
  const ordered: DefaultSlot[] = [];
  const placed = new Set<DefaultSlot>();
  const inProgress = new Set<DefaultSlot>();
  const reported = new Set<DefaultedTypeDecl>();
  const place = (slot: DefaultSlot): void => {
    if (placed.has(slot)) return;
    placed.add(slot);
    inProgress.add(slot);
    for (const dependency of defaultSlotDependencies(slot, slotsFor)) {
      if (!inProgress.has(dependency)) {
        place(dependency);
      } else if (!reported.has(dependency.declaration)) {
        reported.add(dependency.declaration);
        emitError(
          ctx,
          {
            kind: "SemGenericDefaultCycle",
            typeName: dependency.declaration.name.text,
            throughName: slot.declaration.name.text,
          },
          dependency.declaration.name.tokenId,
        );
      }
    }
    inProgress.delete(slot);
    ordered.push(slot);
  };
  for (const slot of roots) place(slot);
  return ordered;
}

/** The defaults of the declaration `name` resolves to, which is a struct
 * before an enum exactly as `resolveNamedType` picks one (a primitive name
 * is settled before either, by the caller). A name resolving to
 * a declaration of an enclosing scope has no slots here. */
function slotsOfResolvedName(
  name: string,
  candidates: {
    readonly struct: ResolvedCandidate;
    readonly enum: ResolvedCandidate;
  },
): readonly DefaultSlot[] {
  const { found, declared } =
    candidates.struct.found !== undefined ? candidates.struct : candidates.enum;
  if (found === undefined) return [];
  const entry = declared.get(name);
  return entry?.declaration.name.tokenId === found.name.tokenId
    ? entry.slots
    : [];
}

interface ResolvedCandidate {
  readonly found: Semantics.StructDecl | Semantics.EnumDecl | undefined;
  readonly declared: ReadonlyMap<string, DeclaredSlots>;
}

/** Whether `item` is the struct or enum that won its name's duplicate
 * check in the current frame, which is the only declaration whose body is
 * ever resolved. */
function isRegisteredTypeDecl(
  ctx: AnalysisContext,
  item: Parser.Item | Parser.Statement,
): item is DefaultedTypeDecl {
  const frame = currentFrame(ctx);
  if (item.kind === "Struct") {
    return frame.types.get(item.name.text)?.name.tokenId === item.name.tokenId;
  }
  if (item.kind === "Enum") {
    return frame.enums.get(item.name.text)?.name.tokenId === item.name.tokenId;
  }
  return false;
}

/** Extracts a `trait`'s name, its own supertrait names, its required
 * (bodiless) vs. default (bodied) method names, and its own directly
 * declared associated-type names from the parse tree - a `LifetimeTraitBound`
 * supertrait contributes nothing, since it names no trait. `methods`' own
 * `params`/`returnType` are left as unit placeholders here - real resolution
 * happens only in `analyzeTraitDecl`, once this trait reaches its own
 * analysis pass with a real `SelfContext` to resolve `Self`/`Self::Assoc`
 * against. */
export function buildTraitDecl(item: Parser.TraitDecl): Semantics.TraitDecl {
  const unitType: Semantics.Type = { kind: "UnitType", tokenId: item.tokenId };
  return {
    kind: "Trait",
    tokenId: item.tokenId,
    name: item.name.text,
    traitId: scopedTypeName(item.name.tokenId, item.name.text),
    supertraits: item.supertraits
      .filter(
        (bound): bound is Parser.PathTraitBound =>
          bound.kind === "PathTraitBound",
      )
      .map((bound) => bound.path.segments.at(-1) ?? ""),
    methods: item.items.flatMap((decl): readonly Semantics.TraitMethod[] => {
      if (decl.kind === "FunctionSignature") {
        return [
          {
            name: decl.name.text,
            isDefault: false,
            receiver: toMethodReceiver(decl.receiver),
            params: [],
            returnType: unitType,
            genericParams: genericParamNames(decl.generics),
            genericParamBounds: new Map(),
          },
        ];
      }
      if (decl.kind === "Function") {
        return [
          {
            name: decl.signature.name.text,
            isDefault: true,
            receiver: toMethodReceiver(decl.signature.receiver),
            params: [],
            returnType: unitType,
            genericParams: genericParamNames(decl.signature.generics),
            genericParamBounds: new Map(),
          },
        ];
      }
      return [];
    }),
    associatedTypes: requiredAssociatedTypeNames(item.items),
    methodBodies: [],
  };
}

export function analyzeEnum(
  ctx: AnalysisContext,
  item: Parser.EnumDecl,
): Semantics.EnumDecl {
  const scopedName = scopedTypeName(item.name.tokenId, item.name.text);
  const enumType: Semantics.Type = {
    kind: "EnumType",
    name: scopedName,
    lifetimeArguments: omittedLifetimes(item.generics),
    typeArguments: [],
  };
  const seenVariantNames = new Set<string>();
  for (const variant of item.variants) {
    if (seenVariantNames.has(variant.name.text)) {
      emitError(
        ctx,
        {
          kind: "SemDefinedMoreThanOnce",
          itemKind: "variant",
          name: variant.name.text,
        },
        variant.name.tokenId,
      );
    }
    seenVariantNames.add(variant.name.text);
  }
  checkUnusedGenericParams(
    ctx,
    item.generics,
    enumVariantUsedNames(item.variants),
  );
  pushGenericParams(ctx, item.generics);
  const variants = item.variants.map((variant) =>
    analyzeVariant(ctx, variant, enumType),
  );
  const genericParamDefaults = resolveGenericParamDefaults(ctx, item.generics);
  popGenericParams(ctx);
  return {
    ...item,
    name: { ...item.name, type: enumType },
    generics: genericParamNames(item.generics),
    genericParamDefaults,
    attributes: item.attributes.map((attr) => analyzeAttribute(ctx, attr)),
    variants,
    type: enumType,
  };
}

function analyzeVariant(
  ctx: AnalysisContext,
  variant: Parser.Variant,
  enumType: Semantics.Type,
): Semantics.Variant {
  return {
    ...variant,
    name: { ...variant.name, type: enumType },
    attributes: variant.attributes.map((attr) => analyzeAttribute(ctx, attr)),
    body: mapSome(variant.body, (body) => analyzeVariantBody(ctx, body)),
    type: enumType,
  };
}

function analyzeVariantBody(
  ctx: AnalysisContext,
  body: Parser.NamedFieldsBody | Parser.TupleFieldsBody,
): Semantics.NamedFieldsBody | Semantics.TupleFieldsBody {
  switch (body.kind) {
    case "NamedFields":
      return {
        ...body,
        fields: body.fields.map(
          (field: Parser.StructField): Semantics.StructField => {
            const fieldType = validateSlice1Type(
              ctx,
              field.type,
              field.type.tokenId,
            );
            return {
              ...field,
              name: analyzeIdentifier(ctx, field.name, fieldType),
              attributes: field.attributes.map((attr) =>
                analyzeAttribute(ctx, attr),
              ),
              type: fieldType,
            };
          },
        ),
      };
    case "TupleFields":
      return {
        ...body,
        fields: body.fields.map(
          (field: Parser.TupleField): Semantics.TupleField => ({
            ...field,
            attributes: field.attributes.map((attr) =>
              analyzeAttribute(ctx, attr),
            ),
            type: validateSlice1Type(ctx, field.type, field.type.tokenId),
          }),
        ),
      };
    default:
      assertNever(body, `Unexpected AST node: ${JSON.stringify(body)}`);
  }
}

export function analyzeStruct(
  ctx: AnalysisContext,
  item: Parser.StructDecl,
): Semantics.StructDecl {
  const scopedName = scopedTypeName(item.name.tokenId, item.name.text);
  checkUnusedGenericParams(ctx, item.generics, structFieldUsedNames(item.body));
  pushGenericParams(ctx, item.generics);
  const body = analyzeStructBody(ctx, item.body);
  const genericParamDefaults = resolveGenericParamDefaults(ctx, item.generics);
  popGenericParams(ctx);
  const decl: Semantics.StructDecl = {
    ...item,
    name: {
      ...item.name,
      type: {
        kind: "StructType",
        name: scopedName,
        lifetimeArguments: omittedLifetimes(item.generics),
        typeArguments: [],
      },
    },
    generics: genericParamNames(item.generics),
    genericParamDefaults,
    attributes: item.attributes.map((attr) => analyzeAttribute(ctx, attr)),
    body,
    type: {
      kind: "StructType",
      name: scopedName,
      lifetimeArguments: omittedLifetimes(item.generics),
      typeArguments: [],
    },
  };
  ctx.structDecls.set(scopedName, decl);
  return decl;
}

function analyzeStructBody(
  ctx: AnalysisContext,
  body: Parser.StructBody,
): Semantics.StructBody {
  switch (body.kind) {
    case "Unit":
      return body;
    case "NamedFields":
      return {
        ...body,
        fields: body.fields.map(
          (field: Parser.StructField): Semantics.StructField => {
            const fieldType = validateSlice1Type(
              ctx,
              field.type,
              field.type.tokenId,
            );
            return {
              ...field,
              name: analyzeIdentifier(ctx, field.name, fieldType),
              attributes: field.attributes.map((attr) =>
                analyzeAttribute(ctx, attr),
              ),
              type: fieldType,
            };
          },
        ),
      };
    case "TupleFields":
      return {
        ...body,
        fields: body.fields.map(
          (field: Parser.TupleField): Semantics.TupleField => ({
            ...field,
            attributes: field.attributes.map((attr) =>
              analyzeAttribute(ctx, attr),
            ),
            type: validateSlice1Type(ctx, field.type, field.type.tokenId),
          }),
        ),
      };
    default:
      assertNever(body, `Unexpected AST node: ${JSON.stringify(body)}`);
  }
}

export function analyzeAttribute(
  ctx: AnalysisContext,
  attribute: Parser.Attribute,
): Semantics.Attribute {
  return {
    ...attribute,
    name: analyzeIdentifier(ctx, attribute.name, {
      kind: "PrimitiveStringType",
    }),
    arguments: mapSome(attribute.arguments, (args) =>
      args.map((arg) => ({
        path: arg.path,
        literal: mapSome(arg.literal, (literal) => {
          switch (literal.kind) {
            case "StringLiteral":
              return analyzeStringLiteral(ctx, literal);
            case "IntLiteral":
              return analyzeIntLiteral(ctx, literal);
            default:
              return assertNever(
                literal,
                `Unexpected AST node: ${JSON.stringify(literal)}`,
              );
          }
        }),
      })),
    ),
  };
}
