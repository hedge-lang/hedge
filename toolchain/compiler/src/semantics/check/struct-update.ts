import { isSome, type Option } from "../../option.js";
import { emitError } from "../context.js";
import type { AnalysisContext } from "../model.js";
import { describeType } from "../names.js";
import { typesAgree } from "../type-equality.js";
import type * as Semantics from "../ast.js";

function referentOf(type: Semantics.Type): Semantics.Type {
  return type.kind === "ReferenceType" ? referentOf(type.referent) : type;
}

export function checkUpdateBase(
  ctx: AnalysisContext,
  base: Option<Semantics.Expression>,
  built: Semantics.Type,
  tokenId: number,
): void {
  if (!isSome(base)) return;
  const found = referentOf(base.value.type);
  if (typesAgree(built, found)) return;
  emitError(
    ctx,
    {
      kind: "SemStructUpdateBaseMismatch",
      expected: describeType(built),
      found: describeType(found),
    },
    tokenId,
  );
}
