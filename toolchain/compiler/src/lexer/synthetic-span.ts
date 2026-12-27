import type { Token } from "./token.js";

/**
 * Prelude token spans are pushed past any real source offset so the combined
 * stream stays a single non-overlapping span space: `parser.ts`'s
 * missing-item-name recovery locates the offending token by `span.start`
 * alone, and a prelude token sharing an offset with a user token would
 * otherwise misdirect it.
 */
export const SYNTHETIC_SPAN_BASE = 1_000_000_000;

export function isPreludeToken(
  tokens: readonly Token[],
  tokenId: number,
): boolean {
  const token = tokens[tokenId];
  return token !== undefined && token.span.start >= SYNTHETIC_SPAN_BASE;
}
