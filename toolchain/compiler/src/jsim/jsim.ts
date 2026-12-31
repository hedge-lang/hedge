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
import { createJsimContext } from "./context.js";
import { collectMethodOwners } from "../semantics/walk.js";
import type { SemanticFacts } from "../semantics/facts.js";
import type { FunctionOwnership } from "../ownership/drop-placement.js";
import { isSome } from "../option.js";
import type { Token } from "../lexer/token.js";
import { isPreludeToken } from "../lexer/synthetic-span.js";
import type * as JSIM from "./ast.js";
import type * as Semantics from "../semantics/ast.js";

export function toJsim(
  program: Semantics.Program,
  tokens: readonly Token[],
  ownership: ReadonlyMap<string, FunctionOwnership>,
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
  const ctx = createJsimContext(
    tokens,
    ownership,
    topLevelNames,
    topLevelFunctionNames,
    facts,
  );
  const methodOwners = collectMethodOwners(program);
  reserveMethodFreeFnNames(ctx, methodOwners);
  reserveHoistedWitnessConsts(ctx);
  reserveSpecializedNames(ctx);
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
        ...hoistedWitnessDecls(ctx),
        ...bodyItems,
        ...specializedFunctionCopies(ctx, bodyItems),
      ],
      preludeFns,
    ),
  };
}
