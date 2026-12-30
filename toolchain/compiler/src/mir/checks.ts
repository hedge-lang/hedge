/** The branches that ask a pattern's questions of a place. */

import {
  endBlock,
  goto,
  newLabel,
  startBlock,
  type Builder,
  type Label,
} from "./builder.js";
import type { Alternative, Check } from "./patterns.js";

/** Branches to `whenFalse` unless every check passes. */
export function lowerTests(
  builder: Builder,
  checks: readonly Check[],
  whenFalse: Label,
  tokenId: number,
): void {
  for (const check of checks) {
    if (check.kind === "Either") {
      lowerEither(builder, check.alternatives, whenFalse, tokenId);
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

/** Branches to `whenFalse` unless one of the alternatives passes. */
function lowerEither(
  builder: Builder,
  alternatives: readonly Alternative[],
  whenFalse: Label,
  tokenId: number,
): void {
  const passed = newLabel(builder);
  alternatives.forEach((alternative, index) => {
    const last = index === alternatives.length - 1;
    let next = whenFalse;
    if (!last) next = newLabel(builder);
    lowerTests(builder, alternative.tests, next, tokenId);
    goto(builder, tokenId, passed);
    if (!last) startBlock(builder, next);
  });
  startBlock(builder, passed);
}
