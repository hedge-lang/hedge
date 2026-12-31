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
import type { AnalysisContext } from "./model.js";
import { type SemanticFacts, emptyFacts } from "./facts.js";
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
} from "./context.js";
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

/**
 * Run semantic analysis (name resolution and type inference) over a parsed program.
 *
 * Slice-1 scope: a builtin prelude, then per-function and per-block scopes;
 * `let` binds into the current scope after its initializer is analyzed.
 */
export function analyze(
  program: Parser.Program,
  tokens: readonly Token[],
): AnalysisResult {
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
  // Before functions, so a signature can name any declared type. The bodies
  // wait for the trait registry: a field or variant typed `dyn Trait` reads
  // the trait's object-safety from it.
  registerTypeNames(ctx, program.items);
  const allItems = collectAllItems(program.items, 0);
  registerTraits(ctx, allItems);
  registerTypeBodies(ctx, program.items);
  refreshTraitTypes(ctx, allItems);
  registerImpls(ctx, allItems);
  buildMethodIndex(ctx, allItems);
  const topLevelFunctionNames = new Set<string>();
  for (const item of program.items) {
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
  // checked after both loops above, so declaration order doesn't matter.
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
  registerConstsAndStatics(ctx, program.items);
  const attributes = program.attributes.map((attr) =>
    analyzeAttribute(ctx, attr),
  );
  const items = program.items.map((item) => analyzeItem(ctx, item));
  return {
    diagnostics: ctx.diagnostics,
    program: { ...program, attributes, items },
    facts: ctx.facts,
    dropImplApplies: (type) => dropImplApplies(ctx, type),
  };
}
