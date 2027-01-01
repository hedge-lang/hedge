import { assertNever } from "../assert.js";
import type { Option } from "../option.js";
import type * as Semantics from "../semantics/ast.js";

/** A local's position in its body's `locals`. */
export interface LocalId {
  readonly kind: "LocalId";
  readonly index: number;
}

export function localId(index: number): LocalId {
  return { kind: "LocalId", index };
}

export function isSameLocal(left: LocalId, right: LocalId): boolean {
  return left.index === right.index;
}

/** The local holding a body's result. Parameters follow it. */
export const RETURN_LOCAL: LocalId = localId(0);

export interface Local {
  /** `none()` for the result and for temporaries. */
  readonly name: Option<string>;
  readonly type: Semantics.Type;
  /** The token that names a binding, or that begins the pattern whose
   * leftovers an unnamed local holds. */
  readonly declaredAt: Option<number>;
}

export type Projection =
  | {
      readonly kind: "Field";
      readonly name: string;
      /** The struct, or the enum, that has the field. */
      readonly owner: Semantics.Type;
    }
  | { readonly kind: "Deref" }
  /** The payload of an enum known to be this variant. */
  | { readonly kind: "Variant"; readonly name: string }
  /** The elements of a fixed-length array from `start` up to `end`. */
  | { readonly kind: "Range"; readonly start: number; readonly end: number }
  /** A constant index of a fixed-length array, in bounds by construction. */
  | {
      readonly kind: "Element";
      readonly position: number;
      /** Written as `a[0]`, which may not move, and not as a pattern. */
      readonly indexed: boolean;
    }
  /** A computed index, held in a local. */
  | { readonly kind: "Index"; readonly index: LocalId };

export interface Place {
  readonly local: LocalId;
  /** Applied outward from the local. */
  readonly projections: readonly Projection[];
  /** The binding a match guard reads here, ahead of the arm being chosen. */
  readonly guardName?: string;
}

function isSameProjection(left: Projection, right: Projection): boolean {
  switch (left.kind) {
    case "Field":
    case "Variant":
      return right.kind === left.kind && right.name === left.name;
    case "Deref":
      return right.kind === "Deref";
    case "Range":
      return (
        right.kind === "Range" &&
        right.start === left.start &&
        right.end === left.end
      );
    case "Element":
      return right.kind === "Element" && right.position === left.position;
    case "Index":
      return right.kind === "Index" && isSameLocal(left.index, right.index);
    default:
      return assertNever(left);
  }
}

export function isSamePlace(left: Place, right: Place): boolean {
  return (
    isSameLocal(left.local, right.local) &&
    left.projections.length === right.projections.length &&
    left.projections.every((projection, at) => {
      const other = right.projections[at];
      return other !== undefined && isSameProjection(projection, other);
    })
  );
}

export type Operand =
  | {
      readonly kind: "Copy";
      readonly tokenId: number;
      readonly place: Place;
    }
  | {
      readonly kind: "Move";
      readonly tokenId: number;
      readonly place: Place;
    }
  | { readonly kind: "Const"; readonly value: string };

export type BinaryOperator = Semantics.BinaryExpression["operator"];

/** What a constructed struct or enum variant holds. */
export type Fields =
  | { readonly kind: "Unit" }
  | { readonly kind: "Tuple"; readonly operands: readonly Operand[] }
  | { readonly kind: "Record"; readonly fields: readonly NamedOperand[] };

export interface NamedOperand {
  readonly name: string;
  readonly operand: Operand;
}

/** The comparisons answered by looking at what `partial_cmp` returned. */
export type OrderingOperator = "Lt" | "Gt" | "Le" | "Ge";

export interface RangeValue {
  readonly kind: "Range";
  readonly start: Option<Operand>;
  readonly end: Option<Operand>;
  readonly inclusive: boolean;
}

export type Rvalue =
  | {
      readonly kind: "OrderingTest";
      readonly operator: OrderingOperator;
      readonly operand: Operand;
    }
  | {
      readonly kind: "Construct";
      /** The struct, or the enum and variant. */
      readonly path: string;
      readonly fields: Fields;
    }
  | { readonly kind: "Array"; readonly elements: readonly Operand[] }
  | { readonly kind: "Tuple"; readonly elements: readonly Operand[] }
  | RangeValue
  | {
      readonly kind: "Repeat";
      readonly value: Operand;
      readonly count: number;
    }
  | {
      readonly kind: "Unary";
      readonly operator: Semantics.UnaryExpression["operator"];
      readonly operand: Operand;
    }
  | { readonly kind: "Use"; readonly operand: Operand }
  | {
      readonly kind: "Ref";
      /** Where the borrowed place is named. */
      readonly tokenId: number;
      readonly mutable: boolean;
      readonly place: Place;
    }
  | {
      readonly kind: "Binary";
      readonly operator: BinaryOperator;
      readonly left: Operand;
      readonly right: Operand;
    };

export type Statement =
  | {
      readonly kind: "Assign";
      readonly tokenId: number;
      readonly place: Place;
      readonly value: Rvalue;
    }
  /** Looks at `place` without taking it, so that it has to hold a value. */
  | { readonly kind: "Read"; readonly tokenId: number; readonly place: Place }
  /** Comes before storing inside `place`, which has to be there to hold it. */
  | {
      readonly kind: "WriteInto";
      readonly tokenId: number;
      readonly place: Place;
    }
  | {
      readonly kind: "ScopeEnd";
      readonly tokenId: number;
      readonly local: LocalId;
    };

/** A position in a body's `blocks`. */
export interface BlockId {
  readonly kind: "BlockId";
  readonly index: number;
}

export function blockId(index: number): BlockId {
  return { kind: "BlockId", index };
}

/** Work that can throw, so it has to end its block. */
export type Operation =
  /** Releases what `place` holds, if it still holds it. */
  | { readonly kind: "Drop"; readonly tokenId: number; readonly place: Place }
  /** Stores `value` in `place` and releases what was there, if anything. */
  | {
      readonly kind: "Replace";
      readonly tokenId: number;
      readonly place: Place;
      readonly value: Operand;
    }
  /** Throws unless every computed index of `place` is in bounds. */
  | { readonly kind: "Check"; readonly tokenId: number; readonly place: Place }
  | {
      readonly kind: "Assign";
      readonly tokenId: number;
      readonly place: Place;
      readonly value: Rvalue;
    }
  | {
      readonly kind: "Call";
      readonly tokenId: number;
      readonly destination: Place;
      /** A constant naming a function, or a value holding one. */
      readonly callee: Operand;
      readonly arguments: readonly Operand[];
    };

/** A question a pattern asks of a place. */
export type PatternTest =
  | { readonly kind: "Variant"; readonly name: string }
  | {
      readonly kind: "Compare";
      readonly operator: "Eq" | "Ge" | "Le";
      readonly value: string;
    };

export type Terminator =
  | {
      readonly kind: "Test";
      readonly tokenId: number;
      readonly place: Place;
      readonly test: PatternTest;
      readonly whenTrue: BlockId;
      readonly whenFalse: BlockId;
    }
  | { readonly kind: "Return"; readonly tokenId: number }
  /** Carries a thrown error on to the caller. */
  | { readonly kind: "Resume"; readonly tokenId: number }
  | {
      readonly kind: "Goto";
      readonly tokenId: number;
      readonly target: BlockId;
    }
  | {
      readonly kind: "Branch";
      readonly tokenId: number;
      readonly condition: Operand;
      readonly whenTrue: BlockId;
      readonly whenFalse: BlockId;
    }
  | {
      readonly kind: "MayThrow";
      readonly operation: Operation;
      readonly target: BlockId;
      readonly unwind: BlockId;
    };

export interface BasicBlock {
  readonly statements: readonly Statement[];
  readonly terminator: Terminator;
}

/** The operands a call or literal does not have yet while a later one is being
 * evaluated, and can throw. */
export interface PendingOperands {
  readonly held: readonly {
    readonly index: number;
    readonly type: Semantics.Type;
  }[];
  /** The last operand that runs code, after which all are handed over. */
  readonly passAt: number;
}

export interface Body {
  readonly name: string;
  readonly tokenId: number;
  readonly locals: readonly Local[];
  readonly parameterCount: number;
  /** The positions of the locals that a `mut` binding names. */
  readonly reassignable: ReadonlySet<number>;
  /** The positions of the temporaries released as their statement ends. */
  readonly statementEnd: ReadonlySet<number>;
  /** The moves that cannot wait for the operands after them. */
  readonly handedAtOnce: ReadonlySet<number>;
  /** The positions of the temporaries that last as long as a borrow of them. */
  readonly extended: ReadonlySet<number>;
  /** The positions of the new values a field or method is reached through. */
  readonly reached: ReadonlySet<number>;
  /** Keyed by the call or literal whose operands they are. */
  readonly pending: ReadonlyMap<number, PendingOperands>;
  readonly blocks: readonly BasicBlock[];
}

export interface MirProgram {
  readonly bodies: readonly Body[];
}
