import type { DisposableField } from "../semantics/facts.js";
import type { Span } from "../span.js";
import type { Option } from "../option.js";

export interface Program {
  readonly kind: "Program";
  readonly items: readonly Item[];
  readonly docComment: Option<DocComment>;
}

export type Item =
  | FunctionDef
  | FunctionSignature
  | StaticDecl
  | ConstDecl
  | EnumDecl
  | WitnessObjectDecl
  | Statement;

/**
 * A hoisted `const <name> = { ... }` holding a trait witness for a
 * `(concrete type, trait)` pair. `directSlots` map a method name straight to
 * an emitted free function; `closureSlots` are trait-default slots that must
 * close over the witness so the default body can dispatch through it, forcing
 * an imperative build. Not `export`ed and carries no `[Symbol.dispose]`,
 * unlike a `ConstDecl` / `StructExpression`.
 */
/** What the runtime helper keeping built witnesses is called, unless the
 * program declares that name itself. */
export const WITNESS_CACHE_HELPER_NAME = "__hedgeCachedWitness";

export interface WitnessFactory {
  /** The name the helper is declared under in this program. */
  readonly cache: string;
  readonly params: readonly string[];
}

export interface WitnessObjectDecl {
  readonly kind: "WitnessObjectDecl";
  readonly name: string;
  /** Present when the object is built from witness parameters, which exist
   * only inside a generic function: `name` is then a function of them. */
  readonly factory: Option<WitnessFactory>;
  readonly directSlots: readonly WitnessSlot[];
  readonly closureSlots: readonly WitnessSlot[];
  /** The concrete type's tag under a trait-specific field name, present only
   * when some `downcast*` call targets this witness's trait, so programs that
   * never downcast keep byte-identical output. */
  readonly typeTag: Option<WitnessTypeTag>;
}

export interface WitnessTypeTag {
  readonly field: string;
  readonly value: string;
}

export interface WitnessSlot {
  readonly method: string;
  /** The slot's emitted value: a free-function name, or an inline expression
   * for the synthesized primitive-equality witness. */
  readonly value: string;
  /** For a closure slot, the fixed extra arguments this slot's own wrapper
   * captures - `["w"]` for a trait-default body's own witness, or the
   * resolved names of a blanket impl's own bound witnesses for a method it
   * provides directly. Unused by a direct slot. */
  readonly extraArgs: readonly string[];
  /** For a closure slot, how many of the call's own trailing arguments are
   * the method's *own* bound-generic witnesses (already resolved by the
   * caller) rather than real explicit arguments - these must land *after*
   * `extraArgs` in the forwarded call, matching the callee's own declared
   * parameter order, so a closure slot with a nonzero count splits the
   * incoming `...args` around `extraArgs` instead of simply appending it.
   * Unused by a direct slot. */
  readonly ownWitnessParamCount: number;
}

/**
 * Contributes nothing to emitted JS - a variant's tagged object already
 * carries its own discriminant. Exists only to emit a discriminated-union
 * `.d.ts` type alias. Field types are pre-rendered to `.d.ts` text at
 * lowering time rather than carried as `JSIM.Type`, since `PrimitiveType`
 * has no member for a named type reference.
 */
export interface EnumDecl {
  readonly kind: "EnumDecl";
  readonly name: string;
  readonly variants: readonly EnumDeclVariant[];
}

export type EnumDeclVariant =
  | { readonly kind: "UnitVariant"; readonly tag: string }
  | {
      readonly kind: "TupleVariant";
      readonly tag: string;
      readonly dataTypes: readonly string[];
    }
  | {
      readonly kind: "StructVariant";
      readonly tag: string;
      readonly dataFields: readonly {
        readonly name: string;
        readonly type: string;
      }[];
    };

/**
 * A `pub const`'s exported shape. Every *reference* to a const is inlined
 * to a literal at analysis time (see `semantics/types/validate.ts`'s
 * `analyzeConstReference`) since a const has no runtime storage inside
 * Hedge itself - but a `pub const` still needs one real exported JS
 * binding, since a plain-JS (non-Hedge) consumer importing it has no
 * inlining of its own. A non-`pub` const never lowers to one of these at
 * all (see `items.ts`'s `parseItem`) - it has no external consumer, so it
 * erases completely, matching the no-runtime-storage semantics.
 */
export interface ConstDecl {
  readonly kind: "ConstDecl";
  readonly name: string;
  readonly type: Option<Type>;
  readonly value: Expression;
  readonly span: Span;
}

export interface DocComment {
  readonly kind: "DocComment";
  readonly text: string;
}

/**
 * A semicolon-terminated Hedge signature with no implementation.
 */
export interface FunctionSignature {
  readonly kind: "FunctionSignature";
  /**
   * `none()` = module-private; `some("public")` = `pub`;
   * `some("package")` = `pub(package)`.
   */
  readonly scope: Option<"public" | "package">;
  readonly name: string;
  readonly params: readonly FunctionParam[];
  readonly returnType: Option<Type>;
  readonly docComment: Option<DocComment>;
  readonly span: Span;
}

export interface FunctionDef {
  readonly kind: "Function";
  /**
   * `none()` = module-private; `some("public")` = `pub`;
   * `some("package")` = `pub(package)`.
   */
  readonly scope: Option<"public" | "package">;
  readonly name: string;
  readonly params: readonly FunctionParam[];
  readonly returnType: Option<Type>;
  readonly body: readonly Statement[];
  readonly docComment: Option<DocComment>;
  readonly span: Span;
}

export type Statement =
  | LetStatement
  | BlockStatement
  | IfStatement
  | SwitchStatement
  | ReturnStatement
  | ThrowStatement
  | DisposeCallStatement
  | Expression
  | FunctionDef
  | FunctionSignature;

/**
 * A `static` lowers to a module-private backing variable plus a
 * lazily-initializing accessor function of the static's own name - every
 * reference site is a `CallExpression` targeting that name (see
 * `semantics/types/validate.ts`'s `analyzeStaticReference`), not a plain
 * `Identifier` read, so `backingName`/`initFlagName` are only ever touched
 * by this node's own codegen. `pub static` is rejected in semantic
 * analysis, so there is no `scope` field here (unlike `FunctionDef`) - a
 * `StaticDecl` reaching codegen is always module-private.
 *
 * Laziness is tracked by `initFlagName`, a separate boolean - not by
 * checking whether `backingName` is still nullish (`??=`), since a
 * unit-returning initializer's JS value is `undefined` (see
 * `jsimTailStatements`'s note on why a unit-returning function never emits
 * an explicit `return`), which `??=` would treat as "not yet initialized"
 * forever and rerun the initializer on every single access.
 */
export interface StaticDecl {
  readonly kind: "StaticDecl";
  readonly name: string;
  readonly backingName: string;
  readonly initFlagName: string;
  readonly init: Expression;
  readonly docComment: Option<DocComment>;
  readonly span: Span;
}

/**
 * An explicit disposer call, for a value released ahead of its scope's end.
 * {@link target} is already the emitted (alpha-renamed) name; there is no
 * receiver expression to lower further.
 */
/** An object whose disposer releases `target` as it is when the scope ends,
 * unless `flag` says it has been taken. */
export interface DropGuardExpression {
  readonly kind: "DropGuardExpression";
  readonly target: Expression;
  readonly flag: Option<string>;
  /** `target` may hold a value with nothing to release. */
  readonly abstract: boolean;
}

/** `value`, with each of `flags` marked as no longer owned. */
export interface ClearFlagsExpression {
  readonly kind: "ClearFlagsExpression";
  readonly flags: readonly string[];
  /** The places `value` has been moved out of, which are left empty. */
  readonly slots: readonly Expression[];
  /** Whether it stays where `value` is read, never moved past a later
   * operand. */
  readonly fixed: boolean;
  readonly value: Expression;
  /** Marked once `value` is evaluated, so that nothing is marked if that
   * throws. Otherwise marked first. */
  readonly after: boolean;
}

/** Stores `value` in `target`, then releases what was there. */
export interface ReplaceExpression {
  readonly kind: "ReplaceExpression";
  readonly target: Expression;
  readonly value: Expression;
  /** Set once the new value is stored. */
  readonly flag: Option<string>;
  /** `ReleaseIfHeld` asks the flag, where there is one. */
  readonly old: "Release" | "Keep" | "ReleaseIfHeld";
  /** The old value may have nothing to release. */
  readonly abstract: boolean;
  /** An array written through a reference may be copied into, element by
   * element, so its old elements are read out first. */
  readonly inPlace: boolean;
  readonly span: Option<Span>;
}

export interface DisposeCallStatement {
  readonly kind: "DisposeCallStatement";
  readonly target: string;
}

export interface BlockStatement {
  readonly kind: "BlockStatement";
  readonly body: readonly Statement[];
}

export interface LetStatement {
  readonly kind: "LetStatement";
  readonly name: string;
  readonly mutable: boolean;
  readonly value: Option<Expression>;
  readonly docComment: Option<DocComment>;
  readonly span: Span;
  /**
   * `true` when this binding needs scope-end drop and lowers to `using`
   * instead of `const`/`let`.
   */
  readonly dispose: boolean;
}

export interface IfStatement {
  readonly kind: "IfStatement";
  readonly condition: Expression;
  readonly thenBranch: readonly Statement[];
  readonly elseBranch: Option<readonly Statement[]>;
}

/**
 * `match` on an enum lowers to `switch` on `<scrutinee>.tag` - one case per
 * explicitly-named tag; a tag covered only by a wildcard/binding catch-all
 * falls to `defaultBody`. `defaultBody` is never absent: the catch-all's
 * own chain, or a `ThrowStatement` (defense-in-depth per spec 0016).
 */
export interface SwitchStatement {
  readonly kind: "SwitchStatement";
  readonly discriminant: Expression;
  readonly cases: readonly SwitchCase[];
  readonly defaultBody: readonly Statement[];
}

export interface SwitchCase {
  readonly kind: "SwitchCase";
  readonly tag: string;
  readonly body: readonly Statement[];
}

/** `throw new Error(message);` - match's defense-in-depth fallback.
 * Division-by-zero/array-bounds throws stay raw text in
 * codegen/generator.ts; this is the only JSIM-node throw. */
export interface ThrowStatement {
  readonly kind: "ThrowStatement";
  readonly message: string;
}

export interface ReturnStatement {
  readonly kind: "ReturnStatement";
  readonly value: Option<Expression>;
}

export type Expression =
  | BooleanLiteral
  | StringLiteral
  | NumberLiteral
  | PathExpression
  | CallExpression
  | BinaryExpression
  | UnaryExpression
  | AssignExpression
  | FieldAccessExpression
  | Identifier
  | MethodCallExpression
  | ArrowFunctionExpression
  | IndexExpression
  | TupleExpression
  | ArrayExpression
  | ArrayRepeatExpression
  | ArraySliceViewExpression
  | ArraySliceCellExpression
  | DisposableOrNullExpression
  | HeldTemporaryExpression
  | TemporaryScopeExpression
  | TemporaryStackExpression
  | ValueCellExpression
  | DropGuardExpression
  | ClearFlagsExpression
  | ReplaceExpression
  | RangeExpression
  | StructExpression
  | RefCellExpression
  | DynBoxExpression;

interface BooleanLiteral {
  readonly kind: "BooleanLiteral";
  readonly value: boolean;
}

interface StringLiteral {
  readonly kind: "StringLiteral";
  readonly value: string;
}

interface NumberLiteral {
  readonly kind: "NumberLiteral";
  readonly value: string;
}

interface PathExpression {
  readonly kind: "PathExpression";
  readonly path: readonly string[];
}

export interface CallExpression {
  readonly kind: "CallExpression";
  readonly callee: Expression;
  readonly arguments: readonly Expression[];
}

export interface FunctionParam {
  readonly kind: "FunctionParam";
  readonly name: string;
  /**
   * `none()` for a type with no JS-primitive representation (e.g. a
   * struct); the parameter still exists in JS, it just has no `.d.ts`
   * type annotation yet.
   */
  readonly type: Option<Type>;
  /** A compiler-synthesized parameter (a generic function's hidden witness
   * argument) - emitted in JS, omitted from `.d.ts`. */
  readonly synthetic?: boolean;
}

type Type = PrimitiveType;
export interface PrimitiveType {
  readonly kind: "PrimitiveType";
  readonly value: "string" | "number" | "bigint" | "boolean" | "undefined";
}

export type BinaryOperator =
  | "Add"
  | "Sub"
  | "Mul"
  | "Div"
  | "Rem"
  | "Shl"
  | "Shr"
  | "BitAnd"
  | "BitXor"
  | "BitOr"
  | "Eq"
  | "Ne"
  | "Lt"
  | "Gt"
  | "Le"
  | "Ge"
  | "And"
  | "Or";

/**
 * How the JS backend should wrap/truncate the result of a numeric
 * binary operation.
 */
export type NumericKind =
  | { readonly kind: "signed"; readonly bits: 8 | 16 | 32 }
  | { readonly kind: "unsigned"; readonly bits: 8 | 16 | 32 }
  | { readonly kind: "bigint"; readonly signed: boolean }
  | { readonly kind: "float"; readonly bits: 32 | 64 };

export interface BinaryExpression {
  readonly kind: "BinaryExpression";
  readonly operator: BinaryOperator;
  readonly left: Expression;
  readonly right: Expression;
  /**
   * Present for arithmetic operators on numeric types; `none()` for
   * comparisons and logical ops.
   */
  readonly numericKind: Option<NumericKind>;
  readonly span: Span;
}

/** Hedge's single `!` splits here: JS spells logical and bitwise negation
 * differently, so lowering picks one by the operand's type. */
export type UnaryOperator = "Neg" | "Not" | "BitNot";
export interface UnaryExpression {
  readonly kind: "UnaryExpression";
  readonly operator: UnaryOperator;
  readonly operand: Expression;
  /**
   * Present for `Neg` on numeric types; `none()` for `Not` and unit
   * operands.
   */
  readonly numericKind: Option<NumericKind>;
}

export type AssignOperator =
  | "Assign"
  | "AddAssign"
  | "SubAssign"
  | "MulAssign"
  | "DivAssign"
  | "RemAssign"
  | "BitAndAssign"
  | "BitOrAssign"
  | "BitXorAssign"
  | "ShlAssign"
  | "ShrAssign";
export interface AssignExpression {
  readonly kind: "AssignExpression";
  readonly operator: AssignOperator;
  readonly lhs: Expression;
  readonly rhs: Expression;
  /**
   * `none()` for a plain `=`; for a native (non-trait-dispatch) compound
   * operator, the left operand's own numeric kind, so codegen can wrap the
   * result the same way a binary `x = x op y` would.
   */
  readonly numericKind: Option<NumericKind>;
  /**
   * `some(...)` only when this assignment is itself a statement (not nested
   * inside a larger expression) - that's the only position `emitFunctionPart`
   * can give it its own source-map mapping, since a nested occurrence has no
   * statement-level `;` of its own to bound a span with.
   */
  readonly span: Option<Span>;
}

interface FieldAccessExpression {
  readonly kind: "FieldAccessExpression";
  readonly object: Expression;
  readonly field: string;
}

interface Identifier {
  readonly kind: "Identifier";
  readonly value: string;
  readonly type: Option<Type>;
}

interface MethodCallExpression {
  readonly kind: "MethodCallExpression";
  readonly receiver: Expression;
  readonly method: string;
  readonly arguments: readonly Expression[];
}

export interface ArrowFunctionExpression {
  readonly kind: "ArrowFunctionExpression";
  readonly params: readonly string[];
  readonly body: readonly Statement[];
}

/**
 * `isArrayIndex` is `true` only when the object actually resolved to a real
 * `ArrayType` (see `core.ts`'s `jsimIndexExpression`) - `false` for the
 * a value whose type is not known, so `codegen/generator.ts`'s runtime
 * bounds check only wraps a genuine array access, never a
 * generic/not-yet-typed indexable value.
 */
export interface IndexExpression {
  readonly kind: "IndexExpression";
  readonly object: Expression;
  readonly index: Expression;
  readonly isArrayIndex: boolean;
}

interface TupleExpression {
  readonly kind: "TupleExpression";
  readonly elements: readonly Expression[];
}

/**
 * `numericKind` is `some(...)` for a numeric element type (spec section 0012:
 * backed by the matching `TypedArray`), `none()` for a plain JS `Array` (any
 * other element type - see `codegen/generator.ts`'s own
 * constructor-selection logic).
 */
export interface ArrayExpression {
  readonly kind: "ArrayExpression";
  readonly elements: readonly Expression[];
  readonly numericKind: Option<NumericKind>;
}

export interface ArrayRepeatExpression {
  readonly kind: "ArrayRepeatExpression";
  readonly value: Expression;
  readonly count: number;
  readonly numericKind: Option<NumericKind>;
}

/**
 * A slice pattern's rest binding (`..tail`) over `[start, start+length)` of
 * a fixed-length array. Codegen picks `.subarray()` vs. the `Proxy`-based
 * helper by checking `source`'s actual runtime shape, not a static element
 * type - see `emitArraySliceViewExpression`'s own doc comment for why a
 * static type can't be trusted here.
 */
export interface ArraySliceViewExpression {
  readonly kind: "ArraySliceViewExpression";
  readonly source: Expression;
  readonly start: number;
  readonly length: number;
  /** A rest that takes its elements from `source` has an array of its own. */
  readonly copied: boolean;
}

/**
 * `value` if it is an object with a `[Symbol.dispose]` method, `null`
 * otherwise. A place whose type is an abstract generic parameter holds a
 * number, a string, or a disposable object depending on the instantiation,
 * and `using` rejects anything that is neither an object nor `null`.
 */
/** `value`, once `holder` has what of it is released. With nothing to release,
 * `value`, once `holder` has given up everything it held. */
export interface HeldTemporaryExpression {
  readonly kind: "HeldTemporaryExpression";
  readonly holder: string;
  readonly value: Expression;
  /** The name `releases` reaches `value` by. */
  readonly parameter: string;
  readonly releases: readonly {
    readonly target: Expression;
    /** Whether it may have nothing to release. */
    readonly abstract: boolean;
  }[];
}

/** `{ v: value }`, a cell for a value that is not stored anywhere. */
interface ValueCellExpression {
  readonly kind: "ValueCellExpression";
  readonly value: Expression;
}

/** `value`, with what `holder` was handed released once it is known. */
interface TemporaryScopeExpression {
  readonly kind: "TemporaryScopeExpression";
  readonly holder: string;
  readonly value: Expression;
}

/** A new `DisposableStack`. */
interface TemporaryStackExpression {
  readonly kind: "TemporaryStackExpression";
}

interface DisposableOrNullExpression {
  readonly kind: "DisposableOrNullExpression";
  readonly value: Expression;
}

/**
 * The accessor cell a `&mut` rest binding (`..rest`) binds to: reading it
 * yields `view`, and assigning a whole array to it writes that array's
 * elements through the view into the sliced source, so `*rest = [8, 9]`
 * updates the array it was destructured from instead of rebinding the view.
 */
export interface ArraySliceCellExpression {
  readonly kind: "ArraySliceCellExpression";
  readonly view: Expression;
  readonly length: number;
}

export interface RangeExpression {
  readonly kind: "RangeExpression";
  readonly start: Option<Expression>;
  readonly end: Option<Expression>;
  readonly inclusive: boolean;
}

export interface StructExpression {
  readonly kind: "StructExpression";
  readonly fields: readonly StructExpressionField[];
  /**
   * Fields holding a non-`Copy` value, which the struct's own disposer must
   * dispose in turn. Empty for an all-`Copy` struct, which then emits the
   * same no-op disposer it always did.
   */
  readonly disposableFields: readonly DisposableField[];
  /**
   * The type's `Drop::drop` body, when it has one - the disposer calls the
   * free function (with `this` in a `&mut self` cell) before releasing the
   * fields. `witnessArgs` are the resolved witness(es) a generic `Drop`
   * impl's own bound(s) need, passed as trailing arguments alongside the
   * self cell; empty for a non-generic impl.
   */
  readonly dropFn: Option<{
    readonly name: string;
    readonly witnessArgs: readonly string[];
  }>;
}

/**
 * A `&mut` reference's runtime representation: a getter/setter accessor
 * object closing over `place` (the already-lowered read-form of the
 * borrowed place - a bare {@link Identifier} for a bare local/parameter, or a
 * {@link FieldAccessExpression}/{@link IndexExpression}/`.v`-hopped chain for a
 * projected place), not a data cell - `ref.v` reads/writes route
 * through the closure, so mutating through the reference is observed by
 * every other alias of the same place without the place's own storage ever
 * being boxed or rewritten. `place` is emitted twice (once for the getter's
 * return, once for the setter's assignment target) since it's the same
 * source text either way - see `codegen/generator.ts`'s
 * {@link RefCellExpression} case.
 */
export interface RefCellExpression {
  readonly kind: "RefCellExpression";
  readonly place: Expression;
}

/**
 * A concrete value unsize-coerced to `dyn Trait`: `{ value, witness }`. When
 * `mutableCell` is set (a `&mut T -> &mut dyn Trait` coercion), `value` is a
 * getter/setter over `place` so a whole-value write through the trait object
 * reaches the caller's binding; otherwise `value` is `place` read once.
 *
 * `owned` is set for a by-value coercion (`T -> dyn`, or a `-> Self` method
 * result): the box owns the concrete value, so it carries a
 * `[Symbol.dispose]` that disposes `value` and the binding gets a scope-end
 * `using`. A `&T`/`&mut T -> &dyn` box borrows the value and disposes
 * nothing.
 */
export interface DynBoxExpression {
  readonly kind: "DynBoxExpression";
  readonly place: Expression;
  readonly witness: Expression;
  readonly mutableCell: boolean;
  readonly owned: boolean;
}

type StructExpressionField = StructField | SpreadExpression;

export interface StructField {
  readonly kind: "StructField";
  readonly name: string;
  readonly value: Option<Expression>;
}

export interface SpreadExpression {
  readonly kind: "SpreadExpression";
  readonly expression: Expression;
}
