/** The branches that ask a pattern's questions of a place. */

import { isSome, none, some, type Option } from "../option.js";
import type * as Semantics from "../semantics/ast.js";
import type { Operand, Place } from "./ast.js";
import {
  declareTemporary,
  endBlock,
  goto,
  localPlace,
  newLabel,
  startBlock,
  store,
  use,
  type Builder,
  type Label,
} from "./builder.js";
import type { Check, Either } from "./patterns.js";

/** Branches to `whenFalse` unless every check passes. */
export function lowerTests(
  builder: Builder,
  checks: readonly Check[],
  whenFalse: Label,
  tokenId: number,
  record: boolean,
): void {
  for (const check of checks) {
    if (check.kind === "Either") {
      lowerEither(builder, check, whenFalse, tokenId, record);
      continue;
    }
    const { place, test } = check;
    const whenTrue = newLabel(builder);
    endBlock(builder, {
      kind: "Test",
      tokenId,
      place,
      test,
      whenTrue,
      whenFalse,
    });
    startBlock(builder, whenTrue);
  }
}

/** Branches to `whenFalse` unless one of the alternatives passes. With
 * `record`, notes which one, for use after code that can change the answer. */
function lowerEither(
  builder: Builder,
  either: Either,
  whenFalse: Label,
  tokenId: number,
  record: boolean,
): void {
  const { alternatives, choice } = either;
  let taken: Option<Place> = none();
  if (record && isSome(choice)) {
    const type: Semantics.Type = { kind: "PrimitiveUsizeType" };
    const local = declareTemporary(builder, type);
    builder.choices.set(choice.value, local);
    taken = some(localPlace(local));
  }
  const passed = newLabel(builder);
  alternatives.forEach((alternative, index) => {
    const last = index === alternatives.length - 1;
    let next = whenFalse;
    if (!last) next = newLabel(builder);
    lowerTests(builder, alternative.tests, next, tokenId, record);
    if (isSome(taken)) {
      const value: Operand = { kind: "Const", value: String(index) };
      store(builder, taken.value, tokenId, use(value, false));
    }
    goto(builder, tokenId, passed);
    if (!last) startBlock(builder, next);
  });
  startBlock(builder, passed);
}
