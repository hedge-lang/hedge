import { fnSignatureType } from "./types/validate.js";
import { buildMethodIndex } from "./traits/methods.js";
import { dropImplApplies } from "./traits/dispatch.js";
import {
  collectAllItems,
  refreshTraitTypes,
  registerConstsAndStatics,
  registerImpls,
  registerTraits,
} from "./register.js";
import type {
  AnalysisContext,
  DepthedItem,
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
} from "./context.js";
import { assert } from "../assert.js";
import { analyzeItem } from "./check/core.js";
import { none } from "../option.js";
import type { Token } from "../lexer/token.js";
import type { Diagnostic } from "../diagnostics/index.js";
import type * as Parser from "../parser/ast.js";
import type * as Semantics from "./ast.js";

export interface AnalysisResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly program: Semantics.Program;
  readonly facts: SemanticFacts;
  /** Whether a `Drop` impl applies to a struct type, bounds included. */
  readonly dropImplApplies: (type: Semantics.StructType) => boolean;
}

export interface ModulesAnalysis<Module> {
  /** Each module as given, with what analysis made of it. */
  readonly modules: readonly {
    readonly module: Module;
    readonly diagnostics: readonly Diagnostic[];
    readonly program: Semantics.Program;
    /** Asked in the module's own scope, which holds its impls. */
    readonly dropImplApplies: AnalysisResult["dropImplApplies"];
    readonly facts: SemanticFacts;
  }[];
}

/** What one module declares and what is found wrong with it. Each has its own
 * top scope, impls and facts, seeded from the shared ones, so that nothing of
 * one module reaches another. */
interface ModuleScope {
  readonly source: Parser.Program;
  readonly allItems: readonly DepthedItem[];
  readonly frame: ScopeFrame;
  readonly methodIndex: AnalysisContext["methodIndex"];
  readonly assocConstIndex: AnalysisContext["assocConstIndex"];
  readonly implRegistry: AnalysisContext["implRegistry"];
  readonly facts: AnalysisContext["facts"];
  readonly diagnostics: Diagnostic[];
}

/** Makes `scope` the module that names are looked up and declared in. */
function enterModule(ctx: AnalysisContext, scope: ModuleScope): void {
  ctx.frames[0] = scope.frame;
  ctx.methodIndex = scope.methodIndex;
  ctx.assocConstIndex = scope.assocConstIndex;
  ctx.diagnostics = scope.diagnostics;
  ctx.implRegistry = scope.implRegistry;
  ctx.facts = scope.facts;
}

/** A scope for `source` that starts with everything `outer` has declared. */
function moduleScope(
  source: Parser.Program,
  outer: ModuleScope,
  enclosing: StructuralScope,
): ModuleScope {
  const { frame } = outer;
  return {
    source,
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

/** Declares and analyzes `scopes` together. Each step runs for all of them
 * before the next starts, so a step can read what any of them declared in an
 * earlier one. `shared` holds the items in scope in every one. */
function analyzeScopes<Entry extends { readonly scope: ModuleScope }>(
  ctx: AnalysisContext,
  entries: readonly Entry[],
  shared: readonly DepthedItem[],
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
    registerImpls(ctx, allItems, shared);
  });
  each(({ allItems }) => {
    buildMethodIndex(ctx, allItems);
  });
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

/**
 * Run semantic analysis (name resolution and type inference) over the modules
 * of a package, with the items of `prelude` in scope in every one. Each
 * module's program comes back with the prelude's items ahead of its own.
 */
export function analyzeModules<
  Module extends { readonly source: Parser.Program },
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
    methodIndex: new Map(),
    assocConstIndex: new Map(),
    facts: emptyFacts(),
    selfContextStack: [],
  };
  const shared: ModuleScope = {
    source: { kind: "Program", items: [...prelude], attributes: [] },
    allItems: collectAllItems(prelude, 0),
    frame: rootFrame,
    methodIndex: ctx.methodIndex,
    assocConstIndex: ctx.assocConstIndex,
    implRegistry: ctx.implRegistry,
    facts: ctx.facts,
    diagnostics: ctx.diagnostics,
  };
  const [library] = analyzeScopes(ctx, [{ scope: shared }], []);
  assert(library !== undefined, "the prelude was not analyzed");
  const enclosing = extendStructuralScope(EMPTY_STRUCTURAL_SCOPE, prelude);
  const scoped = modules.map((module) => ({
    module,
    scope: moduleScope(module.source, shared, enclosing),
  }));
  const analyzed = analyzeScopes(ctx, scoped, shared.allItems);
  return {
    modules: analyzed.map(({ entry: { module, scope }, program }) => ({
      module,
      diagnostics: [...library.entry.scope.diagnostics, ...scope.diagnostics],
      program: {
        ...program,
        items: [...library.program.items, ...program.items],
      },
      facts: scope.facts,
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
  };
}
