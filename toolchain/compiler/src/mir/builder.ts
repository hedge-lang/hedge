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
} from "./ast.js";
import type * as Semantics from "../semantics/ast.js";

/** A block to be named before it is started. */
export type Label = number;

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
  /** The locals of `mut` bindings. */
  readonly reassignable: Set<LocalId>;
  /** Keyed by the `tokenId` of the identifier that declared the binding. */
  readonly localsByBinding: Map<number, LocalId>;
  /** Names a guard reads where they were matched, before they are bound. */
  readonly aliases: Map<number, Place>;
  readonly blocks: FinishedBlock[];
  /** Each label's position in `blocks`. */
  readonly labels: Map<Label, number>;
  labelCount: number;
  /** Statements of the block still open. */
  readonly statements: Statement[];
  /** Bindings of the open scopes, in declaration order. */
  readonly scope: LocalId[];
  /** Temporaries of the open statements. */
  readonly temporaries: LocalId[];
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

export function allocateBinding(
  builder: Builder,
  pattern: Semantics.Pattern,
): LocalId {
  assert(
    pattern.kind === "BindingPattern" && !isSome(pattern.subpattern),
    `Cannot lower a ${pattern.kind} yet`,
  );
  const local = builder.locals.length;
  builder.locals.push({ name: some(pattern.name.text), type: pattern.type });
  return local;
}

/** Makes an allocated binding visible to the uses that name it. */
export function bind(
  builder: Builder,
  pattern: Semantics.Pattern,
  local: LocalId,
): void {
  assert(pattern.kind === "BindingPattern", "Expected a binding pattern");
  builder.localsByBinding.set(pattern.name.tokenId, local);
  if (pattern.mutable) builder.reassignable.add(local);
  builder.scope.push(local);
}

export function declareTemporary(
  builder: Builder,
  type: Semantics.Type,
): LocalId {
  const local = builder.locals.length;
  builder.locals.push({ name: none(), type });
  builder.temporaries.push(local);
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
export function read(place: Place, type: Semantics.Type): Operand {
  if (hasCapability(type, "copy")) return { kind: "Copy", place };
  return { kind: "Move", place };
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
  return builder.labelCount++;
}

export function startBlock(builder: Builder, label: Label): void {
  builder.labels.set(label, builder.blocks.length);
}

export function endBlock(builder: Builder, exit: Exit): void {
  builder.blocks.push({ statements: builder.statements.splice(0), exit });
}

export function goto(builder: Builder, tokenId: number, target: Label): void {
  endBlock(builder, { kind: "Goto", tokenId, target });
}

export function throwingBlock(builder: Builder, operation: Operation): void {
  const target = newLabel(builder);
  endBlock(builder, { kind: "MayThrow", operation, target });
  startBlock(builder, target);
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
  for (const local of locals) {
    const declared = builder.locals[local];
    assert(declared !== undefined, "Expected a declared local");
    if (builder.needsDrop(declared.type)) {
      const place = localPlace(local);
      throwingBlock(builder, { kind: "Drop", tokenId, place });
    }
    builder.statements.push({ kind: "ScopeEnd", tokenId, local });
  }
}

function blockAt(builder: Builder, label: Label): number {
  const index = builder.labels.get(label);
  assert(index !== undefined, "Expected every label to start a block");
  return index;
}

function terminatorOf(
  builder: Builder,
  exit: Exit,
  resume: number,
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
    case "MayThrow":
      return {
        ...exit,
        target: blockAt(builder, exit.target),
        unwind: resume,
      };
    default:
      return assertNever(exit);
  }
}

/** The body's blocks in order, with the block that resumes a throw last. */
export function finishBlocks(builder: Builder, tokenId: number): BasicBlock[] {
  const resume = builder.blocks.length + 1;
  const blocks: BasicBlock[] = builder.blocks.map((finished) => ({
    statements: finished.statements,
    terminator: terminatorOf(builder, finished.exit, resume),
  }));
  blocks.push({
    statements: builder.statements,
    terminator: { kind: "Return", tokenId },
  });
  if (builder.blocks.some((finished) => finished.exit.kind === "MayThrow")) {
    blocks.push({ statements: [], terminator: { kind: "Resume", tokenId } });
  }
  return blocks;
}
