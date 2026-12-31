import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HARD_KEYWORDS } from "../toolchain/compiler/src/lexer/keywords.js";

const GRAMMAR_URL = new URL(
  "../editors/hedge/syntaxes/hedge.tmLanguage.json",
  import.meta.url,
);

function property(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  return Object.entries(value).find(([name]) => name === key)?.[1];
}

/** The words of every `(?:a|b)` group under the grammar's `keywords` entry. */
function grammarKeywords(): string[] {
  const grammar: unknown = JSON.parse(readFileSync(GRAMMAR_URL, "utf8"));
  const patterns = property(
    property(property(grammar, "repository"), "keywords"),
    "patterns",
  );
  if (!Array.isArray(patterns)) return [];
  return patterns.flatMap((pattern: unknown) => {
    const match = property(pattern, "match");
    if (typeof match !== "string") return [];
    return /\(\?:([A-Za-z|]+)\)/.exec(match)?.[1]?.split("|") ?? [];
  });
}

describe("TextMate grammar", () => {
  it("lists exactly the hard keywords the lexer recognizes", () => {
    expect(grammarKeywords().sort()).toEqual([...HARD_KEYWORDS].sort());
  });
});
