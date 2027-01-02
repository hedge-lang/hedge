import { isVisible, lookupEnum, lookupStruct, lookupTrait } from "./context.js";
import { type Option, isSome, none, some } from "../option.js";
import type { AnalysisContext, ModuleExports, ModuleItem } from "./model.js";
import type { DiagnosticKind } from "../diagnostics/index.js";

/** What a path's leading segments say about where it starts. */
type ModulePrefix =
  | { readonly kind: "None" }
  | { readonly kind: "AboveRoot" }
  | {
      readonly kind: "Module";
      readonly base: readonly string[];
      readonly rest: readonly string[];
    };

function readModulePrefix(
  ctx: AnalysisContext,
  segments: readonly string[],
): ModulePrefix {
  const [head, ...rest] = segments;
  if (head === "self") return { kind: "Module", base: ctx.modulePath, rest };
  if (head === "package") return { kind: "Module", base: [], rest };
  if (head !== "super") return { kind: "None" };
  let climbed = 1;
  while (rest[climbed - 1] === "super") climbed += 1;
  const depth = ctx.modulePath.length - climbed;
  if (depth < 0) return { kind: "AboveRoot" };
  return {
    kind: "Module",
    base: ctx.modulePath.slice(0, depth),
    rest: rest.slice(climbed - 1),
  };
}

/** A type named `package` is still reachable by its name. */
export function namesType(ctx: AnalysisContext, name: string): boolean {
  return (
    lookupStruct(ctx, name) !== undefined ||
    lookupEnum(ctx, name) !== undefined ||
    lookupTrait(ctx, name) !== undefined
  );
}

export interface ModuleTarget {
  readonly module: ModuleExports;
  readonly name: string;
  readonly item: ModuleItem;
}

/** The item a `self::`, `super::` or `package::` path reaches. */
export function findModuleItem(
  ctx: AnalysisContext,
  segments: readonly string[],
): Option<ModuleTarget> {
  // `package::A` is the item of a type named `package`, if one is in scope. A
  // longer path can only be a module path.
  if (segments.length === 2 && namesType(ctx, segments[0] ?? "")) return none();
  const prefix = readModulePrefix(ctx, segments);
  if (prefix.kind !== "Module") return none();
  const { base, rest } = prefix;
  const name = rest.at(-1);
  if (name === undefined) return none();
  const module = ctx.modules.get([...base, ...rest.slice(0, -1)].join("::"));
  const item = module?.items.get(name);
  if (module === undefined || item === undefined) return none();
  if (!isVisible(item.declared, ctx.modulePath)) return none();
  return some({ module, name, item });
}

/** Whether a file, or a directory of files, sits at `modulePath`. */
function isModule(
  ctx: AnalysisContext,
  modulePath: readonly string[],
): boolean {
  const key = modulePath.join("::");
  if (ctx.modules.has(key)) return true;
  return [...ctx.modules.keys()].some((other) => other.startsWith(`${key}::`));
}

/** Why a prefixed path reaches nothing usable: it is cut after its first
 * segment that is not a module, which either is some other item or names
 * nothing. */
function unreachedKind(
  ctx: AnalysisContext,
  segments: readonly string[],
  base: readonly string[],
  rest: readonly string[],
): DiagnosticKind {
  const missing = rest
    .slice(0, -1)
    .findIndex((_, at) => !isModule(ctx, [...base, ...rest.slice(0, at + 1)]));
  let at = missing;
  if (missing < 0) at = rest.length - 1;
  const owner = ctx.modules.get([...base, ...rest.slice(0, at)].join("::"));
  const path = segments
    .slice(0, segments.length - rest.length + at + 1)
    .join("::");
  if (owner?.items.has(rest[at] ?? "") === true) {
    return { kind: "SemModulePathNotFunction", path };
  }
  return { kind: "SemModuleNotFound", path };
}

/** The help for a path to another module's function, const or static that
 * leaves off where it starts. */
function unprefixedPathFailure(
  ctx: AnalysisContext,
  segments: readonly string[],
): Option<DiagnosticKind> {
  const [head] = segments;
  if (segments.length < 2 || head === undefined) return none();
  if (namesType(ctx, head)) return none();
  const written = segments.join("::");
  const prefix = ["self", "package"].find((each) => {
    const target = findModuleItem(ctx, [each, ...segments]);
    return isSome(target) && target.value.item.kind !== "Other";
  });
  if (prefix === undefined) return none();
  return some({
    kind: "SemPathWithoutModulePrefix",
    path: written,
    suggestion: `${prefix}::${written}`,
  });
}

/** Why a path that reaches no function, const or static is wrong as a module
 * path - `none()` for one that may name something else. */
export function modulePathFailure(
  ctx: AnalysisContext,
  segments: readonly string[],
): Option<DiagnosticKind> {
  if (segments.length === 2 && namesType(ctx, segments[0] ?? "")) return none();
  const prefix = readModulePrefix(ctx, segments);
  if (prefix.kind === "None") return unprefixedPathFailure(ctx, segments);
  if (prefix.kind === "AboveRoot") {
    return some({ kind: "SemPathAboveRoot", path: segments.join("::") });
  }
  const { base, rest } = prefix;
  if (rest.length === 0 || namesType(ctx, segments[0] ?? "")) return none();
  return some(unreachedKind(ctx, segments, base, rest));
}
