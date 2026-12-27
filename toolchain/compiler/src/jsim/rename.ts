import type { JsimContext, RenameCtx } from "./context.js";
import type {
  BindingId,
  Declaration,
} from "../ownership/control-flow-graph.js";
import { type Option, isSome, none, some } from "../option.js";
import { assert } from "../assert.js";

/**
 * Collision-safe name derived from `base` - `base` itself, or that with a
 * numeric suffix if already claimed (by a user identifier, another
 * static's backing/init-flag name, or a function). Reserves the chosen
 * name in `ctx.topLevelNames` so nothing lowered afterward can reuse it.
 */
export function reserveTopLevelName(ctx: JsimContext, base: string): string {
  let candidate = base;
  let suffix = 2;
  while (ctx.topLevelNames.has(candidate)) {
    candidate = `${base}_${suffix}`;
    suffix += 1;
  }
  ctx.topLevelNames.add(candidate);
  return candidate;
}

/**
 * Collision-safe backing-variable name for a static's hidden storage -
 * `__hedgeStatic_NAME`, or a numeric-suffixed variant.
 */
export function staticBackingName(ctx: JsimContext, name: string): string {
  return reserveTopLevelName(ctx, `__hedgeStatic_${name}`);
}

/**
 * Collision-safe name for a static's hidden boolean "has this run yet"
 * flag - `__hedgeStaticInit_NAME`, or a numeric-suffixed variant. A
 * separate flag (rather than checking whether the backing variable is
 * still nullish via `??=`) is required because a unit-returning
 * initializer's JS value is `undefined` - see `jsim/ast.ts`'s `StaticDecl`
 * doc comment.
 */
export function staticInitFlagName(ctx: JsimContext, name: string): string {
  return reserveTopLevelName(ctx, `__hedgeStaticInit_${name}`);
}

export function withFunctionCtx<T>(
  ctx: JsimContext,
  functionName: string,
  fn: () => T,
): T {
  ctx.rename.push({
    frames: [new Map<string, string>()],
    counters: new Map<string, number>(),
    emittedNames: new Set<string>(),
  });
  ctx.drops.push(ctx.ownership.get(functionName)?.drops ?? new Map());
  const conditionalDrops =
    ctx.ownership.get(functionName)?.conditionalDrops ?? new Map();
  ctx.conditionalDrops.push(conditionalDrops);
  ctx.allConditionalDrops.push([...conditionalDrops.values()].flat());
  ctx.dropFlagNames.push(new Map());
  ctx.partialDrops.push(
    new Map(
      [...(ctx.ownership.get(functionName)?.partialDrops.values() ?? [])]
        .flat()
        .map((drop) => [drop.declaration.id, drop]),
    ),
  );
  ctx.branchDrops.push(ctx.ownership.get(functionName)?.branchDrops ?? []);
  ctx.emittedNameByBindingId.push(new Map());
  ctx.witnessParamNames.push(new Map());
  try {
    return fn();
  } finally {
    ctx.rename.pop();
    ctx.drops.pop();
    ctx.conditionalDrops.pop();
    ctx.allConditionalDrops.pop();
    ctx.dropFlagNames.pop();
    ctx.partialDrops.pop();
    ctx.branchDrops.pop();
    ctx.emittedNameByBindingId.pop();
    ctx.witnessParamNames.pop();
  }
}

export function pushRenameFrame(ctx: JsimContext): void {
  ctx.rename.at(-1)?.frames.push(new Map<string, string>());
}

export function popRenameFrame(ctx: JsimContext): void {
  ctx.rename.at(-1)?.frames.pop();
}

function getCurrentRenameContext(ctx: JsimContext): Option<RenameCtx> {
  const renameCtx = ctx.rename.at(-1);
  return renameCtx ? some(renameCtx) : none();
}

/**
 * Collision-free JS name for `base`, probed against every visible frame
 * plus `emittedNames` (incremental, to catch a collision a frame lookup
 * alone would miss). Only computes the name - `bindLocalName` and
 * `reserveLocalName` decide how to register it.
 */
/**
 * Names a Hedge binding may not keep in the emitted JS. Two kinds, both of
 * which the `$k` suffix already resolves:
 *
 * - JS reserved words, which are a syntax error as a binding and so produce
 *   output that will not parse (`fn f(default: i32)`).
 * - Globals the emitted code itself calls. Shadowing one fails silently
 *   rather than loudly: a local named `Symbol` makes a struct's disposer
 *   attach under the key `undefined`, so the value is simply never disposed.
 *
 * Hedge's own grammar permits all of these, so they are renamed rather than
 * rejected - hiding backend naming rules is what this pass is for.
 */
const JS_UNUSABLE_NAMES: ReadonlySet<string> = new Set([
  // Reserved words.
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  // Reserved in strict mode, which module output always is.
  "implements",
  "interface",
  "let",
  "package",
  "private",
  "protected",
  "public",
  "static",
  "yield",
  "await",
  "eval",
  "arguments",
  // Globals the emitted code depends on.
  "Array",
  "BigInt",
  "BigInt64Array",
  "BigUint64Array",
  "Error",
  "Float32Array",
  "Float64Array",
  "Int8Array",
  "Int16Array",
  "Int32Array",
  "JSON",
  "Math",
  "Number",
  "Proxy",
  "RangeError",
  "String",
  "Symbol",
  "Uint8Array",
  "Uint16Array",
  "Uint32Array",
]);

/**
 * `topLevelNames` is in the collision probe (not just `renameCtx`'s own
 * frames/`emittedNames`) so a local can't silently shadow a generated
 * top-level reference - a method's free-function name (`Point$get`), a
 * hoisted witness const, a static's backing variable. Those are looked up
 * by their exact spelling at the call site with no rename indirection of
 * their own, unlike a real Hedge-level name, which always goes through
 * `lookupLocalName`/`reserveWitnessParamName`'s own resolution.
 */
function probeFreeName(
  renameCtx: RenameCtx,
  topLevelNames: ReadonlySet<string>,
  base: string,
): string {
  const visible = renameCtx.frames.some((f) => f.has(base));
  if (
    !visible &&
    !renameCtx.emittedNames.has(base) &&
    !topLevelNames.has(base) &&
    !JS_UNUSABLE_NAMES.has(base)
  ) {
    return base;
  }
  let k = (renameCtx.counters.get(base) ?? 0) + 1;
  let candidate = `${base}$${k}`;
  while (
    renameCtx.frames.some((f) => f.has(candidate)) ||
    renameCtx.emittedNames.has(candidate) ||
    topLevelNames.has(candidate)
  ) {
    k += 1;
    candidate = `${base}$${k}`;
  }
  renameCtx.counters.set(base, k);
  return candidate;
}

export function bindLocalName(ctx: JsimContext, sourceName: string): string {
  const renameCtx = getCurrentRenameContext(ctx);
  if (!isSome(renameCtx)) {
    return sourceName;
  }
  const frame = renameCtx.value.frames.at(-1);
  assert(frame !== undefined, "Expected a rename frame to be present");
  const emitted = probeFreeName(renameCtx.value, ctx.topLevelNames, sourceName);
  frame.set(sourceName, emitted);
  renameCtx.value.emittedNames.add(emitted);
  return emitted;
}

/**
 * Collision-safe name for a synthesized temp with no Hedge-level identity
 * (`"letDestructure"`, `dropFlag_${name}`, ...). Unlike `bindLocalName`,
 * never registers `base` under `frame` - that would let a real user
 * binding of the same spelling get silently shadowed by this temp.
 */
export function reserveLocalName(ctx: JsimContext, base: string): string {
  const renameCtx = getCurrentRenameContext(ctx);
  if (!isSome(renameCtx)) {
    return base;
  }
  const emitted = probeFreeName(renameCtx.value, ctx.topLevelNames, base);
  renameCtx.value.emittedNames.add(emitted);
  return emitted;
}

export function lookupLocalName(ctx: JsimContext, sourceName: string): string {
  const renameCtx = getCurrentRenameContext(ctx);
  if (!isSome(renameCtx)) {
    return sourceName;
  }
  for (let i = renameCtx.value.frames.length - 1; i >= 0; i--) {
    const frame = renameCtx.value.frames[i];
    if (frame !== undefined) {
      const hit = frame.get(sourceName);
      if (hit !== undefined) {
        return hit;
      }
    }
  }
  return sourceName;
}

/**
 * Records that `declaration`'s own `BindingId` was emitted as `emittedName`
 * -- called once, at the binding's own bind site. See
 * `emittedNameForBinding` for why a drop site needs this instead of
 * `lookupLocalName`.
 */
export function recordEmittedName(
  ctx: JsimContext,
  bindingId: BindingId,
  emittedName: string,
): void {
  ctx.emittedNameByBindingId.at(-1)?.set(bindingId, emittedName);
}

/**
 * The emitted (alpha-renamed) name `declaration` was originally bound to,
 * resolved by its own `BindingId` rather than by re-resolving its source
 * name through the current frame stack. `lookupLocalName` is name-based:
 * if a shadow binding with the same source name is currently in scope (or,
 * for a use after the shadow's own frame has closed, was ever in scope),
 * it can silently return the wrong emitted name. A drop site needs the
 * exact binding instance a `Declaration`/`BindingId` names, never
 * "whatever this source name currently resolves to".
 */
export function emittedNameForBinding(
  ctx: JsimContext,
  declaration: Declaration,
): string {
  const name = ctx.emittedNameByBindingId.at(-1)?.get(declaration.id);
  assert(
    name !== undefined,
    `ICE: no emitted name recorded for binding \`${declaration.name}\``,
  );
  return name;
}
