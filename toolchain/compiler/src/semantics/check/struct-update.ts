import type { DisposableField } from "../facts.js";
import { isAbstract } from "../names.js";
import { isSome, type Option } from "../../option.js";
import { emitError } from "../context.js";
import { genericBindings } from "../needs-drop.js";
import { substituteGenericType } from "../substitute.js";
import { hasCapability } from "../type-capabilities.js";
import type { AnalysisContext } from "../model.js";
import { describeType } from "../names.js";
import { typesAgree } from "../type-equality.js";
import type * as Semantics from "../ast.js";

function referentOf(type: Semantics.Type): Semantics.Type {
  return type.kind === "ReferenceType" ? referentOf(type.referent) : type;
}

/** The fields the result of an update releases, in declaration order: the
 * carried ones are its own as much as the written ones. */
function ownedFields(
  decl: Semantics.StructDecl,
  type: Semantics.StructType,
): readonly DisposableField[] {
  if (decl.body.kind !== "NamedFields") return [];
  const bindings = genericBindings(decl, type);
  return decl.body.fields.flatMap((field) => {
    const fieldType = substituteGenericType(field.type, bindings);
    if (hasCapability(fieldType, "copy")) return [];
    return [{ name: field.name.text, abstract: isAbstract(fieldType) }];
  });
}

export function checkUpdateBase(
  ctx: AnalysisContext,
  base: Option<Semantics.Expression>,
  { decl, built }: { decl: Semantics.StructDecl; built: Semantics.Type },
  tokenId: number,
): void {
  if (!isSome(base)) return;
  const found = referentOf(base.value.type);
  if (built.kind === "StructType") {
    ctx.facts.updateReleases.set(tokenId, ownedFields(decl, built));
  }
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
