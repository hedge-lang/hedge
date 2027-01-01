import {
  bindLocalName,
  redirectUses,
  emittedNameForBinding,
  reserveLocalName,
} from "./rename.js";
import { isSimpleBindingPattern, simpleBindingIdentity } from "./patterns.js";
import { resolveSpan } from "./parts/span.js";
import { jsimFieldAccess, makeSpread } from "./nodes.js";
import {
  fieldOf,
  partKey,
  type JsimContext,
  type TemporaryHolder,
} from "./context.js";
import type { DowncastForm } from "../semantics/facts.js";
import type { PlannedLocal, PlannedPart } from "../ownership/drop-plan.js";
import { declarationsOf } from "../ownership/control-flow-graph.js";
import { isSome, mapSome, none, some, type Option } from "../option.js";
import { assert, assertNever } from "../assert.js";
import type * as JSIM from "./ast.js";
import type * as Semantics from "../semantics/ast.js";

/** Tuple-struct elements are named by position and lowered as index access. */
function partFieldAccess(
  object: JSIM.Expression,
  field: string,
): JSIM.Expression {
  if (!/^\d+$/.test(field)) return jsimFieldAccess(object, field);
  return {
    kind: "IndexExpression",
    object,
    index: { kind: "NumberLiteral", value: field },
    isArrayIndex: false,
  };
}

/** What a release is emitted for: the name the source gives it, the name it
 * has in the output, and the token that declares it. */
interface Binding {
  readonly source: string;
  readonly emitted: string;
  readonly tokenId: number;
  /** Declared without a value, so it may hold nothing when released. */
  readonly late?: boolean;
}

interface Released {
  readonly value: JSIM.Expression;
  readonly abstract: boolean;
  /** Names the flag and guard, after `dropFlag` or `dropGuard`. */
  readonly label: string;
}

function declareRelease(
  ctx: JsimContext,
  tokenId: number,
  name: string,
  value: { readonly value: JSIM.Expression; readonly dispose: boolean },
): JSIM.LetStatement {
  return {
    kind: "LetStatement",
    name,
    mutable: !value.dispose,
    value: some(value.value),
    docComment: none(),
    span: resolveSpan(ctx.tokens, tokenId, tokenId),
    dispose: value.dispose,
  };
}

/** `using <prefix>_<label> = <value>;`, for a value nothing moves. */
function shadow(
  ctx: JsimContext,
  tokenId: number,
  name: string,
  { value, abstract }: Released,
): JSIM.LetStatement {
  const held: JSIM.Expression = abstract
    ? { kind: "DisposableOrNullExpression", value }
    : value;
  return declareRelease(ctx, tokenId, name, { value: held, dispose: true });
}

const HELD_PARAMETER = "value";

/** What of a new value is released, as places reached from it. */
function heldPlaces(
  planned: PlannedLocal,
): { readonly target: JSIM.Expression; readonly abstract: boolean }[] {
  const whole: JSIM.Expression = {
    kind: "Identifier",
    value: HELD_PARAMETER,
    type: none(),
  };
  const { release, abstract } = planned;
  if (release.kind !== "Parts") return [{ target: whole, abstract }];
  // A part with a flag is taken from the value.
  const left = release.parts.filter((part) => !isSome(part.flag));
  left.sort(declarationOrder);
  return left.map((part) => ({
    target: part.path
      .map(fieldOf)
      .reduce<JSIM.Expression>(
        (object, field) => partFieldAccess(object, field),
        whole,
      ),
    abstract: part.abstract,
  }));
}

/** Hands a new value to what releases it, where the plan does. `key` is what
 * reaches into it. */
export function held(
  ctx: JsimContext,
  key: number,
  value: JSIM.Expression,
): JSIM.Expression {
  const planned = ctx.drops.locals.get(key);
  if (planned === undefined) return value;
  const releases = heldPlaces(planned);
  if (releases.length === 0) return value;
  const holder = holderFor(ctx, planned);
  assert(holder !== undefined, "Expected somewhere to hold a new value");
  return use(holderName(ctx, holder), value, releases);
}

function holderFor(
  ctx: JsimContext,
  { endsWithStatement }: PlannedLocal,
): TemporaryHolder | undefined {
  if (endsWithStatement) return ctx.temporaries.at(-1);
  return [...ctx.temporaries].reverse().find((each) => each.lasting);
}

function holderName(ctx: JsimContext, holder: TemporaryHolder): string {
  if (isSome(holder.name)) return holder.name.value;
  const name = reserveLocalName(ctx, "temporaries");
  holder.name = some(name);
  return name;
}

function use(
  holder: string,
  value: JSIM.Expression,
  releases: JSIM.HeldTemporaryExpression["releases"],
): JSIM.Expression {
  const parameter = HELD_PARAMETER;
  return {
    kind: "HeldTemporaryExpression",
    holder,
    value,
    parameter,
    releases,
  };
}

/** Lowers an expression that releases what it holds once it has its value. */
export function holding(
  ctx: JsimContext,
  lower: () => JSIM.Expression,
): JSIM.Expression {
  const holder: TemporaryHolder = { name: none(), lasting: false };
  ctx.temporaries.push(holder);
  try {
    const value = lower();
    if (!isSome(holder.name)) return value;
    const { value: name } = holder.name;
    return { kind: "TemporaryScopeExpression", holder: name, value };
  } finally {
    ctx.temporaries.pop();
  }
}

/** Lowers a statement that holds new values: until all of it has run, or with
 * `lasting`, for the rest of the scope. */
export function holdingStatements(
  ctx: JsimContext,
  { tokenId, lasting }: { tokenId: number; lasting: boolean },
  lower: () => JSIM.Statement[],
): JSIM.Statement[] {
  const holder: TemporaryHolder = { name: none(), lasting };
  ctx.temporaries.push(holder);
  try {
    const statements = lower();
    if (!isSome(holder.name)) return statements;
    const stack: JSIM.Expression = { kind: "TemporaryStackExpression" };
    const declaration = declareRelease(ctx, tokenId, holder.name.value, {
      value: stack,
      dispose: true,
    });
    const body = [declaration, ...statements];
    if (lasting) return body;
    return [{ kind: "BlockStatement", body }];
  } finally {
    ctx.temporaries.pop();
  }
}

/** A result nothing keeps, in a block of its own so that it is released where
 * its statement ends. */
export function discardRelease(
  ctx: JsimContext,
  tokenId: number,
  value: JSIM.Expression,
): JSIM.Statement {
  const planned = ctx.drops.locals.get(tokenId);
  if (planned === undefined) return value;
  const { abstract } = planned;
  const name = reserveLocalName(ctx, "discarded");
  const released = { value, abstract, label: name };
  const declaration = shadow(ctx, tokenId, name, released);
  return { kind: "BlockStatement", body: [declaration] };
}

/** The name of a flag already declared, which its clears all follow. */
function knownFlagName(ctx: JsimContext, key: string): string {
  const name = ctx.flagNames.at(-1)?.get(key);
  assert(name !== undefined, "Expected a flag to be declared before cleared");
  return name;
}

function reserveFlagName(ctx: JsimContext, key: string, label: string): string {
  const names = ctx.flagNames.at(-1);
  assert(names !== undefined, "Expected to be inside a function");
  const name = reserveLocalName(ctx, `dropFlag_${label}`);
  names.set(key, name);
  return name;
}

/** A guard beside the value, with a flag where only some exits hold it. */
function guard(
  ctx: JsimContext,
  tokenId: number,
  released: Released,
  flagKey: string | undefined,
): JSIM.LetStatement[] {
  const { value: target, abstract, label } = released;
  const statements: JSIM.LetStatement[] = [];
  let flag: string | undefined;
  if (flagKey !== undefined) {
    flag = reserveFlagName(ctx, flagKey, label);
    const held: JSIM.Expression = { kind: "BooleanLiteral", value: true };
    const owned = { value: held, dispose: false };
    statements.push(declareRelease(ctx, tokenId, flag, owned));
  }
  const value: JSIM.Expression = {
    kind: "DropGuardExpression",
    target,
    flag: flag === undefined ? none() : some(flag),
    abstract,
  };
  const name = reserveLocalName(ctx, `dropGuard_${label}`);
  statements.push(declareRelease(ctx, tokenId, name, { value, dispose: true }));
  return statements;
}

/**
 * The order to declare the releases of `parts` in, so that they run as those
 * of a whole value would. `using` runs them last first, which is a struct's own
 * order; an array releases its elements first to last.
 */
function declarationOrder(left: PlannedPart, right: PlannedPart): number {
  for (const [at, projection] of left.path.entries()) {
    const other = right.path[at];
    if (projection.kind !== "Element" || other?.kind !== "Element") {
      if (fieldOf(projection) !== (other && fieldOf(other))) return 0;
      continue;
    }
    if (projection.position !== other.position) {
      return other.position - projection.position;
    }
  }
  return 0;
}

/** One release for each place a partly moved value still holds. */
function releaseParts(
  ctx: JsimContext,
  binding: Binding,
  parts: readonly PlannedPart[],
): JSIM.LetStatement[] {
  const ordered = [...parts].sort(declarationOrder);
  return ordered.flatMap((part): JSIM.LetStatement[] => {
    const fields = part.path.map(fieldOf);
    const value = fields.reduce<JSIM.Expression>(
      (object, field) => partFieldAccess(object, field),
      { kind: "Identifier", value: binding.emitted, type: none() },
    );
    const label = [binding.source, ...fields].join("_");
    const released = { value, abstract: part.abstract, label };
    if (isSome(part.flag)) {
      const key = partKey(binding.tokenId, part.path);
      return guard(ctx, binding.tokenId, released, key);
    }
    const name = reserveLocalName(ctx, `dropShadow_${label}`);
    return [shadow(ctx, binding.tokenId, name, released)];
  });
}

/** Whether `using` on the declaration itself releases it. */
export function releasedByDeclaration(
  planned: PlannedLocal | undefined,
): boolean {
  return planned?.release.kind === "Direct" && !planned.abstract;
}

/** What follows the declaration of `binding` to release it, where the
 * declaration does not do that itself. */
export function releaseStatements(
  ctx: JsimContext,
  binding: Binding,
): JSIM.LetStatement[] {
  const planned = ctx.drops.locals.get(binding.tokenId);
  if (planned === undefined) return [];
  const { release, abstract } = planned;
  const value: JSIM.Expression = {
    kind: "Identifier",
    value: binding.emitted,
    type: none(),
  };
  const released = {
    value,
    abstract: abstract || binding.late === true,
    label: binding.source,
  };
  switch (release.kind) {
    case "Direct": {
      const name = reserveLocalName(ctx, `dropShadow_${binding.source}`);
      return [shadow(ctx, binding.tokenId, name, released)];
    }
    case "Guard":
      return guard(ctx, binding.tokenId, released, undefined);
    case "FlaggedGuard":
      return guard(
        ctx,
        binding.tokenId,
        released,
        partKey(binding.tokenId, []),
      );
    case "Parts":
      return releaseParts(ctx, binding, release.parts);
    default:
      return assertNever(release);
  }
}

/**
 * What follows the bindings of a pattern, once it has matched: the flags of the
 * places they take are cleared, and each name is released.
 */
export function patternTakes(
  ctx: JsimContext,
  pattern: Semantics.Pattern,
  whole: Semantics.Pattern = pattern,
): JSIM.Statement[] {
  return [
    ...patternClears(ctx, pattern),
    ...patternReleases(ctx, pattern, whole),
  ];
}

/** What `pattern` taking its values changes: the flags of what is released
 * through one, and the enum slots left empty. */
export function patternClears(
  ctx: JsimContext,
  pattern: Semantics.Pattern,
): JSIM.Statement[] {
  const declarations = declarationsOf(pattern);
  const flags = declarations.flatMap((declaration) => {
    const cleared = ctx.clears.get(declaration.tokenId) ?? [];
    return cleared.map(({ key }) => clearFlag(ctx, key));
  });
  return [...flags, ...emptyings(ctx, declarations)];
}

/** Empties the slots that bindings took values from, where those are in an
 * enum. A rest binding takes part of an array, so its slot keeps the rest of
 * the elements. */
function emptyings(
  ctx: JsimContext,
  declarations: readonly { readonly tokenId: number }[],
): JSIM.Statement[] {
  return declarations.flatMap(({ tokenId }): JSIM.Statement[] => {
    if (!ctx.drops.emptied.has(tokenId)) return [];
    const slot = ctx.boundFrom.get(tokenId);
    assert(slot !== undefined, "Expected to know what a binding was read from");
    if (slot.kind === "ArraySliceViewExpression") return [emptyElements(slot)];
    return [assignment(slot, { kind: "TupleExpression", elements: [] })];
  });
}

/** Empties the elements a rest binding has taken its copy of. */
function emptyElements(view: JSIM.ArraySliceViewExpression): JSIM.Expression {
  const { source, start, length } = view;
  const position = (at: number): JSIM.Expression => ({
    kind: "NumberLiteral",
    value: String(at),
  });
  return {
    kind: "MethodCallExpression",
    receiver: source,
    method: "fill",
    arguments: [
      { kind: "TupleExpression", elements: [] },
      position(start),
      position(start + length),
    ],
  };
}

function assignment(
  lhs: JSIM.Expression,
  rhs: JSIM.Expression,
): JSIM.AssignExpression {
  return {
    kind: "AssignExpression",
    operator: "Assign",
    lhs,
    rhs,
    numericKind: none(),
    span: none(),
  };
}

/** `whole` is the pattern `pattern` is an alternative of. A name bound by
 * several alternatives is planned once, under only one of its declarations. */
export function patternReleases(
  ctx: JsimContext,
  pattern: Semantics.Pattern,
  whole: Semantics.Pattern = pattern,
): JSIM.Statement[] {
  const planned = declarationsOf(whole).filter(({ tokenId }) =>
    ctx.drops.locals.has(tokenId),
  );
  return declarationsOf(pattern).flatMap((declaration) => {
    const release = planned.find(({ name }) => name === declaration.name);
    if (release === undefined) return [];
    return releaseStatements(ctx, {
      source: declaration.name,
      emitted: emittedNameForBinding(ctx, declaration),
      tokenId: release.tokenId,
    });
  });
}

/** An update takes the carried fields from its base only once the result is
 * built, so the base stops releasing them after that. */
export function givingUp(
  ctx: JsimContext,
  tokenId: number,
  value: JSIM.Expression,
  { from, carried }: { from: JSIM.Expression; carried: readonly string[] },
): JSIM.Expression {
  const cleared = ctx.clears.get(tokenId) ?? [];
  const flags = cleared.map(({ key }) => knownFlagName(ctx, key));
  let slots: readonly JSIM.Expression[] = [];
  if (ctx.drops.emptied.has(tokenId)) {
    slots = carried.map((name) => partFieldAccess(from, name));
  }
  if (flags.length === 0 && slots.length === 0) return value;
  const kind = "ClearFlagsExpression";
  return { kind, flags, slots, fixed: false, value, after: true };
}

/** An update's fields in the order they are evaluated: the base comes last, so
 * that what a written field stores in it is what the result carries. */
export function withBase(
  ctx: JsimContext,
  written: readonly JSIM.StructField[],
  { base, value }: { base: Semantics.Expression; value: JSIM.Expression },
  at: { key: number; index: number },
): (JSIM.StructField | JSIM.SpreadExpression)[] {
  const spread = makeSpread(operand(ctx, at, held(ctx, base.tokenId, value)));
  return [...written, spread];
}

/** A place that a field is read from is not the one moved out of, though the
 * two share the token the plan knows the move by. */
export function reachedInto(lowered: JSIM.Expression): JSIM.Expression {
  if (lowered.kind !== "ClearFlagsExpression") return lowered;
  if (lowered.flags.length === 0) return lowered.value;
  return { ...lowered, slots: [], after: false };
}

/** What moving out of the place `value` reads marks, and empties. */
export function takenHere(
  ctx: JsimContext,
  tokenId: number,
  value: JSIM.Expression,
  slot: () => JSIM.Expression,
): JSIM.Expression {
  const cleared = ctx.clears.get(tokenId) ?? [];
  const flags = cleared.map(({ key }) => knownFlagName(ctx, key));
  const slots: JSIM.Expression[] = [];
  if (ctx.drops.emptied.has(tokenId)) slots.push(slot());
  if (flags.length === 0 && slots.length === 0) return value;
  // A slot can only be emptied once it has been read.
  const after = slots.length > 0;
  const fixed = ctx.drops.handedAtOnce.has(tokenId);
  return { kind: "ClearFlagsExpression", flags, slots, fixed, value, after };
}

function clearFlag(ctx: JsimContext, key: string): JSIM.AssignExpression {
  return {
    kind: "AssignExpression",
    operator: "Assign",
    lhs: { kind: "Identifier", value: knownFlagName(ctx, key), type: none() },
    rhs: { kind: "BooleanLiteral", value: false },
    numericKind: none(),
    span: none(),
  };
}

/** A JS `using` cannot reuse its parameter's own name (`using p = p;` is a
 * `SyntaxError`), so a parameter released directly is rebound to a shadow that
 * its uses read. */
function releaseSimpleParam(
  ctx: JsimContext,
  identity: { readonly text: string; readonly tokenId: number },
  emitted: string,
): JSIM.LetStatement[] {
  const planned = ctx.drops.locals.get(identity.tokenId);
  if (planned?.release.kind !== "Direct" || planned.abstract) {
    const { text: source, tokenId } = identity;
    return releaseStatements(ctx, { source, emitted, tokenId });
  }
  const name = bindLocalName(ctx, identity.text);
  redirectUses(ctx, identity.tokenId, name);
  const value: JSIM.Expression = {
    kind: "Identifier",
    value: emitted,
    type: none(),
  };
  return [
    declareRelease(ctx, identity.tokenId, name, { value, dispose: true }),
  ];
}

export function paramReleases(
  ctx: JsimContext,
  emittedParams: ReadonlyArray<{
    param: Semantics.Param;
    emittedName: string;
  }>,
): JSIM.Statement[] {
  return emittedParams.flatMap(({ param, emittedName }) => {
    const { pattern } = param;
    if (isSimpleBindingPattern(pattern)) {
      const identity = simpleBindingIdentity(pattern);
      return releaseSimpleParam(ctx, identity, emittedName);
    }
    const left = releaseStatements(ctx, {
      source: emittedName,
      emitted: emittedName,
      tokenId: pattern.tokenId,
    });
    return [...left, ...patternTakes(ctx, pattern)];
  });
}

/** A consuming downcast that does not match hands its receiver to nobody, so
 * the receiver is released here; a borrowing one leaves it with its owner. */
export function mismatchedReceiverCleanup(
  receiver: string,
  form: DowncastForm,
): readonly JSIM.Statement[] {
  return form === "owned"
    ? [{ kind: "DisposeCallStatement", target: receiver }]
    : [];
}

/**
 * `lhs = rhs` over an owned value: the new one is evaluated and stored, and the
 * old one released, as the plan says.
 */
export function replacement(
  ctx: JsimContext,
  assignment: Semantics.AssignExpression,
  target: JSIM.Expression,
  value: JSIM.Expression,
): Option<JSIM.ReplaceExpression> {
  const planned = ctx.drops.assignments.get(assignment.tokenId);
  if (planned === undefined) return none();
  const { old, flagged } = planned;
  const flag = mapSome(flagged, (declaredAt) =>
    knownFlagName(ctx, partKey(declaredAt, [])),
  );
  if (old === "Keep" && !isSome(flag)) return none();
  const { kind } = assignment.lhs.type;
  const abstract = kind === "NamedType" || kind === "Projection";
  const through = assignment.lhs.kind === "DereferenceExpression";
  return some({
    kind: "ReplaceExpression",
    target,
    value,
    flag,
    old,
    abstract: abstract || old === "ReleaseIfHeld",
    inPlace: through && (abstract || kind === "ArrayType"),
    span: none(),
  });
}

/** What identifies `expression` to the plan, if it has operands. */
function operandsKey(expression: Semantics.Expression): number | undefined {
  if (expression.kind === "MethodCallExpression") {
    return expression.method.tokenId;
  }
  if (
    expression.kind === "CallExpression" ||
    expression.kind === "BinaryExpression" ||
    expression.kind === "StructExpression" ||
    expression.kind === "ArrayExpression"
  ) {
    return expression.tokenId;
  }
  return undefined;
}

/** Lowers `expression`, with somewhere to keep its operands where the plan
 * holds any. */
export function holdingOperands(
  ctx: JsimContext,
  expression: Semantics.Expression,
  lower: () => JSIM.Expression,
): JSIM.Expression {
  const key = operandsKey(expression);
  if (key === undefined || !ctx.drops.pending.has(key)) return lower();
  const holder = reserveLocalName(ctx, "pending");
  ctx.pendingNames.set(key, holder);
  const value = lower();
  return { kind: "TemporaryScopeExpression", holder, value };
}

/** An operand as its call or literal takes it: held until the rest are there,
 * or the one that hands them all over. */
export function operand(
  ctx: JsimContext,
  { key, index }: { key: number; index: number },
  value: JSIM.Expression,
): JSIM.Expression {
  const planned = ctx.drops.pending.get(key);
  if (planned === undefined) return value;
  const abstract = planned.held.get(index);
  if (abstract === undefined && index !== planned.passAt) return value;
  const holder = ctx.pendingNames.get(key);
  assert(holder !== undefined, "Expected somewhere to hold an operand");
  const parameter = HELD_PARAMETER;
  const target: JSIM.Expression = {
    kind: "Identifier",
    value: parameter,
    type: none(),
  };
  // With nothing to release, this hands over what is held.
  let releases: { target: JSIM.Expression; abstract: boolean }[] = [];
  if (abstract !== undefined) releases = [{ target, abstract }];
  return {
    kind: "HeldTemporaryExpression",
    holder,
    value,
    parameter,
    releases,
  };
}

/** Releases what is planned for a new value held in the temporary `name`.
 * They declare the flags that the pattern's bindings clear, so lower them
 * before the pattern. `tokenId` is the one the plan records the value by. */
export function unnamedReleases(
  ctx: JsimContext,
  name: string,
  tokenId: number,
): JSIM.LetStatement[] {
  return releaseStatements(ctx, { source: name, emitted: name, tokenId });
}

/** What releases a matched value, which `key` identifies. A new one is released
 * as the statement ends, so the statement's holder takes what would otherwise
 * be released where the match is. */
export function scrutineeReleases(
  ctx: JsimContext,
  name: string,
  key: number,
): JSIM.Statement[] {
  const releases = unnamedReleases(ctx, name, key);
  const holder = ctx.temporaries.at(-1);
  const planned = ctx.drops.locals.get(key);
  if (holder === undefined || planned?.endsWithStatement !== true) {
    return releases;
  }
  const whole: JSIM.Expression = {
    kind: "Identifier",
    value: HELD_PARAMETER,
    type: none(),
  };
  return releases.map((statement) => {
    if (!statement.dispose || !isSome(statement.value)) return statement;
    const release = [{ target: whole, abstract: false }];
    return use(holderName(ctx, holder), statement.value.value, release);
  });
}
