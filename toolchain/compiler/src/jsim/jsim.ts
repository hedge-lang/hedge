import { reserveTopLevelName } from "./rename.js";
import {
  hoistedWitnessDecls,
  reserveHoistedWitnessConsts,
  reserveMethodFreeFnNames,
  reserveSpecializedNames,
} from "./witnesses.js";
import { pruneUnreferencedFunctions } from "./parts/prune.js";
import { toDocComment } from "./parts/doc-comment.js";
import {
  parseItem,
  parseMethodBodies,
  specializedFunctionCopies,
} from "./items.js";
import { createJsimContext, type JsimContext } from "./context.js";
import { collectMethodOwners } from "../semantics/walk.js";
import type { SemanticFacts } from "../semantics/facts.js";
import type { DropPlan } from "../ownership/drop-plan.js";
import { isSome, none, some } from "../option.js";
import type { Token } from "../lexer/token.js";
import { isPreludeToken } from "../lexer/synthetic-span.js";
import type * as JSIM from "./ast.js";
import { WITNESS_CACHE_HELPER_NAME } from "./ast.js";
import type * as Semantics from "../semantics/ast.js";

/** A second name for each module function that a module path names and a
 * nested function hides. A function is hoisted, so it can be read here. */
function declareModuleAliases(ctx: JsimContext): JSIM.LetStatement[] {
  const { moduleUses, nestedFunctionNames } = ctx.facts;
  const hidden = [...new Set(moduleUses.values())].filter((name) =>
    nestedFunctionNames.has(name),
  );
  return hidden.map((name) => {
    const alias = reserveTopLevelName(ctx, `__hedgeModule_${name}`);
    ctx.moduleAliases.set(name, alias);
    return {
      kind: "LetStatement",
      name: alias,
      mutable: false,
      value: some({ kind: "Identifier", value: name, type: none() }),
      docComment: none(),
      span: { start: 0, end: 0 },
      dispose: false,
    };
  });
}

export function toJsim(
  program: Semantics.Program,
  tokens: readonly Token[],
  drops: DropPlan,
  facts: SemanticFacts,
): JSIM.Program {
  const topLevelNames = new Set<string>();
  const topLevelFunctionNames = new Map<number, string>();
  for (const item of program.items) {
    if (item.kind === "Function") {
      topLevelNames.add(item.signature.name.text);
      topLevelFunctionNames.set(
        item.signature.tokenId,
        item.signature.name.text,
      );
    } else if (item.kind === "Const" && isSome(item.visibility)) {
      // A pub const's own name becomes a real top-level JS binding too
      // (see `emitConstPart`), same as a function's - a static's mangled
      // backing name needs the same collision protection against it.
      topLevelNames.add(item.name.text);
    }
  }
  // A static emits a function of its own name.
  const staticNames = program.items
    .filter((item) => item.kind === "Static")
    .map((item) => item.name.text);
  // A module path reads a static past a local of its name, so such a local
  // is renamed.
  const namedByPath = new Set(facts.moduleUses.values());
  for (const name of staticNames) {
    if (namedByPath.has(name)) topLevelNames.add(name);
  }
  const ctx = createJsimContext(
    tokens,
    drops,
    topLevelNames,
    new Set([...facts.nestedFunctionNames, ...staticNames]),
    topLevelFunctionNames,
    facts,
  );
  const methodOwners = collectMethodOwners(program);
  reserveMethodFreeFnNames(ctx, methodOwners);
  reserveHoistedWitnessConsts(ctx);
  reserveSpecializedNames(ctx);
  const moduleAliases = declareModuleAliases(ctx);
  const witnessCache = reserveTopLevelName(ctx, WITNESS_CACHE_HELPER_NAME);
  const preludeFns = new Set<string>();
  const bodyItems = [
    ...methodOwners.flatMap((owner) => {
      const fns = parseMethodBodies(ctx, owner);
      if (isPreludeToken(tokens, owner.tokenId)) {
        for (const fn of fns) {
          if (fn.kind === "Function") preludeFns.add(fn.name);
        }
      }
      return fns;
    }),
    ...program.items.flatMap((i) => parseItem(ctx, i)),
  ];
  return {
    kind: "Program",
    docComment: toDocComment(program.attributes),
    items: pruneUnreferencedFunctions(
      [
        ...moduleAliases,
        ...hoistedWitnessDecls(ctx, witnessCache),
        ...bodyItems,
        ...specializedFunctionCopies(ctx, bodyItems),
      ],
      preludeFns,
    ),
  };
}
