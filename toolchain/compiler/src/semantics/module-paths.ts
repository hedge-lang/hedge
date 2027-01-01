import { isVisible, lookupEnum, lookupStruct, lookupTrait } from "./context.js";
import { type Option, none, some } from "../option.js";
import type { AnalysisContext, ModuleExports, ModuleItem } from "./model.js";

/** What a path's leading segments say about where it starts. */
export type ModulePrefix =
  | { readonly kind: "None" }
  | { readonly kind: "AboveRoot" }
  | {
      readonly kind: "Module";
      readonly base: readonly string[];
      readonly rest: readonly string[];
    };

export function readModulePrefix(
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
