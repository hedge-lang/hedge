import { fnSignatureType } from "./types/validate.js";
import { buildMethodIndex } from "./traits/methods.js";
import { dropImplApplies } from "./traits/dispatch.js";
import {
  collectAllItems,
  refreshTraitTypes,
  registerConstsAndStatics,
  registerImpls,
  reportForeignOverlaps,
  reportPendingBlanketOverlaps,
  registerTraits,
} from "./register.js";
import type {
  AnalysisContext,
  DepthedItem,
  ModuleExports,
  ModuleItem,
  AssociatedConst,
  Declaration,
  IndexedMethod,
  MemberOrigin,
  ScopeFrame,
  StructuralScope,
} from "./model.js";
import { type SemanticFacts, copyFacts, emptyFacts } from "./facts.js";
import {
  analyzeAttribute,
  registerTypeBodies,
  registerTypeNames,
} from "./declare.js";
import {
  BUILTIN_SCOPE,
  bind,
  currentFrame,
  emitError,
  withinFunction,
  newScopeFrame,
  extendStructuralScope,
  EMPTY_STRUCTURAL_SCOPE,
  scopedTypeName,
  isVisible,
} from "./context.js";
import { assert, assertNever } from "../assert.js";
import { analyzeItem } from "./check/core.js";
import { none, some } from "../option.js";
import type { Token } from "../lexer/token.js";
import type { Diagnostic } from "../diagnostics/index.js";
import type * as Parser from "../parser/ast.js";
import type * as Semantics from "./ast.js";
import { collectTypeDecls } from "./walk.js";
import { typeIdentity } from "./names.js";

export interface AnalysisResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly program: Semantics.Program;
  readonly facts: SemanticFacts;
  /** Whether a `Drop` impl applies to a struct type, bounds included. */
  readonly dropImplApplies: (type: Semantics.StructType) => boolean;
  /** Every struct and enum a value of the program can be, other modules'
   * included. */
  readonly typeDecls: readonly (Semantics.StructDecl | Semantics.EnumDecl)[];
}

export interface ModulesAnalysis<Module> {
  /** Each module as given, with what analysis made of it. */
  readonly modules: readonly {
    readonly module: Module;
    readonly diagnostics: readonly Diagnostic[];
    readonly program: Semantics.Program;
    /** Asked in the module's own scope, which holds its impls. */
    readonly dropImplApplies: AnalysisResult["dropImplApplies"];
    readonly typeDecls: AnalysisResult["typeDecls"];
    readonly facts: SemanticFacts;
  }[];
}

/** What one module declares and what is found wrong with it. Each has its own
 * top scope, impls and facts, seeded from the shared ones, so that of what one
 * module writes only the impls of its own types and traits reach another. */
interface ModuleScope {
  readonly source: Parser.Program;
  readonly path: readonly string[];
  readonly allItems: readonly DepthedItem[];
  readonly frame: ScopeFrame;
  readonly methodIndex: AnalysisContext["methodIndex"];
  readonly assocConstIndex: AnalysisContext["assocConstIndex"];
  readonly implRegistry: AnalysisContext["implRegistry"];
  readonly pendingBlanketOverlaps: AnalysisContext["pendingBlanketOverlaps"];
  readonly facts: AnalysisContext["facts"];
  readonly diagnostics: Diagnostic[];
}

/** Makes `scope` the module that names are looked up and declared in. */
function enterModule(ctx: AnalysisContext, scope: ModuleScope): void {
  ctx.frames[0] = scope.frame;
  ctx.modulePath = scope.path;
  ctx.methodIndex = scope.methodIndex;
  ctx.assocConstIndex = scope.assocConstIndex;
  ctx.diagnostics = scope.diagnostics;
  ctx.implRegistry = scope.implRegistry;
  ctx.pendingBlanketOverlaps = scope.pendingBlanketOverlaps;
  ctx.facts = scope.facts;
}

/** A scope for `source` that starts with everything `outer` has declared. */
function moduleScope(
  source: Parser.Program,
  path: readonly string[],
  outer: ModuleScope,
  enclosing: StructuralScope,
): ModuleScope {
  const { frame } = outer;
  return {
    source,
    path,
    allItems: collectAllItems(source.items, 0, enclosing),
    frame: {
      vars: new Map(frame.vars),
      constDecls: new Map(frame.constDecls),
      constValues: new Map(frame.constValues),
      staticTypes: new Map(frame.staticTypes),
      types: new Map(frame.types),
      enums: new Map(frame.enums),
      traits: new Map(frame.traits),
      kind: frame.kind,
    },
    methodIndex: new Map(outer.methodIndex),
    assocConstIndex: new Map(
      [...outer.assocConstIndex].map(([type, byName]) => [
        type,
        new Map(byName),
      ]),
    ),
    implRegistry: [...outer.implRegistry],
    pendingBlanketOverlaps: [],
    facts: copyFacts(outer.facts),
    diagnostics: [],
  };
}

function bindFunctions(
  ctx: AnalysisContext,
  items: readonly Parser.Item[],
): void {
  const topLevelFunctionNames = new Set<string>();
  for (const item of items) {
    if (item.kind !== "Function" && item.kind !== "FunctionSignature") {
      continue;
    }
    const signature = item.kind === "Function" ? item.signature : item;
    if (topLevelFunctionNames.has(signature.name.text)) {
      withinFunction(ctx, signature.name.tokenId, () =>
        emitError(
          ctx,
          {
            kind: "SemDefinedMoreThanOnce",
            itemKind: "function",
            name: signature.name.text,
          },
          signature.name.tokenId,
        ),
      );
    } else {
      topLevelFunctionNames.add(signature.name.text);
      bind(ctx, signature.name.text, {
        type: fnSignatureType(ctx, signature),
        mutable: false,
        declaration: none(),
      });
    }
  }
  // A tuple struct's name shares the value namespace with functions -
  // checked after the loop above, so declaration order doesn't matter.
  for (const structDecl of currentFrame(ctx).types.values()) {
    if (
      structDecl.body.kind === "TupleFields" &&
      topLevelFunctionNames.has(structDecl.name.text)
    ) {
      emitError(
        ctx,
        {
          kind: "SemFunctionTupleStructNamespaceClash",
          name: structDecl.name.text,
        },
        structDecl.name.tokenId,
      );
    }
  }
}

interface OwnIdentities {
  readonly types: ReadonlySet<string>;
  readonly traits: ReadonlySet<string>;
}

/** The identities of the types and traits `scope` declares itself. */
function declaredBy(scope: ModuleScope, shared: ModuleScope): OwnIdentities {
  const identities = ({
    frame,
  }: ModuleScope): { types: string[]; traits: string[] } => ({
    types: [...frame.types.values(), ...frame.enums.values()].map((decl) =>
      typeIdentity(decl.type),
    ),
    traits: [...frame.traits].map(([name, tokenId]) =>
      scopedTypeName(tokenId, name),
    ),
  });
  const inherited = identities(shared);
  const all = identities(scope);
  const inheritedNames = new Set([...inherited.types, ...inherited.traits]);
  const own = (name: string): boolean => !inheritedNames.has(name);
  return {
    types: new Set(all.types.filter(own)),
    traits: new Set(all.traits.filter(own)),
  };
}

/** Decides what each module's own registration could not: overlaps that turn
 * on a blanket impl's bounds, which any module's impls may meet, and overlaps
 * between modules. One between modules is reported once, at the blanket impl
 * if only one of the two is, and at the later module's otherwise. */
function reportPackageOverlaps(
  ctx: AnalysisContext,
  written: readonly {
    readonly scope: ModuleScope;
    readonly impls: AnalysisContext["implRegistry"];
  }[],
  everyImpl: AnalysisContext["implRegistry"],
): void {
  for (const [at, { scope, impls }] of written.entries()) {
    enterModule(ctx, scope);
    ctx.implRegistry = everyImpl;
    reportPendingBlanketOverlaps(ctx);
    for (const impl of impls) {
      const others = written.flatMap((other, otherAt) =>
        other.impls.filter((theirs) => {
          if (otherAt === at) return false;
          if (impl.isBlanket === theirs.isBlanket) return otherAt < at;
          return impl.isBlanket;
        }),
      );
      reportForeignOverlaps(ctx, impl, others);
    }
  }
}

/** Gives every other module the impls of each module's own types and traits.
 * No other module can write an impl for those, though a blanket impl of its
 * own can still overlap one, which is reported. */
function shareImpls(
  ctx: AnalysisContext,
  scopes: readonly ModuleScope[],
  shared: ModuleScope,
): void {
  const inherited = new Set(shared.implRegistry);
  const written = scopes.map((scope) => ({
    scope,
    impls: scope.implRegistry.filter((impl) => !inherited.has(impl)),
  }));
  for (const { scope, impls } of written) {
    const { types, traits } = declaredBy(scope, shared);
    const offered = impls
      .filter(
        (impl) => traits.has(impl.traitName) || types.has(impl.targetTypeName),
      )
      .map((impl) => {
        if (!impl.isBlanket) return impl;
        return { ...impl, methodReceivers: some(types) };
      });
    for (const other of scopes) {
      if (other !== scope) other.implRegistry.push(...offered);
    }
  }
  const everyImpl = [
    ...shared.implRegistry,
    ...written.flatMap(({ impls }) => impls),
  ];
  reportPackageOverlaps(ctx, written, everyImpl);
}

function isMemberVisible(
  origin: MemberOrigin,
  from: readonly string[],
): boolean {
  return origin.kind === "trait" || isVisible(origin.declared, from);
}

function visibleMethods(
  methods: readonly IndexedMethod[],
  from: readonly string[],
): readonly IndexedMethod[] {
  return methods.filter((method) => isMemberVisible(method.origin, from));
}

function visibleConsts(
  consts: ReadonlyMap<string, AssociatedConst>,
  from: readonly string[],
): Map<string, AssociatedConst> {
  return new Map(
    [...consts].filter(([, each]) => isMemberVisible(each.origin, from)),
  );
}

/** Gives every other module the methods and associated consts of each module's
 * own types. */
function shareMethods(
  scopes: readonly ModuleScope[],
  shared: ModuleScope,
): void {
  for (const scope of scopes) {
    for (const type of declaredBy(scope, shared).types) {
      const methods = scope.methodIndex.get(type);
      const consts = scope.assocConstIndex.get(type);
      for (const other of scopes) {
        if (methods !== undefined) {
          other.methodIndex.set(type, visibleMethods(methods, other.path));
        }
        if (consts !== undefined) {
          other.assocConstIndex.set(type, visibleConsts(consts, other.path));
        }
      }
    }
  }
}

/** Declares and analyzes `scopes` together. Each step runs for all of them
 * before the next starts, so a step can read what any of them declared in an
 * earlier one. `shared` holds the items in scope in every one. */
function analyzeScopes<Entry extends { readonly scope: ModuleScope }>(
  ctx: AnalysisContext,
  entries: readonly Entry[],
  shared: ModuleScope,
  inherited: readonly DepthedItem[],
): readonly { readonly entry: Entry; readonly program: Semantics.Program }[] {
  const each = (step: (scope: ModuleScope) => void): void => {
    for (const { scope } of entries) {
      enterModule(ctx, scope);
      step(scope);
    }
  };
  // Before functions, so a signature can name any declared type. The bodies
  // wait for the trait registry: a field or variant typed `dyn Trait` reads
  // the trait's object-safety from it.
  each(({ source }) => {
    registerTypeNames(ctx, source.items);
  });
  each(({ allItems }) => {
    registerTraits(ctx, allItems);
  });
  each(({ source }) => {
    registerTypeBodies(ctx, source.items);
  });
  each(({ allItems }) => {
    refreshTraitTypes(ctx, allItems);
  });
  each(({ allItems }) => {
    registerImpls(ctx, allItems, inherited);
  });
  const scopes = entries.map(({ scope }) => scope);
  shareImpls(ctx, scopes, shared);
  each(({ allItems }) => {
    buildMethodIndex(ctx, allItems);
  });
  shareMethods(scopes, shared);
  each(({ source }) => {
    bindFunctions(ctx, source.items);
  });
  each(({ source }) => {
    registerConstsAndStatics(ctx, source.items);
  });
  return entries.map((entry) => {
    enterModule(ctx, entry.scope);
    const { source } = entry.scope;
    const attributes = source.attributes.map((attr) =>
      analyzeAttribute(ctx, attr),
    );
    const items = source.items.map((item) => analyzeItem(ctx, item));
    return { entry, program: { kind: "Program", attributes, items } };
  });
}

// eslint-disable-next-line complexity -- Routing function over the full Item union
function exportedItem(
  item: Parser.Item,
  module: readonly string[],
): readonly (readonly [string, ModuleItem])[] {
  const entry = (
    name: Parser.Identifier,
    kind: ModuleItem["kind"],
    visibility: Declaration["visibility"],
  ): readonly (readonly [string, ModuleItem])[] => [
    [name.text, { kind, declared: { visibility, module } }],
  ];
  switch (item.kind) {
    case "Function":
      return entry(item.signature.name, "Function", item.signature.visibility);
    case "FunctionSignature":
      return entry(item.name, "Function", item.visibility);
    case "Struct":
    case "Enum":
    case "Const":
    case "Static":
    case "Trait":
    case "TypeAlias":
      return entry(item.name, "Other", item.visibility);
    case "Impl":
    case "LetStatement":
    case "ExpressionStatement":
    case "StringLiteral":
    case "IntLiteral":
    case "FloatLiteral":
    case "BoolLiteral":
    case "CharLiteral":
    case "PathExpression":
    case "CallExpression":
    case "ReferenceExpression":
    case "DereferenceExpression":
    case "BinaryExpression":
    case "UnaryExpression":
    case "AssignExpression":
    case "CompoundAssignExpression":
    case "FieldAccessExpression":
    case "MethodCallExpression":
    case "IndexExpression":
    case "TupleExpression":
    case "ArrayExpression":
    case "ArrayRepeatExpression":
    case "StructExpression":
    case "RangeExpression":
    case "IfExpression":
    case "LetExpression":
    case "MatchExpression":
    case "WhileExpression":
    case "Block":
    case "Identifier":
      return [];
    default:
      return assertNever(item, "item");
  }
}

function exportsOf(scope: ModuleScope): ModuleExports {
  const items = scope.source.items.flatMap((item) =>
    exportedItem(item, scope.path),
  );
  // A function may share its name with a type, and a path call means the
  // function, so functions go in last.
  const others = items.filter(([, item]) => item.kind === "Other");
  const functions = items.filter(([, item]) => item.kind === "Function");
  return { frame: scope.frame, items: new Map([...others, ...functions]) };
}

/**
 * Run semantic analysis (name resolution and type inference) over the modules
 * of a package, with the items of `prelude` in scope in every one. Each
 * module's program comes back with the prelude's items ahead of its own.
 */
export function analyzeModules<
  Module extends {
    readonly source: Parser.Program;
    readonly modulePath?: readonly string[];
  },
>(
  prelude: readonly Parser.Item[],
  modules: readonly Module[],
  tokens: readonly Token[],
): ModulesAnalysis<Module> {
  const rootFrame = newScopeFrame();
  for (const [name, scopedVariable] of BUILTIN_SCOPE) {
    rootFrame.vars.set(name, scopedVariable);
  }
  const ctx: AnalysisContext = {
    modules: new Map(),
    modulePath: [],
    frames: [rootFrame],
    untypedLets: new Map(),
    guardFrames: [],
    diagnostics: [],
    currentFunction: none(),
    tokens,
    constResolving: new Set(),
    genericParamStack: [],
    genericParamBoundStack: [],
    implRegistry: [],
    pendingBlanketOverlaps: [],
    traitRegistry: new Map(),
    structDecls: new Map(),
    methodIndex: new Map(),
    assocConstIndex: new Map(),
    facts: emptyFacts(),
    selfContextStack: [],
  };
  const shared: ModuleScope = {
    source: { kind: "Program", items: [...prelude], attributes: [] },
    path: [],
    allItems: collectAllItems(prelude, 0),
    frame: rootFrame,
    methodIndex: ctx.methodIndex,
    assocConstIndex: ctx.assocConstIndex,
    implRegistry: ctx.implRegistry,
    pendingBlanketOverlaps: ctx.pendingBlanketOverlaps,
    facts: ctx.facts,
    diagnostics: ctx.diagnostics,
  };
  const [library] = analyzeScopes(ctx, [{ scope: shared }], shared, []);
  assert(library !== undefined, "the prelude was not analyzed");
  const enclosing = extendStructuralScope(EMPTY_STRUCTURAL_SCOPE, prelude);
  const scoped = modules.map((module) => ({
    module,
    scope: moduleScope(
      module.source,
      module.modulePath ?? [],
      shared,
      enclosing,
    ),
  }));
  for (const { scope } of scoped) {
    ctx.modules.set(scope.path.join("::"), exportsOf(scope));
  }
  const analyzed = analyzeScopes(ctx, scoped, shared, shared.allItems);
  // Each module's program holds its own declarations only.
  const typeDecls = [
    ...collectTypeDecls(library.program),
    ...analyzed.flatMap(({ program }) => collectTypeDecls(program)),
  ];
  return {
    modules: analyzed.map(({ entry: { module, scope }, program }) => ({
      module,
      diagnostics: [...library.entry.scope.diagnostics, ...scope.diagnostics],
      program: {
        ...program,
        items: [...library.program.items, ...program.items],
      },
      facts: scope.facts,
      typeDecls,
      dropImplApplies: (type: Semantics.StructType): boolean => {
        enterModule(ctx, scope);
        return dropImplApplies(ctx, type);
      },
    })),
  };
}

/**
 * Run semantic analysis (name resolution and type inference) over a parsed
 * program, which is analyzed as a package of one module with the items of
 * `prelude` in scope.
 */
export function analyze(
  program: Parser.Program,
  tokens: readonly Token[],
  prelude: readonly Parser.Item[] = [],
): AnalysisResult {
  const { modules } = analyzeModules(prelude, [{ source: program }], tokens);
  const [only] = modules;
  assert(only !== undefined, "one program makes one module");
  return {
    diagnostics: only.diagnostics,
    program: only.program,
    facts: only.facts,
    dropImplApplies: only.dropImplApplies,
    typeDecls: only.typeDecls,
  };
}
