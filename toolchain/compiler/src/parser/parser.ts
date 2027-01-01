import { type Diagnostic, warningDiagnostic } from "../diagnostics/index.js";
import type { Token } from "../lexer/token.js";
import type { Span } from "../span.js";
import { isSome, none, some, type Option } from "../option.js";
import { isErr } from "../result.js";
import type { Item, Program } from "./ast.js";
import { collectInnerAttributes } from "./attribute.js";
import { parseItem } from "./item.js";
import { elideLifetimes } from "./lifetime-elision.js";
import { kindAt, skipToItemStartKeyword, tokenAt } from "./parse-utils.js";

/**
 * @returns the token index of a missing `fn`/`struct` name - the one
 * top-level failure this ticket recovers from - or `undefined` for any other
 * failure. Detected structurally, not by message content or by `itemStart`:
 * a `fn`/`struct`'s very first step after the keyword is always parsing its
 * name, so a failure whose span starts exactly one token after an `fn`/
 * `struct` keyword can only be that step, regardless of what prefixes the
 * keyword (`pub`, attributes, ...). Anchoring on the error's own span rather
 * than `itemStart` matters: `itemStart` points at the item's leading token
 * (e.g. `pub`), which is *not* where the name lives once a visibility prefix
 * is present - `tokens[itemStart + 1]` would then be `fn` itself, not the
 * name, and a `pub`-prefixed missing name would never be recognized.
 * Anything else (a bad param/field/type/pattern deeper in the declaration, a
 * missing brace, a disallowed `pub` combination, ...) keeps failing fast
 * exactly as before - retrofitting recovery onto those would silently
 * swallow diagnostics the rest of the suite pins as hard failures (see e.g.
 * the reference-type, generic-type, and `mut`-as-name guardrails).
 */
function missingItemNameIndex(
  tokens: readonly Token[],
  errorSpan: Option<Span>,
  from: number,
): number | undefined {
  if (!isSome(errorSpan)) {
    return undefined;
  }
  const badNameIdx = tokens.findIndex(
    (tok, index) => index >= from && tok.span.start === errorSpan.value.start,
  );
  const before = tokens[badNameIdx - 1];
  const isFnOrStruct =
    before?.kind === "keyword" &&
    (before.text === "fn" || before.text === "struct");
  return isFnOrStruct ? badNameIdx : undefined;
}

/** Where parsing picks up after an item that failed with `errorSpan`, or
 * `undefined` if it cannot. */
function resumeAfterFailedItem(
  tokens: readonly Token[],
  errorSpan: Option<Span>,
  from: number,
): number | undefined {
  const badNameIdx = missingItemNameIndex(tokens, errorSpan, from);
  if (badNameIdx === undefined) {
    return undefined;
  }
  // Skip past the bad name token before scanning for the next item -
  // otherwise a keyword reused as the bad name (`fn enum() {}`, or
  // `pub fn enum() {}`) would have it immediately re-matched as a fresh
  // item's start, since it's itself an `ITEM_START_KEYWORDS` member.
  const next = skipToItemStartKeyword(tokens, badNameIdx + 1);
  // No further item to resync to: matches the existing convention (see
  // `skipUnsupportedTopLevelItem`'s own EOF case) that a synchronization
  // scan finding nothing before EOF is a hard failure, not a recovered
  // empty program.
  return kindAt(tokens, next) === "eof" ? undefined : next;
}

function warnIfNeverAssignable(
  tokens: readonly Token[],
  item: Item,
  diagnostics: Diagnostic[],
): void {
  if (
    item.kind !== "LetStatement" ||
    item.pattern.kind !== "BindingPattern" ||
    item.pattern.mutable ||
    isSome(item.initializer)
  ) {
    return;
  }
  const token = tokens[item.tokenId];
  diagnostics.push(
    warningDiagnostic(
      { kind: "ParseImmutableBindingNeverUsed" },
      token !== undefined ? some(token.span) : none(),
    ),
  );
}

/** The items from `start` to the `eof` that ends the module beginning at
 * `from`, or `none()` if they cannot be parsed. */
function parseItems(
  tokens: readonly Token[],
  diagnostics: Diagnostic[],
  from: number,
  start: number,
): Option<Item[]> {
  const items: Item[] = [];
  let cursor = start;
  for (;;) {
    const peekResult = tokenAt(tokens, cursor);
    if (isErr(peekResult)) {
      diagnostics.push(peekResult.error);
      return none();
    }
    if (peekResult.value.kind === "eof") {
      return some(items);
    }
    // A lone `;` carries no semantic content. Skip it silently rather
    // than falling through to expression parsing, which would produce
    // a confusing secondary "Expected an expression" error and abort
    // the whole parse.
    if (peekResult.value.kind === "semi") {
      cursor += 1;
      continue;
    }
    const itemResult = parseItem(tokens, diagnostics, cursor);
    if (isErr(itemResult)) {
      diagnostics.push(itemResult.error);
      const next = resumeAfterFailedItem(tokens, itemResult.error.span, from);
      if (next === undefined) {
        return none();
      }
      cursor = next;
      continue;
    }
    cursor = itemResult.value.next;
    const node = itemResult.value.node;
    if (isSome(node)) {
      items.push(node.value);
      warnIfNeverAssignable(tokens, node.value, diagnostics);
    }
  }
}

/**
 * Parse a token stream into a {@link Program}.
 *
 * Current slice support:
 *
 * - Function declarations
 * - Let statements
 * - Blocks
 * - Path expressions
 * - Call expressions
 * - Reference expressions
 * - String literals
 * - Integer literals
 *
 * The parser is intentionally implemented as a small recursive-descent parser
 * that grows incrementally toward the complete grammar defined in
 * `specification/0025-grammar.md`.
 *
 */
export interface ParseResult {
  readonly program: Option<Program>;
  readonly diagnostics: readonly Diagnostic[];
}

export function parse(tokens: readonly Token[], from: number = 0): ParseResult {
  const diagnostics: Diagnostic[] = [];

  // Program-level inner attributes (#![...]) apply to the module itself.
  const innerResult = collectInnerAttributes(tokens, from);
  if (isErr(innerResult)) {
    diagnostics.push(innerResult.error);
    return { program: none(), diagnostics };
  }
  const { attributes, next } = innerResult.value;

  const items = parseItems(tokens, diagnostics, from, next);
  if (!isSome(items)) {
    return { program: none(), diagnostics };
  }
  const program = elideLifetimes(
    { kind: "Program", items: items.value, attributes },
    tokens,
    diagnostics,
  );
  return { program: some(program), diagnostics };
}
