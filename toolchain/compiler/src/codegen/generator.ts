import type { DisposableField } from "../semantics/facts.js";
import { assert, assertNever } from "../assert.js";
import type { Option } from "../option.js";
import { isSome, mapSome, none, some, unwrapSomeOr } from "../option.js";
import type {
  AssignExpression,
  AssignOperator,
  ArrayExpression,
  ArrayRepeatExpression,
  ArraySliceCellExpression,
  ArraySliceViewExpression,
  ArrowFunctionExpression,
  BinaryExpression,
  BinaryOperator,
  CallExpression,
  DynBoxExpression,
  IndexExpression,
  NumericKind,
  RangeExpression,
  RefCellExpression,
  StructExpression,
  WitnessObjectDecl,
  UnaryExpression,
  UnaryOperator,
  BlockStatement,
  ConstDecl,
  ClearFlagsExpression,
  ReplaceExpression,
  DisposeCallStatement,
  DocComment,
  DropGuardExpression,
  HeldTemporaryExpression,
  EnumDecl,
  EnumDeclVariant,
  Expression,
  FunctionDef,
  IfStatement,
  Item,
  LetStatement,
  Program,
  ReturnStatement,
  Statement,
  StaticDecl,
  SwitchStatement,
  ThrowStatement,
} from "../jsim/ast.js";
import type { Code, SourceMapMapping } from "./output.js";

const BINARY_OPS: Record<BinaryOperator, string> = {
  Add: "+",
  Sub: "-",
  Mul: "*",
  Div: "/",
  Rem: "%",
  Shl: "<<",
  Shr: ">>",
  BitAnd: "&",
  BitXor: "^",
  BitOr: "|",
  Eq: "===",
  Ne: "!==",
  Lt: "<",
  Gt: ">",
  Le: "<=",
  Ge: ">=",
  And: "&&",
  Or: "||",
};

const UNARY_OPS: Record<UnaryOperator, string> = {
  Neg: "-",
  Not: "!",
  BitNot: "~",
};

const ASSIGN_OPS: Record<AssignOperator, string> = {
  Assign: "=",
  AddAssign: "+=",
  SubAssign: "-=",
  MulAssign: "*=",
  DivAssign: "/=",
  RemAssign: "%=",
  BitAndAssign: "&=",
  BitOrAssign: "|=",
  BitXorAssign: "^=",
  ShlAssign: "<<=",
  ShrAssign: ">>=",
};

/** A compound-assignment operator's binary-operator counterpart, for
 * desugaring `x op= y` into `x = <wrapped x op y>` via `emitNumericBinaryOp`
 * - never consulted for `Assign` itself, whose `numericKind` is always
 * `none()`. */
const ASSIGN_TO_BINARY_OP: ReadonlyMap<AssignOperator, BinaryOperator> =
  new Map<AssignOperator, BinaryOperator>([
    ["AddAssign", "Add"],
    ["SubAssign", "Sub"],
    ["MulAssign", "Mul"],
    ["DivAssign", "Div"],
    ["RemAssign", "Rem"],
    ["BitAndAssign", "BitAnd"],
    ["BitOrAssign", "BitOr"],
    ["BitXorAssign", "BitXor"],
    ["ShlAssign", "Shl"],
    ["ShrAssign", "Shr"],
  ]);

function assignBinaryOp(op: AssignOperator): BinaryOperator {
  const binOp = ASSIGN_TO_BINARY_OP.get(op);
  if (binOp === undefined) {
    throw new Error(`ICE: no binary-operator counterpart for ${op}`);
  }
  return binOp;
}

function emitWrappedCompoundAssignRhs(
  numericKind: NumericKind,
  operator: AssignOperator,
  lhs: string,
  rhs: string,
): string {
  return emitNumericBinaryOp(numericKind, assignBinaryOp(operator), lhs, rhs);
}

type PrecKey =
  | "BooleanLiteral"
  | "StringLiteral"
  | "NumberLiteral"
  | "PathExpression"
  | "CallExpression"
  | "UnaryExpression"
  | "AssignExpression"
  | "FieldAccessExpression"
  | "Identifier"
  | "MethodCallExpression"
  | "ArrowFunctionExpression"
  | "IndexExpression"
  | "TupleExpression"
  | "ArrayExpression"
  | "ArrayRepeatExpression"
  | "ArraySliceViewExpression"
  | "ArraySliceCellExpression"
  | "DisposableOrNullExpression"
  | "HeldTemporaryExpression"
  | "TemporaryScopeExpression"
  | "TemporaryStackExpression"
  | "ValueCellExpression"
  | "DropGuardExpression"
  | "ClearFlagsExpression"
  | "ReplaceExpression"
  | "RangeExpression"
  | "StructExpression"
  | "RefCellExpression"
  | "DynBoxExpression"
  | BinaryOperator;

// Ascending precedence: earlier entries bind looser -> more likely to need parens.
// Atoms (literals, identifiers, etc.) are absent; levelOf returns PREC_LEVELS.length,
// placing them above everything (they never need parens in any position).
const PREC_LEVELS: ReadonlyArray<readonly PrecKey[]> = [
  ["ArrowFunctionExpression", "AssignExpression"],
  ["Or"],
  ["And"],
  ["BitOr"],
  ["BitXor"],
  ["BitAnd"],
  ["Eq", "Ne"],
  ["Lt", "Gt", "Le", "Ge"],
  ["Shl", "Shr"],
  ["Add", "Sub"],
  ["Mul", "Div", "Rem"],
  ["UnaryExpression"],
  [
    "CallExpression",
    "MethodCallExpression",
    "FieldAccessExpression",
    "IndexExpression",
  ],
];

function levelOf(key: PrecKey): number {
  const idx = PREC_LEVELS.findIndex((group) => group.includes(key));
  return idx === -1 ? PREC_LEVELS.length : idx;
}

function precKey(expr: Expression): PrecKey {
  if (expr.kind === "BinaryExpression") return expr.operator;
  return expr.kind;
}

// Left operand of a left-assoc op: same level is fine (x + y + z -> no parens on `x + y`)
function needsAtLeast(expr: Expression, levelKey: PrecKey): string {
  const s = emitExpression(expr);
  return levelOf(precKey(expr)) < levelOf(levelKey) ? `(${s})` : s;
}

// Right operand of a left-assoc op: same level must be parenthesised (x + (y + z))
function needsStrictlyAbove(expr: Expression, levelKey: PrecKey): string {
  const s = emitExpression(expr);
  return levelOf(precKey(expr)) <= levelOf(levelKey) ? `(${s})` : s;
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((line: string): string => (line === "" ? line : `  ${line}`))
    .join("\n");
}

function emitDocComment(doc: DocComment, isModule: boolean = false): string {
  const lines = doc.text.split("\n");
  const body = isModule
    ? ["@module", ...lines].map((l) => ` * ${l}`)
    : lines.map((l) => ` * ${l}`);
  return ["/**", ...body, " */"].join("\n");
}

// eslint-disable-next-line complexity -- Routing function: one branch per numeric kind x op
function emitNumericBinaryOp(
  nk: NumericKind,
  op: BinaryOperator,
  l: string,
  r: string,
): string {
  const isDivision = op === "Div" || op === "Rem";
  const jsOp = BINARY_OPS[op];
  const zero = nk.kind === "bigint" ? "0n" : "0";
  // Floats follow IEEE 754 (division by zero yields Infinity/NaN); the
  // zero-guard is only needed for integer and bigint types.
  const needsZeroGuard = isDivision && nk.kind !== "float";
  const inner = needsZeroGuard
    ? `((_l, _r) => _r === ${zero} ? (() => { throw new RangeError("attempt to divide by zero"); })() : _l ${jsOp} _r)(${l}, ${r})`
    : `${l} ${jsOp} ${r}`;

  switch (nk.kind) {
    case "signed":
      if (nk.bits === 32) {
        return `((${inner})|0)`;
      }
      return `(((${inner}) << ${32 - nk.bits}) >> ${32 - nk.bits})`;
    case "unsigned":
      if (nk.bits === 32) return `((${inner})>>>0)`;
      return `((${inner})&${(1 << nk.bits) - 1})`;
    case "bigint":
      return nk.signed
        ? `BigInt.asIntN(64,${inner})`
        : `BigInt.asUintN(64,${inner})`;
    case "float":
      return nk.bits === 32 ? `Math.fround(${inner})` : `(${inner})`;
    default:
      assertNever(nk, `Unexpected numeric kind: ${JSON.stringify(nk)}`);
  }
}

function emitNumericUnaryOp(nk: NumericKind, inner: string): string {
  switch (nk.kind) {
    case "signed":
      if (nk.bits === 32) return `((${inner})|0)`;
      return `(((${inner}) << ${32 - nk.bits}) >> ${32 - nk.bits})`;
    case "unsigned":
      if (nk.bits === 32) return `((${inner})>>>0)`;
      return `((${inner})&${(1 << nk.bits) - 1})`;
    case "bigint":
      return nk.signed
        ? `BigInt.asIntN(64,${inner})`
        : `BigInt.asUintN(64,${inner})`;
    case "float":
      return nk.bits === 32 ? `Math.fround(${inner})` : `(${inner})`;
    default:
      assertNever(nk, `Unexpected numeric kind: ${JSON.stringify(nk)}`);
  }
}

const IDENTIFIER_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;

/** A tuple struct's fields are numeric strings, which `this.0` cannot spell. */
function ownFieldAccess(name: string): string {
  return IDENTIFIER_KEY.test(name)
    ? `this.${name}`
    : `this[${JSON.stringify(name)}]`;
}

/**
 * Fields are released with `using` rather than direct `[Symbol.dispose]()`
 * calls: spec 0007 requires a throwing drop to surface as a `SuppressedError`
 * wrapping any in-flight error, which is what `using` lowering provides and a
 * manual call chain does not - it would also abandon every later field. `using`
 * disposes in reverse declaration order, matching the same spec's scope rule,
 * and tolerates a null field once `Option<T>` lowers to `T | null`.
 *
 * The bindings are numbered rather than named after their fields, since a
 * field name need not be a legal JS binding (`default`, or a tuple struct's
 * `0`).
 *
 * A `Drop` impl's `drop(&mut self)` body runs first (matching the spec's
 * "the value's own drop glue, then its fields" order), passed `this` in a
 * `&mut self` accessor cell. `_s` shares the `_dN` bindings' method scope and
 * codegen-reserved underscore prefix, so it can't collide with a field. A
 * `drop` body that does `*self = other` rebinds only `_s`; the field release
 * below still reads `this`, so the reassignment doesn't reach it - a
 * pathological case not worth reifying yet.
 */
function structDisposer(
  disposableFields: readonly DisposableField[],
  dropFn: Option<{ name: string; witnessArgs: readonly string[] }>,
): string {
  const witnessArgs = isSome(dropFn)
    ? dropFn.value.witnessArgs.map((w) => `, ${w}`).join("")
    : "";
  const dropCall = isSome(dropFn)
    ? `let _s = this; ${dropFn.value.name}({ get v() { return _s; }, set v(nv) { _s = nv; } }${witnessArgs}); `
    : "";
  const fieldReleases = disposableFields
    .map(({ name, abstract }, i) => {
      let value = ownFieldAccess(name);
      if (abstract) value = `${DISPOSABLE_OR_NULL_HELPER_NAME}(${value})`;
      return `using _d${String(i)} = ${value};`;
    })
    .join(" ");
  const body = `${dropCall}${fieldReleases}`;
  const disposeBody = body === "" ? "" : ` ${body} `;
  return `[Symbol.dispose]() {${disposeBody}}`;
}

/**
 * `[T; N]` is move-only (never `Copy`, even when `T` is - see
 * `semantics/type-capabilities.ts`'s own note on why), so every array
 * reaching scope end without being moved needs disposing like any other
 * move-only value. A bare JS `Array`/`TypedArray` has no `[Symbol.dispose]`
 * of its own, so every array construction attaches one via this shared
 * helper - emitted once per compiled program, only when an array is
 * actually constructed (see `generate`'s own `usesArrayDisposeHelper`
 * check). The disposer recursively disposes each element that has its own
 * `[Symbol.dispose]` (a nested array, or a struct - every struct literal
 * always emits one, see `StructExpression` codegen below) - an element type
 * with neither (every primitive) is a no-op.
 */
const ARRAY_DISPOSE_HELPER_NAME = "__hedgeDisposeArray";
const ARRAY_DISPOSE_HELPER = `function ${ARRAY_DISPOSE_HELPER_NAME}(arr) {
  arr[Symbol.dispose] = function () {
    for (const el of arr) {
      if (el != null && typeof el[Symbol.dispose] === "function") {
        el[Symbol.dispose]();
      }
    }
  };
  return arr;
}`;

const DISPOSABLE_OR_NULL_HELPER_NAME = "__hedgeDisposableOrNull";
const DISPOSABLE_OR_NULL_HELPER = `function ${DISPOSABLE_OR_NULL_HELPER_NAME}(value) {
  return value != null && typeof value[Symbol.dispose] === "function" ? value : null;
}`;

/**
 * `Proxy`-based rest-pattern view (`..tail`) for a non-numeric array, which
 * has no `subarray` zero-copy option. Indices below `len` write through to
 * `target`; everything else (length, iteration, dispose) lives on `extras`,
 * never `target` - otherwise disposing the view would clobber the original.
 */
const ARRAY_SLICE_VIEW_HELPER_NAME = "__hedgeArraySliceView";
const ARRAY_SLICE_VIEW_HELPER = String.raw`function ${ARRAY_SLICE_VIEW_HELPER_NAME}(target, start, len) {
  const extras = {};
  return new Proxy(extras, {
    get(_, prop) {
      if (prop === "length") return len;
      if (prop === Symbol.iterator) {
        return function* () {
          for (let i = 0; i < len; i++) yield target[start + i];
        };
      }
      if (typeof prop === "string" && /^\d+$/.test(prop)) {
        const i = Number(prop);
        return i < len ? target[start + i] : undefined;
      }
      return extras[prop];
    },
    set(_, prop, value) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) {
        const i = Number(prop);
        if (i < len) {
          target[start + i] = value;
          return true;
        }
      }
      extras[prop] = value;
      return true;
    },
  });
}`;

/**
 * Wraps an array index access (read via `IndexExpression`, or write via
 * `AssignExpression`'s own special-cased lhs handling) in the same
 * zero-guard IIFE shape `emitNumericBinaryOp` already uses for division -
 * out-of-range panics with a `RangeError` instead of silently returning
 * `undefined` (a read) or growing a plain `Array` with holes (a write).
 * `accessExpr` is the already-built `_arr`/`_i`-referencing access (a bare
 * read, or a full assignment like `_arr[_i] += v`) so both call sites share
 * one bounds check instead of duplicating the read/write shapes twice each.
 */
function indexOutOfRange(array: string, at: string): string {
  return `${at} < 0 || ${at} >= ${array}.length`;
}
const ARRAY_INDEX_OUT_OF_RANGE_THROW =
  'throw new RangeError("index out of bounds")';

/** What is done with an element once its index is known to be in range. */
interface ElementAccess {
  /** The program's own code that runs inside the check, whose names the
   * check must not take. */
  readonly evaluated: string;
  readonly access: (element: string) => string;
}

function indexBoundsCheck(
  object: string,
  index: string,
  { evaluated, access }: ElementAccess,
): string {
  const array = unusedName("_arr", evaluated);
  const at = unusedName("_i", evaluated);
  const element = `${array}[${at}]`;
  return `((${array}, ${at}) => ${indexOutOfRange(array, at)} ? (() => { ${ARRAY_INDEX_OUT_OF_RANGE_THROW}; })() : (${access(element)}))(${object}, ${index})`;
}

/**
 * Selects the `TypedArray` constructor backing a numeric-element `[T; N]`
 * (spec section 0012: `Vec<u8>`/`[u8; N]` is a `Uint8Array`,
 * `Vec<i32>`/`[i32; N]` an `Int32Array`, and so on). A non-numeric element
 * type uses a plain `Array` instead - see the
 * `ArrayExpression`/`ArrayRepeatExpression` codegen cases below.
 */
function typedArrayConstructor(nk: NumericKind): string {
  switch (nk.kind) {
    case "signed":
      if (nk.bits === 8) return "Int8Array";
      if (nk.bits === 16) return "Int16Array";
      return "Int32Array";
    case "unsigned":
      if (nk.bits === 8) return "Uint8Array";
      if (nk.bits === 16) return "Uint16Array";
      return "Uint32Array";
    case "bigint":
      return nk.signed ? "BigInt64Array" : "BigUint64Array";
    case "float":
      return nk.bits === 32 ? "Float32Array" : "Float64Array";
    default:
      return assertNever(nk, `Unexpected numeric kind: ${JSON.stringify(nk)}`);
  }
}

/** `(0, a.b)(c)` detaches `this` so the callee runs without an implicit receiver, distinguishing it from MethodCallExpression in JS semantics. */
function emitCallExpression(expression: CallExpression): string {
  const args = expression.arguments.map(emitExpression).join(", ");
  const k = expression.callee.kind;
  const callee =
    k === "FieldAccessExpression" || k === "IndexExpression"
      ? `(0, ${emitExpression(expression.callee)})`
      : needsAtLeast(expression.callee, "CallExpression");
  return `${callee}(${args})`;
}

function emitBinaryExpression(expression: BinaryExpression): string {
  const { operator: op, left, right, numericKind } = expression;
  const l = needsAtLeast(left, op);
  const r = needsStrictlyAbove(right, op);
  if (isSome(numericKind)) {
    return emitNumericBinaryOp(numericKind.value, op, l, r);
  }
  return `${l} ${BINARY_OPS[op]} ${r}`;
}

function emitUnaryExpression(expression: UnaryExpression): string {
  const operand = needsAtLeast(expression.operand, "UnaryExpression");
  const inner = `${UNARY_OPS[expression.operator]}${operand}`;
  if (isSome(expression.numericKind)) {
    return emitNumericUnaryOp(expression.numericKind.value, inner);
  }
  return `(${inner})`;
}

/** Builds the assignment/compound-assignment text for a place already
 * emitted as `placeText` - shared by the array-indexed and plain paths in
 * `emitAssignExpression` so neither duplicates the wrap-vs-raw-operator
 * choice. */
function emitAssignmentText(
  expression: AssignExpression,
  placeText: string,
  rhs: string,
): string {
  if (isSome(expression.numericKind)) {
    const wrapped = emitWrappedCompoundAssignRhs(
      expression.numericKind.value,
      expression.operator,
      placeText,
      rhs,
    );
    return `${placeText} = ${wrapped}`;
  }
  return `${placeText} ${ASSIGN_OPS[expression.operator]} ${rhs}`;
}

function emitAssignExpression(expression: AssignExpression): string {
  const rhs = emitExpression(expression.rhs);
  const found = findArrayIndexPlace(expression.lhs);
  if (found !== undefined) {
    const object = emitExpression(found.object);
    const index = emitExpression(found.index);
    return indexBoundsCheck(object, index, {
      evaluated: rhs,
      access: (element) =>
        emitAssignmentText(expression, found.rebuild(element), rhs),
    });
  }
  return emitAssignmentText(expression, emitExpression(expression.lhs), rhs);
}

function emitArrowFunctionExpression(
  expression: ArrowFunctionExpression,
): string {
  const params = expression.params.join(", ");
  const lines = expression.body.map(emitStatement).filter((s) => s.length > 0);
  const body =
    lines.length === 0 ? "{}" : `{\n${lines.map(indent).join("\n")}\n}`;
  return `(${params}) => ${body}`;
}

function emitIndexExpression(expression: IndexExpression): string {
  const object = needsAtLeast(expression.object, "IndexExpression");
  const index = emitExpression(expression.index);
  return expression.isArrayIndex
    ? indexBoundsCheck(object, index, {
        evaluated: "",
        access: (element) => element,
      })
    : `${object}[${index}]`;
}

function emitArrayExpression(expression: ArrayExpression): string {
  const elements = `[${expression.elements.map(emitExpression).join(", ")}]`;
  const value = isSome(expression.numericKind)
    ? `new ${typedArrayConstructor(expression.numericKind.value)}(${elements})`
    : elements;
  return `${ARRAY_DISPOSE_HELPER_NAME}(${value})`;
}

function emitArrayRepeatExpression(expression: ArrayRepeatExpression): string {
  const ctor = isSome(expression.numericKind)
    ? typedArrayConstructor(expression.numericKind.value)
    : "Array";
  const value = `new ${ctor}(${String(expression.count)}).fill(${emitExpression(expression.value)})`;
  return `${ARRAY_DISPOSE_HELPER_NAME}(${value})`;
}

/**
 * Whether `source` is backed by a real `TypedArray` (with a `.subarray()`
 * zero-copy option) can't be decided from its static element type alone: a
 * generic function's body lowers once, before any call-site substitution
 * exists, so an array it constructs from its own type parameter always
 * codegens as a plain `Array` even when a concrete caller's substituted
 * type is numeric. Checking at runtime is what makes this correct for that
 * value regardless of which side of the generic boundary constructed it.
 */
function emitArraySliceViewExpression(
  expression: ArraySliceViewExpression,
): string {
  const source = needsAtLeast(expression.source, "ArraySliceViewExpression");
  const { start, length } = expression;
  const value =
    `typeof ${source}.subarray === "function" ` +
    `? ${source}.subarray(${String(start)}, ${String(start + length)}) ` +
    `: ${ARRAY_SLICE_VIEW_HELPER_NAME}(${source}, ${String(start)}, ${String(length)})`;
  return `${ARRAY_DISPOSE_HELPER_NAME}(${value})`;
}

/**
 * Every struct value carries a disposer so any binding for it can uniformly
 * lower to `using`; it releases the struct's own non-`Copy` fields,
 * mirroring what the array helper does for elements. Slice 1 has no
 * trait/`impl` support, so a user-written `Drop` body will join it here
 * later.
 */
function emitStructExpression(expression: StructExpression): string {
  const disposer = structDisposer(
    expression.disposableFields,
    expression.dropFn,
  );
  const fields = expression.fields.map((f) =>
    f.kind === "SpreadExpression"
      ? `...${emitExpression(f.expression)}`
      : unwrapSomeOr(
          mapSome(f.value, (fValue) => {
            const fName = f.name;
            const emittedExpression = emitExpression(fValue);
            return emittedExpression === fName
              ? fName
              : `${fName}: ${emittedExpression}`;
          }),
          f.name,
        ),
  );
  const last = expression.fields.at(-1);
  if (fields.length > 1 && last?.kind === "SpreadExpression") {
    const written = fields.slice(0, -1).join(", ");
    const base = emitExpression(last.expression);
    return `((written, base) => ({...base, ...written, ${disposer}}))({${written}}, ${base})`;
  }
  return `({${[...fields, disposer].join(", ")}})`;
}

interface ArrayIndexPlace {
  readonly object: Expression;
  readonly index: Expression;
  /**
   * Re-embeds `elementText` (a reference to the captured, bounds-checked
   * array element) at the exact position the found index occupied,
   * replaying every field-access hop that sat above it.
   */
  readonly rebuild: (elementText: string) => string;
}

/**
 * Finds the array-indexing operation anywhere in `place`'s field-access
 * chain - a bare `arr[i]`, or one nested under any number of field-access
 * hops (`arr[i].field`, including a `&mut` reference's own synthetic `.v`
 * hop) - so its object/index can be captured exactly once regardless of
 * depth, instead of re-evaluating a side-effecting index on every read/write
 * the place is emitted into. `undefined` when the chain contains no array
 * index at all.
 */
function findArrayIndexPlace(place: Expression): ArrayIndexPlace | undefined {
  if (place.kind === "IndexExpression" && place.isArrayIndex) {
    return { object: place.object, index: place.index, rebuild: (t) => t };
  }
  if (place.kind === "FieldAccessExpression") {
    const inner = findArrayIndexPlace(place.object);
    if (inner === undefined) return undefined;
    const { field } = place;
    return { ...inner, rebuild: (t) => `${inner.rebuild(t)}.${field}` };
  }
  return undefined;
}

/**
 * A dynamic array-index place's emitted text is a bounds-check call
 * expression, not an assignable target, so reusing it as `${place} = nv`
 * crashes - and, unlike a bare identifier or field access, re-emitting it
 * verbatim would re-evaluate the index expression on every access instead of
 * pinning the reference to the index's value at borrow time. `bodyFor`
 * builds the accessor-cell object literal (as a bare `{ ... }`, since it
 * sits in `return` position) from the full place text - `_arr[_i]`, or
 * `_arr[_i].field` when the index sits under one or more field-access hops -
 * the wrapping IIFE's captured `object`/`index` produce; `undefined` when
 * `place` contains no array index at all, so the caller falls back to its
 * own non-indexed accessor-cell text.
 */
function capturedArrayIndexPlace(
  place: Expression,
  bodyFor: (elementText: string) => string,
): string | undefined {
  const found = findArrayIndexPlace(place);
  if (found === undefined) return undefined;
  const object = emitExpression(found.object);
  const index = emitExpression(found.index);
  const body = bodyFor(found.rebuild("_arr[_i]"));
  return `((_arr, _i) => { if (${indexOutOfRange("_arr", "_i")}) { ${ARRAY_INDEX_OUT_OF_RANGE_THROW}; } return ${body}; })(${object}, ${index})`;
}

function emitArraySliceCellExpression(
  expression: ArraySliceCellExpression,
): string {
  const view = emitExpression(expression.view);
  return `((_view) => ({ get v() { return _view; }, set v(nv) { for (let _i = 0; _i < ${String(expression.length)}; _i++) _view[_i] = nv[_i]; } }))(${view})`;
}

/** The getter and setter through which `property` reads and writes `place`. */
function placeAccessors(property: "v" | "value", place: string): string {
  const next = unusedName("nv", place);
  return `get ${property}() { return ${place}; }, set ${property}(${next}) { ${place} = ${next}; }`;
}

function emitRefCellExpression(expression: RefCellExpression): string {
  const place = expression.place;
  const captured = capturedArrayIndexPlace(
    place,
    (elementText) => `{ ${placeAccessors("v", elementText)} }`,
  );
  if (captured !== undefined) return captured;
  const placeText = emitExpression(place);
  return `({ ${placeAccessors("v", placeText)} })`;
}

function emitDynBoxExpression(expression: DynBoxExpression): string {
  const witness = emitExpression(expression.witness);
  // An owned box disposes the concrete value it carries when the box's own
  // binding goes out of scope (`using`); a primitive value has no disposer,
  // hence the optional chain.
  const disposer = expression.owned
    ? ", [Symbol.dispose]() { this.value?.[Symbol.dispose]?.(); }"
    : "";
  if (!expression.mutableCell) {
    return `({ value: ${emitExpression(expression.place)}, witness: ${witness}${disposer} })`;
  }
  const captured = capturedArrayIndexPlace(
    expression.place,
    (elementText) =>
      `{ ${placeAccessors("value", elementText)}, witness: ${witness}${disposer} }`,
  );
  if (captured !== undefined) return captured;
  const place = emitExpression(expression.place);
  return `({ ${placeAccessors("value", place)}, witness: ${witness}${disposer} })`;
}

function emitRangeExpression(expression: RangeExpression): string {
  const parts = [
    ...(isSome(expression.start)
      ? [`start: ${emitExpression(expression.start.value)}`]
      : []),
    ...(isSome(expression.end)
      ? [`end: ${emitExpression(expression.end.value)}`]
      : []),
    `inclusive: ${expression.inclusive}`,
  ];
  return `({${parts.join(", ")}})`;
}

// eslint-disable-next-line complexity -- This is a routing function
function emitExpression(expression: Expression): string {
  switch (expression.kind) {
    case "BooleanLiteral":
      return expression.value ? "true" : "false";
    case "StringLiteral":
      return JSON.stringify(expression.value);
    case "NumberLiteral":
      return expression.value;
    case "Identifier":
      return expression.value;
    case "PathExpression":
      return expression.path.join(".");
    case "CallExpression":
      return emitCallExpression(expression);
    case "BinaryExpression":
      return emitBinaryExpression(expression);
    case "UnaryExpression":
      return emitUnaryExpression(expression);
    case "AssignExpression":
      return emitAssignExpression(expression);
    case "FieldAccessExpression":
      return `${needsAtLeast(expression.object, "FieldAccessExpression")}.${expression.field}`;
    case "MethodCallExpression":
      return `${needsAtLeast(expression.receiver, "MethodCallExpression")}.${expression.method}(${expression.arguments.map(emitExpression).join(", ")})`;
    case "ArrowFunctionExpression":
      return emitArrowFunctionExpression(expression);
    case "IndexExpression":
      return emitIndexExpression(expression);
    case "TupleExpression":
      // Unit (`()`) has no fields to carry - representing it as an array is
      // misleading (a truthy, non-nullish value where none was intended) and
      // diverges from the `undefined` a unit-returning function already
      // produces via its implicit return. Non-empty tuples (once they exist
      // as a real type) stay on the array representation.
      return expression.elements.length === 0
        ? "void 0"
        : `[${expression.elements.map(emitExpression).join(", ")}]`;
    case "ArrayExpression":
      return emitArrayExpression(expression);
    case "ArrayRepeatExpression":
      return emitArrayRepeatExpression(expression);
    case "ArraySliceViewExpression":
      return emitArraySliceViewExpression(expression);
    case "ArraySliceCellExpression":
      return emitArraySliceCellExpression(expression);
    case "DisposableOrNullExpression":
      return `${DISPOSABLE_OR_NULL_HELPER_NAME}(${emitExpression(expression.value)})`;
    case "HeldTemporaryExpression":
      return emitHeld(expression);
    case "TemporaryScopeExpression": {
      const { holder, value } = expression;
      const declaration = `using ${holder} = new DisposableStack();`;
      return `(() => { ${declaration} return ${emitExpression(value)}; })()`;
    }
    case "TemporaryStackExpression":
      return "new DisposableStack()";
    case "ValueCellExpression":
      return `({ v: ${emitExpression(expression.value)} })`;
    case "DropGuardExpression":
      return emitDropGuard(expression);
    case "ClearFlagsExpression":
      return emitClearFlags(expression);
    case "ReplaceExpression":
      return emitReplace(expression);
    case "StructExpression":
      return emitStructExpression(expression);
    case "RefCellExpression":
      return emitRefCellExpression(expression);
    case "DynBoxExpression":
      return emitDynBoxExpression(expression);
    case "RangeExpression":
      return emitRangeExpression(expression);
    default:
      assertNever(
        expression,
        `Unexpected AST node: ${JSON.stringify(expression)}`,
      );
  }
}

function branchHasReturn(stmts: readonly Statement[]): boolean {
  return stmts.some((s) => s.kind === "ReturnStatement");
}

function emitBranchBlock(
  stmts: readonly Statement[],
  multiline: boolean,
): string {
  const lines = stmts.map(emitStatement).filter((s) => s.length > 0);
  if (lines.length === 0) return "{}";
  if (multiline) return `{\n${lines.map(indent).join("\n")}\n}`;
  return `{ ${lines.join(" ")} }`;
}

function emitIfStatement(stmt: IfStatement): string {
  const cond = emitExpression(stmt.condition);
  const isMultiline =
    branchHasReturn(stmt.thenBranch) ||
    unwrapSomeOr(mapSome(stmt.elseBranch, branchHasReturn), false);
  const thenStr = emitBranchBlock(stmt.thenBranch, isMultiline);
  if (!isSome(stmt.elseBranch)) return `if (${cond}) ${thenStr}`;
  const elseStmts = stmt.elseBranch.value;
  if (elseStmts.length === 1 && elseStmts[0]?.kind === "IfStatement") {
    return `if (${cond}) ${thenStr} else ${emitIfStatement(elseStmts[0])}`;
  }
  return `if (${cond}) ${thenStr} else ${emitBranchBlock(elseStmts, isMultiline)}`;
}

function emitSwitchStatement(stmt: SwitchStatement): string {
  const discriminant = emitExpression(stmt.discriminant);
  const caseBlocks = stmt.cases.map(
    (c) => `case ${JSON.stringify(c.tag)}: ${emitBranchBlock(c.body, true)}`,
  );
  const defaultBlock = `default: ${emitBranchBlock(stmt.defaultBody, true)}`;
  const body = [...caseBlocks, defaultBlock]
    .join("\n")
    .split("\n")
    .map(indent)
    .join("\n");
  return `switch (${discriminant}) {\n${body}\n}`;
}

function emitThrowStatement(stmt: ThrowStatement): string {
  return `throw new Error(${JSON.stringify(stmt.message)});`;
}

function emitBlockStatement(stmt: BlockStatement): string {
  const lines = stmt.body.map(emitStatement).filter((s) => s.length > 0);
  if (lines.length === 0) return "";
  if (lines.length === 1) {
    const line = lines[0];
    assert(line !== undefined, "Expected a single line in block statement");
    return `{ ${line} }`;
  }
  return `{\n${lines.map(indent).join("\n")}\n}`;
}

function emitReturn(stmt: ReturnStatement): string {
  return isSome(stmt.value)
    ? `return ${emitExpression(stmt.value.value)};`
    : `return;`;
}

function letKeyword(statement: LetStatement): string {
  if (statement.dispose) {
    return "using";
  }
  return statement.mutable ? "let" : "const";
}

function emitLet(statement: LetStatement): string {
  if (!statement.mutable && !isSome(statement.value)) return "";
  const value = statement.value;
  return isSome(value)
    ? `${letKeyword(statement)} ${statement.name} = ${emitExpression(value.value)};`
    : `let ${statement.name};`;
}

function emitHeld({
  holder,
  value,
  parameter,
  releases,
}: HeldTemporaryExpression): string {
  const emitted = emitExpression(value);
  const [first] = releases;
  if (first === undefined) {
    return `((${parameter}) => (${holder}.move(), ${parameter}))(${emitted})`;
  }
  if (releases.length === 1 && !first.abstract) {
    const whole = emitExpression(first.target) === parameter;
    if (whole) return `${holder}.use(${emitted})`;
  }
  const uses = releases.map(({ target, abstract }) => {
    const place = emitExpression(target);
    if (!abstract) return `${holder}.use(${place})`;
    return `${holder}.use(${DISPOSABLE_OR_NULL_HELPER_NAME}(${place}))`;
  });
  return `((${parameter}) => (${uses.join(", ")}, ${parameter}))(${emitted})`;
}

function emitDropGuard(guard: DropGuardExpression): string {
  const target = emitExpression(guard.target);
  const release = guard.abstract
    ? `${DISPOSABLE_OR_NULL_HELPER_NAME}(${target})?.[Symbol.dispose]();`
    : `${target}[Symbol.dispose]();`;
  const body = isSome(guard.flag)
    ? `if (${guard.flag.value}) ${release}`
    : release;
  return `({ [Symbol.dispose]() { ${body} } })`;
}

function emitClearFlags(expression: ClearFlagsExpression): string {
  const { flags, value, after } = expression;
  const cleared = flags.map((flag) => `${flag} = false`);
  if (after) {
    const marked = [...cleared, "value"].join(", ");
    return `((value) => (${marked}))(${emitExpression(value)})`;
  }
  return `(${[...cleared, emitExpression(value)].join(", ")})`;
}

/** A name that nothing in `text` uses, which `text` may be evaluated under. */
function unusedName(base: string, text: string): string {
  let name = base;
  let suffix = 0;
  while (text.includes(name)) {
    suffix += 1;
    name = `${base}$${String(suffix)}`;
  }
  return name;
}

/** Stores the new value in `place`, then releases the old one. The flag is set
 * before the release, which may itself throw. */
function replaceText(
  replace: ReplaceExpression,
  place: string,
  next: string,
): string {
  const { flag, old, abstract, inPlace } = replace;
  const set = isSome(flag) ? [`${flag.value} = true;`] : [];
  if (old === "Keep") return [`${place} = ${next};`, ...set].join(" ");
  const previous = unusedName("_old", place);
  const release = abstract
    ? `${DISPOSABLE_OR_NULL_HELPER_NAME}(${previous})?.[Symbol.dispose]();`
    : `${previous}[Symbol.dispose]();`;
  const asked = old === "ReleaseIfHeld" && isSome(flag);
  const before = inPlace
    ? `typeof ${place}?.[Symbol.iterator] === "function" ? ${ARRAY_DISPOSE_HELPER_NAME}([...${place}]) : ${place}`
    : place;
  const owned = unusedName("_held", place);
  const held = asked ? [`const ${owned} = ${flag.value};`] : [];
  return [
    ...held,
    `const ${previous} = ${before};`,
    `${place} = ${next};`,
    ...set,
    asked ? `if (${owned}) ${release}` : release,
  ].join(" ");
}

/** The target is read and then written, so what it is reached through is
 * evaluated once, ahead of the value. */
function emitReplace(replace: ReplaceExpression): string {
  const value = emitExpression(replace.value);
  const store = (place: string): string => {
    const next = unusedName("_new", place);
    return `((${next}) => { ${replaceText(replace, place, next)} })(${value})`;
  };
  const { target } = replace;
  const found = findArrayIndexPlace(target);
  if (found !== undefined) {
    const object = emitExpression(found.object);
    const index = emitExpression(found.index);
    return indexBoundsCheck(object, index, {
      evaluated: value,
      access: (element) => store(found.rebuild(element)),
    });
  }
  if (target.kind !== "FieldAccessExpression") {
    return store(emitExpression(target));
  }
  const object = emitExpression(target.object);
  const held = unusedName("_object", value);
  const field = `${held}.${target.field}`;
  return `((${held}) => ${store(field)})(${object})`;
}

function emitDisposeCall(statement: DisposeCallStatement): string {
  return `${statement.target}[Symbol.dispose]();`;
}

// eslint-disable-next-line complexity -- Routing function over the full union
function emitStatement(statement: Statement): string {
  switch (statement.kind) {
    case "LetStatement":
      return emitLet(statement);
    case "BlockStatement":
      return emitBlockStatement(statement);
    case "IfStatement":
      return emitIfStatement(statement);
    case "SwitchStatement":
      return emitSwitchStatement(statement);
    case "ReturnStatement":
      return emitReturn(statement);
    case "ThrowStatement":
      return emitThrowStatement(statement);
    case "DisposeCallStatement":
      return emitDisposeCall(statement);
    case "Function":
      return emitFunction(statement);
    case "FunctionSignature":
      return "";
    case "BooleanLiteral":
    case "StringLiteral":
    case "NumberLiteral":
    case "PathExpression":
    case "CallExpression":
    case "BinaryExpression":
    case "UnaryExpression":
    case "AssignExpression":
    case "FieldAccessExpression":
    case "Identifier":
    case "MethodCallExpression":
    case "ArrowFunctionExpression":
    case "IndexExpression":
    case "TupleExpression":
    case "ArrayExpression":
    case "ArrayRepeatExpression":
    case "ArraySliceViewExpression":
    case "ArraySliceCellExpression":
    case "DisposableOrNullExpression":
    case "HeldTemporaryExpression":
    case "TemporaryScopeExpression":
    case "TemporaryStackExpression":
    case "ValueCellExpression":
    case "DropGuardExpression":
    case "ClearFlagsExpression":
    case "ReplaceExpression":
    case "RangeExpression":
    case "StructExpression":
    case "RefCellExpression":
    case "DynBoxExpression":
      // Everything left in the union is an expression, emitted as an
      // expression statement.
      return `${emitExpression(statement)};`;
    default:
      return assertNever(
        statement,
        `Unexpected statement: ${JSON.stringify(statement)}`,
      );
  }
}

interface EmittedPart {
  readonly text: string;
  /**
   * Offsets relative to this part's own start (0-based), shifted to
   * absolute by `generate`.
   */
  readonly mappings: readonly SourceMapMapping[];
}

/**
 * Emits a function declaration along with source-map mappings for itself
 * and its direct top-level `let` bindings / their binary-expression
 * initializers. Finer mappings (let bindings, binary expressions) are
 * pushed before the coarse whole-function mapping so a first-match lookup
 * prefers the tightest covering entry.
 */
function emitFunctionPart(decl: FunctionDef): EmittedPart {
  const bodyEntries = decl.body
    .map((stmt) => ({ stmt, text: emitStatement(stmt) }))
    .filter((entry) => entry.text.length > 0);
  const bodyStr =
    bodyEntries.length === 0
      ? "{}"
      : `{\n${bodyEntries.map((e) => indent(e.text)).join("\n")}\n}`;
  const keyword = isSome(decl.scope) ? "export function" : "function";
  const params = decl.params.map((p) => p.name).join(", ");
  const header = `${keyword} ${decl.name}(${params}) `;
  const text = `${header}${bodyStr}`;

  const mappings: SourceMapMapping[] = [];
  // past the header and the body's opening "{\n"
  let cursor = header.length + 2;
  for (const entry of bodyEntries) {
    const line = indent(entry.text);
    if (entry.stmt.kind === "LetStatement") {
      mappings.push({
        generatedStart: cursor,
        generatedEnd: cursor + line.length,
        sourceStart: entry.stmt.span.start,
        sourceEnd: entry.stmt.span.end,
      });
      const value = entry.stmt.value;
      if (isSome(value) && value.value.kind === "BinaryExpression") {
        const binExpr = value.value;
        // `entry.text` is always exactly `${prefix}${exprText};` (see
        // emitLet), so the expression's offset is just the prefix's own
        // length; no need to search for it.
        const prefix = `${letKeyword(entry.stmt)} ${entry.stmt.name} = `;
        const exprStart = cursor + 2 + prefix.length;
        mappings.push({
          generatedStart: exprStart,
          generatedEnd: exprStart + emitExpression(binExpr).length,
          sourceStart: binExpr.span.start,
          sourceEnd: binExpr.span.end,
        });
      }
    } else if (
      (entry.stmt.kind === "AssignExpression" ||
        entry.stmt.kind === "ReplaceExpression") &&
      isSome(entry.stmt.span)
    ) {
      mappings.push({
        generatedStart: cursor,
        generatedEnd: cursor + line.length,
        sourceStart: entry.stmt.span.value.start,
        sourceEnd: entry.stmt.span.value.end,
      });
    }
    cursor += line.length + 1; // + the "\n" following this line
  }
  mappings.push({
    generatedStart: 0,
    generatedEnd: text.length,
    sourceStart: decl.span.start,
    sourceEnd: decl.span.end,
  });

  return { text, mappings };
}

function emitFunction(decl: FunctionDef): string {
  return emitFunctionPart(decl).text;
}

/**
 * A `static` lowers to a module-private backing variable plus an accessor
 * function of its own name that lazily initializes it on first call
 * (`??=` short-circuits after the first real assignment) - avoids the
 * ES-module init-order/circular-import hazard a plain top-level `const`
 * would have (spec 0008). Every reference site is already a `CallExpression`
 * targeting this same name (see `semantics/types/validate.ts`'s
 * `analyzeStaticReference`), so no other codegen path needs to know about
 * statics at all.
 */
function emitStaticPart(decl: StaticDecl): EmittedPart {
  const text = `let ${decl.backingName};\nlet ${decl.initFlagName} = false;\nfunction ${decl.name}() {\n  if (!${decl.initFlagName}) {\n    ${decl.initFlagName} = true;\n    ${decl.backingName} = ${emitExpression(decl.init)};\n  }\n  return ${decl.backingName};\n}`;
  return {
    text,
    mappings: [
      {
        generatedStart: 0,
        generatedEnd: text.length,
        sourceStart: decl.span.start,
        sourceEnd: decl.span.end,
      },
    ],
  };
}

/**
 * A `pub const`'s exported JS value - see `jsim/ast.ts`'s `ConstDecl` doc
 * comment for why this exists (a plain-JS consumer needs a real binding,
 * unlike an in-Hedge reference site, which is already inlined).
 */
function emitWitnessObjectDecl(decl: WitnessObjectDecl): string {
  const direct = [
    ...(isSome(decl.typeTag)
      ? [
          `${decl.typeTag.value.field}: ${JSON.stringify(decl.typeTag.value.value)}`,
        ]
      : []),
    ...decl.directSlots.map((s) => `${s.method}: ${s.value}`),
  ];
  if (decl.closureSlots.length === 0) {
    return `const ${decl.name} = {${direct.join(", ")}};`;
  }
  const closures = decl.closureSlots.map((s) => {
    const extra = s.extraArgs.map((arg) => `, ${arg}`).join("");
    if (s.ownWitnessParamCount === 0) {
      return `w.${s.method} = (self, ...args) => ${s.value}(self, ...args${extra});`;
    }
    // `Math.max(0, ...)` guards a call site where `methodCallWitnessArgs`
    // resolved fewer than `n` witnesses (an unresolved bound is dropped, not
    // padded - see `recordMethodCallWitnesses`'s own doc comment): without
    // it, a negative `slice` start would silently pull real explicit
    // arguments into the "own witness" tail instead of just leaving the
    // callee's own extra witness parameter `undefined`.
    const n = s.ownWitnessParamCount;
    return `w.${s.method} = (self, ...args) => { const _n = Math.max(0, args.length - ${n}); return ${s.value}(self, ...args.slice(0, _n)${extra}, ...args.slice(_n)); };`;
  });
  return `const ${decl.name} = (() => { const w = {${direct.join(", ")}}; ${closures.join(" ")} return w; })();`;
}

function emitConstPart(decl: ConstDecl): EmittedPart {
  const text = `export const ${decl.name} = ${emitExpression(decl.value)};`;
  return {
    text,
    mappings: [
      {
        generatedStart: 0,
        generatedEnd: text.length,
        sourceStart: decl.span.start,
        sourceEnd: decl.span.end,
      },
    ],
  };
}

// eslint-disable-next-line complexity -- Routing function over the full union
function emitItem(item: Item): string {
  switch (item.kind) {
    case "Function":
      return emitFunction(item);
    case "FunctionSignature":
      return "";
    case "StaticDecl":
      return emitStaticPart(item).text;
    case "ConstDecl":
      return emitConstPart(item).text;
    case "WitnessObjectDecl":
      return emitWitnessObjectDecl(item);
    case "LetStatement":
      return emitLet(item);
    case "BlockStatement":
      return emitBlockStatement(item);
    case "IfStatement":
      return emitIfStatement(item);
    case "SwitchStatement":
      // Never actually a top-level Item - handled only for exhaustiveness.
      return emitSwitchStatement(item);
    case "ReturnStatement":
      return emitReturn(item);
    case "ThrowStatement":
      return emitThrowStatement(item);
    case "DisposeCallStatement":
      return emitDisposeCall(item);
    case "EnumDecl":
      // Purely structural at runtime - only `emitDtsItem` renders anything
      // for this kind.
      return "";
    case "BooleanLiteral":
    case "StringLiteral":
    case "NumberLiteral":
    case "PathExpression":
    case "CallExpression":
    case "BinaryExpression":
    case "UnaryExpression":
    case "AssignExpression":
    case "FieldAccessExpression":
    case "Identifier":
    case "MethodCallExpression":
    case "ArrowFunctionExpression":
    case "IndexExpression":
    case "TupleExpression":
    case "ArrayExpression":
    case "ArrayRepeatExpression":
    case "ArraySliceViewExpression":
    case "ArraySliceCellExpression":
    case "DisposableOrNullExpression":
    case "HeldTemporaryExpression":
    case "TemporaryScopeExpression":
    case "TemporaryStackExpression":
    case "ValueCellExpression":
    case "DropGuardExpression":
    case "ClearFlagsExpression":
    case "ReplaceExpression":
    case "RangeExpression":
    case "StructExpression":
    case "RefCellExpression":
    case "DynBoxExpression":
      // Everything left in the union is an expression, emitted as an
      // expression statement.
      return `${emitExpression(item)};`;
    default:
      return assertNever(item, `Unexpected item: ${JSON.stringify(item)}`);
  }
}

function emitDtsFunction(
  decl: FunctionDef,
  scope: "public" | "package",
): string {
  const params = decl.params
    .filter((p) => p.synthetic !== true)
    .map((p) => `${p.name}: ${isSome(p.type) ? p.type.value.value : "unknown"}`)
    .join(", ");
  const returnType = isSome(decl.returnType)
    ? decl.returnType.value.value
    : "void";
  const declaration = `export declare function ${decl.name}(${params}): ${returnType};`;
  const parts: string[] = [];
  if (scope === "package") {
    const text = isSome(decl.docComment)
      ? `@internal\n${decl.docComment.value.text}`
      : "@internal";
    parts.push(emitDocComment({ kind: "DocComment", text }));
  } else if (isSome(decl.docComment)) {
    parts.push(emitDocComment(decl.docComment.value));
  }
  parts.push(declaration);
  return parts.join("\n");
}

function emitDtsEnumVariant(variant: EnumDeclVariant): string {
  const tag = JSON.stringify(variant.tag);
  switch (variant.kind) {
    case "UnitVariant":
      return `{ tag: ${tag} }`;
    case "TupleVariant":
      return `{ tag: ${tag}; data: [${variant.dataTypes.join(", ")}] }`;
    case "StructVariant": {
      const variantDataFields = variant.dataFields
        .map((f) => `${f.name}: ${f.type}`)
        .join("; ");
      return `{ tag: ${tag}; data: { ${variantDataFields} } }`;
    }
    default:
      return assertNever(
        variant,
        `Unexpected enum variant: ${JSON.stringify(variant)}`,
      );
  }
}

/**
 * Always emitted regardless of the enum's own `pub`-ness, unlike const/fn -
 * a `pub` function's signature can reference a non-pub enum, which needs a
 * nameable `.d.ts` type regardless. Gating on `pub` would need a
 * reachability analysis this doesn't build.
 */
function emitDtsEnum(item: EnumDecl): string {
  const variants = item.variants.map(emitDtsEnumVariant);
  return `export type ${item.name} =\n  | ${variants.join("\n  | ")};`;
}

function emitDtsItem(item: Item): string | null {
  if (item.kind === "ConstDecl") {
    return isSome(item.type)
      ? `export declare const ${item.name}: ${item.type.value.value};`
      : null;
  }
  if (item.kind === "EnumDecl") return emitDtsEnum(item);
  if (item.kind !== "Function" || !isSome(item.scope)) {
    return null;
  }
  return emitDtsFunction(item, item.scope.value);
}

function hasMain(program: Program): boolean {
  return program.items.some(
    (item: Item): boolean => item.kind === "Function" && item.name === "main",
  );
}

function emitItemParts(program: Program): EmittedPart[] {
  const parts: EmittedPart[] = [];
  for (const item of program.items) {
    if (item.kind === "Function") {
      const part = emitFunctionPart(item);
      if (part.text.length > 0) parts.push(part);
      continue;
    }
    if (item.kind === "StaticDecl") {
      parts.push(emitStaticPart(item));
      continue;
    }
    if (item.kind === "ConstDecl") {
      parts.push(emitConstPart(item));
      continue;
    }
    const emitted = emitItem(item);
    if (emitted.length > 0) parts.push({ text: emitted, mappings: [] });
  }
  return parts;
}

function mainEntryPointParts(
  program: Program,
): readonly [shebang: EmittedPart, mainCall: EmittedPart] {
  const mainDecl = program.items.find(
    (item): item is FunctionDef =>
      item.kind === "Function" && item.name === "main",
  );
  const mainCallText = "main();";
  return [
    { text: "#!/usr/bin/env node", mappings: [] },
    {
      text: mainCallText,
      mappings: mainDecl
        ? [
            {
              generatedStart: 0,
              generatedEnd: mainCallText.length,
              sourceStart: mainDecl.span.start,
              sourceEnd: mainDecl.span.end,
            },
          ]
        : [],
    },
  ];
}

/**
 * Shifts each part's mappings (relative to its own start) to absolute
 * offsets in the final `"\n\n"`-joined text.
 */
function absoluteMappings(parts: readonly EmittedPart[]): SourceMapMapping[] {
  const mappings: SourceMapMapping[] = [];
  let offset = 0;
  for (const part of parts) {
    for (const mapping of part.mappings) {
      mappings.push({
        generatedStart: offset + mapping.generatedStart,
        generatedEnd: offset + mapping.generatedEnd,
        sourceStart: mapping.sourceStart,
        sourceEnd: mapping.sourceEnd,
      });
    }
    offset += part.text.length + 2; // "\n\n" separator between parts
  }
  return mappings;
}

/**
 * Generate JavaScript and a TypeScript declaration from a JSIM program.
 * Slice-1 subset: a `fn main` is invoked as the entry point, and the `.d.ts`
 * is empty until `export "js"` items exist (slice 9).
 */
export function generate(program: Program): Code {
  const parts = emitItemParts(program);

  // The helper call itself (`__hedgeDisposeArray(`) only ever appears in
  // emitted text when this pass's own ArrayExpression/ArrayRepeatExpression
  // cases produced it - checking the generated text directly, rather than
  // threading a "did this program construct an array" flag through every
  // recursive emit* function, keeps the helper's own presence a pure
  // function of what actually got emitted.
  if (
    parts.some((part) => part.text.includes(`${ARRAY_DISPOSE_HELPER_NAME}(`))
  ) {
    parts.unshift({ text: ARRAY_DISPOSE_HELPER, mappings: [] });
  }

  if (
    parts.some((part) => part.text.includes(`${ARRAY_SLICE_VIEW_HELPER_NAME}(`))
  ) {
    parts.unshift({ text: ARRAY_SLICE_VIEW_HELPER, mappings: [] });
  }

  if (
    parts.some((part) =>
      part.text.includes(`${DISPOSABLE_OR_NULL_HELPER_NAME}(`),
    )
  ) {
    parts.unshift({ text: DISPOSABLE_OR_NULL_HELPER, mappings: [] });
  }

  if (hasMain(program)) {
    const [shebang, mainCall] = mainEntryPointParts(program);
    parts.unshift(shebang);
    parts.push(mainCall);
  }

  const mappings = absoluteMappings(parts);

  const dtsParts: string[] = [];
  if (isSome(program.docComment)) {
    dtsParts.push(emitDocComment(program.docComment.value, true));
  }
  for (const item of program.items) {
    const dts = emitDtsItem(item);
    if (dts !== null) {
      dtsParts.push(dts);
    }
  }

  return {
    javascript: parts.length
      ? some(`${parts.map((p) => p.text).join("\n\n")}\n`)
      : none(),
    typedef: dtsParts.length ? some(`${dtsParts.join("\n\n")}\n`) : none(),
    sourceMap: { version: 3, mappings },
  };
}
