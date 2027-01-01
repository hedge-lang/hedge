/** The body under construction: its locals, blocks and finished result. */

import { intLiteralValue } from "../semantics/const-eval.js";
import type { SemanticFacts } from "../semantics/facts.js";
import type { NeedsDrop } from "../semantics/needs-drop.js";
import { assert, assertNever } from "../assert.js";
import { isSome, none, some, type Option } from "../option.js";
import { hasCapability } from "../semantics/type-capabilities.js";
import { isIntegerType } from "../semantics/type-equality.js";
import {
  type BasicBlock,
  type BlockId,
  blockId,
  type BinaryOperator,
  type Local,
  type LocalId,
  type Operand,
  type Operation,
  type PatternTest,
  type Place,
  type Rvalue,
  type Statement,
  type Terminator,
  isSameLocal,
  localId,
  type PendingOperands,
} from "./ast.js";
import type * as Semantics from "../semantics/ast.js";

/** A block to be named before it is started. */
export interface Label {
  readonly kind: "Label";
  readonly index: number;
}

/** How a finished block ends, naming its successors by label. */
type Exit =
  | {
      readonly kind: "Test";
      readonly tokenId: number;
      readonly place: Place;
      readonly test: PatternTest;
      readonly whenTrue: Label;
      readonly whenFalse: Label;
    }
  | {
      readonly kind: "MayThrow";
      readonly operation: Operation;
      readonly target: Label;
      /** What a throw has to drop and end, latest first. */
      readonly cleanup: readonly Outstanding[];
    }
  | {
      readonly kind: "Goto";
      readonly tokenId: number;
      readonly target: Label;
    }
  | {
      readonly kind: "Branch";
      readonly tokenId: number;
      readonly condition: Operand;
      readonly whenTrue: Label;
      readonly whenFalse: Label;
    };

/** A local still live where an operation can throw. */
interface Outstanding {
  readonly local: LocalId;
  readonly drops: boolean;
}

interface FinishedBlock {
  readonly statements: readonly Statement[];
  readonly exit: Exit;
}

/** The body under construction. Blocks are finished in the order they are
 * started, one at a time. */
export interface Builder {
  readonly facts: SemanticFacts;
  readonly needsDrop: NeedsDrop;
  /** Keyed by the struct type's scoped name. */
  readonly structs: ReadonlyMap<string, Semantics.StructDecl>;
  /** The prelude's `Ordering`, absent from a program analyzed without it. */
  readonly ordering: Option<Semantics.Type>;
  readonly locals: Local[];
  /** The positions of the locals of `mut` bindings. */
  readonly reassignable: Set<number>;
  readonly statementEnd: Set<number>;
  /** The reads of a place that a later operand assigns over. */
  readonly handedAtOnce: Set<number>;
  readonly extended: Set<number>;
  /** Whether what the current statement yields holds a reference, which may
   * reach into a new value and outlast the statement. */
  escaping: boolean;
  /** The new values made while `escaping`. */
  readonly borrowed: Set<number>;
  readonly reached: Set<number>;
  readonly pending: Map<number, PendingOperands>;
  /** Keyed by the `tokenId` of the identifier that declared the binding. */
  readonly localsByBinding: Map<number, LocalId>;
  /** Names a guard reads where they were matched, before they are bound. */
  readonly aliases: Map<number, Place>;
  /** The local noting which alternative of a nested `|` passed. */
  readonly choices: Map<string, LocalId>;
  readonly blocks: FinishedBlock[];
  /** Each label's position in `blocks`. */
  readonly labels: Map<number, BlockId>;
  labelCount: number;
  /** Statements of the block still open. */
  readonly statements: Statement[];
  /** Bindings of the open scopes, in declaration order. */
  readonly scope: LocalId[];
  /** Temporaries of the open statements. */
  readonly temporaries: LocalId[];
  /** Destinations being initialized that own what has been written. */
  readonly held: LocalId[];
  /** When each local takes its place in cleanup: a higher one goes first. */
  readonly ranks: Map<number, number>;
  ranked: number;
}

/** An expression whose operands are evaluated, ready to be stored. */
export type Evaluated =
  | {
      readonly kind: "Rvalue";
      readonly value: Rvalue;
      readonly mayThrow: boolean;
    }
  | {
      readonly kind: "Call";
      readonly callee: Operand;
      readonly arguments: readonly Operand[];
    };

export function localPlace(local: LocalId): Place {
  return { local, projections: [] };
}

export function addLocal(builder: Builder, local: Local): LocalId {
  return localId(builder.locals.push(local) - 1);
}

export function allocateBinding(
  builder: Builder,
  pattern: Semantics.Pattern,
): LocalId {
  assert(
    pattern.kind === "BindingPattern" && !isSome(pattern.subpattern),
    `Cannot lower a ${pattern.kind} yet`,
  );
  const name = some(pattern.name.text);
  const declaredAt = some(pattern.name.tokenId);
  return addLocal(builder, { name, type: pattern.type, declaredAt });
}

/** Makes an allocated binding visible to the uses that name it. */
export function bind(
  builder: Builder,
  pattern: Semantics.Pattern,
  local: LocalId,
): void {
  assert(pattern.kind === "BindingPattern", "Expected a binding pattern");
  builder.localsByBinding.set(pattern.name.tokenId, local);
  if (pattern.mutable) builder.reassignable.add(local.index);
  builder.scope.push(local);
  rank(builder, local);
}

export function rank(builder: Builder, local: LocalId): void {
  builder.ranks.set(local.index, builder.ranked++);
}

export function declareTemporary(
  builder: Builder,
  type: Semantics.Type,
): LocalId {
  const local = addLocal(builder, { name: none(), type, declaredAt: none() });
  builder.temporaries.push(local);
  rank(builder, local);
  return local;
}

/** The place a use of a local name reads, if it is one. */
export function boundPlace(
  builder: Builder,
  use: Semantics.Expression,
): Place | undefined {
  const binding = builder.facts.bindings.get(use.tokenId);
  if (binding === undefined) return undefined;
  const alias = builder.aliases.get(binding);
  if (alias !== undefined) return alias;
  const local = builder.localsByBinding.get(binding);
  if (local === undefined) return undefined;
  return localPlace(local);
}

/** A read of `place`, which moves the value out unless its type is `Copy`. */
export function read(
  place: Place,
  type: Semantics.Type,
  tokenId: number,
): Operand {
  if (hasCapability(type, "copy")) return { kind: "Copy", tokenId, place };
  return { kind: "Move", tokenId, place };
}

/** Whether reaching `place` needs a bounds check, which can throw. */
export function isChecked(place: Place): boolean {
  return place.projections.some((projection) => projection.kind === "Index");
}

/** The value of a literal, as a constant is written. */
export function literalText(
  literal:
    | Semantics.IntLiteral
    | Semantics.FloatLiteral
    | Semantics.CharLiteral
    | Semantics.StringLiteral
    | Semantics.BoolLiteral,
): string {
  switch (literal.kind) {
    case "IntLiteral":
      return intLiteralValue(literal).toString();
    case "FloatLiteral":
      return literal.value;
    case "CharLiteral":
      return `'${JSON.stringify(literal.value).slice(1, -1)}'`;
    case "StringLiteral":
      return JSON.stringify(literal.value);
    case "BoolLiteral":
      return String(literal.value);
    default:
      return assertNever(literal);
  }
}

/** A function, an associated constant, or a constant left unfolded by an
 * error in its declaration. */
function namesConstant(
  builder: Builder,
  expression: Semantics.PathExpression,
): boolean {
  if (boundPlace(builder, expression) !== undefined) return false;
  if (expression.type.kind === "FunctionType") return true;
  if (builder.facts.bindings.has(expression.tokenId)) return false;
  // A unit variant or a unit struct is constructed.
  return (
    expression.type.kind !== "EnumType" && expression.type.kind !== "StructType"
  );
}

/** `expression` as a constant operand, if its value is known from its text:
 * a literal, unit, or a function named outright. */
export function constant(
  builder: Builder,
  expression: Semantics.Expression,
): Operand | undefined {
  switch (expression.kind) {
    case "IntLiteral":
    case "FloatLiteral":
    case "CharLiteral":
    case "StringLiteral":
    case "BoolLiteral":
      return { kind: "Const", value: literalText(expression) };
    case "TupleExpression":
      if (expression.type.kind !== "UnitType") return undefined;
      return { kind: "Const", value: "()" };
    case "PathExpression":
      if (!namesConstant(builder, expression)) return undefined;
      return { kind: "Const", value: expression.path.segments.join("::") };
    default:
      return undefined;
  }
}

/** Integer division and remainder throw on a zero divisor. */
export function divides(
  operator: BinaryOperator,
  type: Semantics.Type,
): boolean {
  return (operator === "Div" || operator === "Rem") && isIntegerType(type);
}

export function newLabel(builder: Builder): Label {
  return { kind: "Label", index: builder.labelCount++ };
}

export function startBlock(builder: Builder, label: Label): void {
  builder.labels.set(label.index, blockId(builder.blocks.length));
}

export function endBlock(builder: Builder, exit: Exit): void {
  builder.blocks.push({ statements: builder.statements.splice(0), exit });
}

export function goto(builder: Builder, tokenId: number, target: Label): void {
  endBlock(builder, { kind: "Goto", tokenId, target });
}

function needsDropping(builder: Builder, local: LocalId): boolean {
  const declared = builder.locals[local.index];
  assert(declared !== undefined, "Expected a declared local");
  return builder.needsDrop(declared.type);
}

/** Has a throw drop `local` until it is released. */
export function hold(builder: Builder, local: LocalId): void {
  if (needsDropping(builder, local)) builder.held.push(local);
}

/** Every local a throw has to deal with. */
function liveLocals(builder: Builder): Map<number, LocalId> {
  return byIndex([...builder.scope, ...builder.temporaries, ...builder.held]);
}

function byIndex(locals: readonly LocalId[]): Map<number, LocalId> {
  return new Map(locals.map((local) => [local.index, local]));
}

function includesLocal(locals: readonly LocalId[], local: LocalId): boolean {
  return locals.some((each) => isSameLocal(each, local));
}

/** `locals` as cleanup meets them. The names of one pattern share a rank, and
 * go in reverse. */
function outstanding(
  builder: Builder,
  locals: Iterable<LocalId>,
): Outstanding[] {
  return [...locals]
    .sort((left, right) => {
      const ranked = (local: LocalId): number =>
        builder.ranks.get(local.index) ?? -1;
      return ranked(right) - ranked(left) || right.index - left.index;
    })
    .map((local) => ({ local, drops: needsDropping(builder, local) }));
}

/** The temporary or destination that `operation` would write, which holds
 * nothing new if it throws. */
function unwritten(
  builder: Builder,
  operation: Operation,
): LocalId | undefined {
  if (operation.kind !== "Assign" && operation.kind !== "Call") {
    return undefined;
  }
  let written: Place;
  if (operation.kind === "Call") written = operation.destination;
  else written = operation.place;
  if (written.projections.length > 0) return undefined;
  const { local } = written;
  if (
    !includesLocal(builder.temporaries, local) &&
    !includesLocal(builder.held, local)
  ) {
    return undefined;
  }
  return written.local;
}

export function throwingBlock(
  builder: Builder,
  operation: Operation,
  cleanup?: readonly Outstanding[],
): void {
  const target = newLabel(builder);
  let entries = cleanup;
  if (entries === undefined) {
    const live = liveLocals(builder);
    const pending = unwritten(builder, operation);
    if (pending !== undefined) live.delete(pending.index);
    entries = outstanding(builder, live.values());
  }
  endBlock(builder, {
    kind: "MayThrow",
    operation,
    target,
    cleanup: entries,
  });
  startBlock(builder, target);
}

export function use(operand: Operand, mayThrow: boolean): Evaluated {
  return { kind: "Rvalue", value: { kind: "Use", operand }, mayThrow };
}

export function store(
  builder: Builder,
  place: Place,
  tokenId: number,
  evaluated: Evaluated,
): void {
  if (evaluated.kind === "Call") {
    throwingBlock(builder, {
      kind: "Call",
      tokenId,
      destination: place,
      callee: evaluated.callee,
      arguments: evaluated.arguments,
    });
    return;
  }
  const assignment: Operation = {
    kind: "Assign",
    tokenId,
    place,
    value: evaluated.value,
  };
  if (evaluated.mayThrow) {
    throwingBlock(builder, assignment);
    return;
  }
  builder.statements.push(assignment);
}

/** Ends the temporaries made since there were `mark` of them. */
export function endTemporaries(
  builder: Builder,
  tokenId: number,
  mark: number,
): void {
  endLocals(builder, tokenId, builder.temporaries.splice(mark).reverse());
}

export function endLocals(
  builder: Builder,
  tokenId: number,
  locals: readonly LocalId[],
): void {
  const live = byIndex([...liveLocals(builder).values(), ...locals]);
  for (const local of locals) {
    live.delete(local.index);
    if (needsDropping(builder, local)) {
      const place = localPlace(local);
      // A drop that throws still ends its local.
      const cleanup = [
        { local, drops: false },
        ...outstanding(builder, live.values()),
      ];
      throwingBlock(builder, { kind: "Drop", tokenId, place }, cleanup);
    }
    builder.statements.push({ kind: "ScopeEnd", tokenId, local });
  }
}

/** The blocks that unwind, following the body's own. */
interface Unwinding {
  readonly resume: BlockId;
  readonly blocks: BasicBlock[];
  /** The first block of each chain already built. */
  readonly chains: Map<string, BlockId>;
}

/** The block a throw goes to with `entries` outstanding. Chains that end the
 * same way share their blocks. */
function unwindTo(
  unwinding: Unwinding,
  entries: readonly Outstanding[],
  tokenId: number,
): BlockId {
  const [head, ...rest] = entries;
  // Ending a local matters only to a drop that comes after it.
  if (head === undefined || !entries.some((entry) => entry.drops)) {
    return unwinding.resume;
  }
  const key = entries
    .map((entry) => `${entry.local.index}:${entry.drops}`)
    .join(",");
  const built = unwinding.chains.get(key);
  if (built !== undefined) return built;
  const next = unwindTo(unwinding, rest, tokenId);
  const first = unwinding.resume.index + 1 + unwinding.blocks.length;
  const { local } = head;
  if (head.drops) {
    const operation: Operation = {
      kind: "Drop",
      tokenId,
      place: localPlace(local),
    };
    const after = blockId(first + 1);
    unwinding.blocks.push({
      statements: [],
      terminator: {
        kind: "MayThrow",
        operation,
        target: after,
        unwind: after,
      },
    });
  }
  unwinding.blocks.push({
    statements: [{ kind: "ScopeEnd", tokenId, local }],
    terminator: { kind: "Goto", tokenId, target: next },
  });
  const chain = blockId(first);
  unwinding.chains.set(key, chain);
  return chain;
}

function blockAt(builder: Builder, label: Label): BlockId {
  const block = builder.labels.get(label.index);
  assert(block !== undefined, "Expected every label to start a block");
  return block;
}

function terminatorOf(
  builder: Builder,
  exit: Exit,
  unwinding: Unwinding,
): Terminator {
  switch (exit.kind) {
    case "Goto":
      return { ...exit, target: blockAt(builder, exit.target) };
    case "Test":
    case "Branch":
      return {
        ...exit,
        whenTrue: blockAt(builder, exit.whenTrue),
        whenFalse: blockAt(builder, exit.whenFalse),
      };
    case "MayThrow": {
      const { operation, cleanup } = exit;
      return {
        kind: "MayThrow",
        operation,
        target: blockAt(builder, exit.target),
        unwind: unwindTo(unwinding, cleanup, operation.tokenId),
      };
    }
    default:
      return assertNever(exit);
  }
}

/** The body's blocks in order, with the block that resumes a throw last. */
export function finishBlocks(builder: Builder, tokenId: number): BasicBlock[] {
  const unwinding: Unwinding = {
    resume: blockId(builder.blocks.length + 1),
    blocks: [],
    chains: new Map(),
  };
  const blocks: BasicBlock[] = builder.blocks.map((finished) => ({
    statements: finished.statements,
    terminator: terminatorOf(builder, finished.exit, unwinding),
  }));
  blocks.push({
    statements: builder.statements,
    terminator: { kind: "Return", tokenId },
  });
  if (builder.blocks.some((finished) => finished.exit.kind === "MayThrow")) {
    const resume: Terminator = { kind: "Resume", tokenId };
    blocks.push({ statements: [], terminator: resume }, ...unwinding.blocks);
  }
  return blocks;
}

/** Says where to find the unnamed local at `place`, which a pattern may
 * leave something in. */
export function declaredBy(
  builder: Builder,
  place: Place,
  tokenId: number,
): void {
  const { index } = place.local;
  const local = builder.locals[index];
  if (place.projections.length > 0 || local === undefined) return;
  if (isSome(local.name)) return;
  builder.locals[index] = { ...local, declaredAt: some(tokenId) };
}

/** A result nothing keeps lives in a temporary until its statement ends. */
export function unkept(
  builder: Builder,
  expression: Semantics.Expression,
): Place {
  const temporary = localPlace(declareTemporary(builder, expression.type));
  declaredBy(builder, temporary, expression.tokenId);
  builder.statementEnd.add(temporary.local.index);
  return temporary;
}

/** Whether a value of `type` can point at another. */
export function holdsReference(type: Semantics.Type): boolean {
  if (type.kind === "ReferenceType") return true;
  if (type.kind === "ArrayType") return holdsReference(type.elementType);
  if (type.kind !== "StructType" && type.kind !== "EnumType") return false;
  if (type.lifetimeArguments.length > 0) return true;
  return type.typeArguments.some(holdsReference);
}

export function isStaticRead(
  builder: Builder,
  expression: Semantics.Expression,
): expression is Semantics.CallExpression {
  return (
    expression.kind === "CallExpression" &&
    builder.facts.staticReads.has(expression.tokenId)
  );
}

/** Whether evaluating `expression` can change what an earlier operand read. */
export function runsCode(
  builder: Builder,
  expression: Semantics.Expression,
): boolean {
  if (constant(builder, expression) !== undefined) return false;
  if (expression.kind !== "PathExpression") return true;
  return boundPlace(builder, expression) === undefined;
}

export function isPlaceExpression(
  builder: Builder,
  expression: Semantics.Expression,
): boolean {
  if (isStaticRead(builder, expression)) return true;
  if (expression.kind === "PathExpression") {
    return boundPlace(builder, expression) !== undefined;
  }
  return (
    expression.kind === "FieldAccessExpression" ||
    expression.kind === "DereferenceExpression" ||
    expression.kind === "IndexExpression"
  );
}

/** Moves `operand` into a temporary of its own, so that it is read here. */
export function save(
  builder: Builder,
  operand: Operand,
  source: { readonly type: Semantics.Type; readonly tokenId: number },
): Operand {
  const saved = localPlace(declareTemporary(builder, source.type));
  store(builder, saved, source.tokenId, use(operand, false));
  return read(saved, source.type, source.tokenId);
}

/** Reads `operand` now if evaluating `later` could change it. */
export function readBefore(
  builder: Builder,
  operand: Operand,
  later: Semantics.Expression,
  source: { readonly type: Semantics.Type; readonly tokenId: number },
): Operand {
  if (operand.kind === "Const" || !runsCode(builder, later)) return operand;
  return save(builder, operand, source);
}
