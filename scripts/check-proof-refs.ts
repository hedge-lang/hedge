/**
 * CI script: proof-traceability check.
 *
 * For each conformance rule that carries a `proofRefs` field, verify that each
 * theorem name appears in at least one file under `formal/coq/`.
 *
 * Exits 0 when:
 *   - `formal/coq/` does not yet exist (Phase 1 / Phase 2 — proofs not started)
 *   - all proofRefs resolve to a theorem name inside a .v file
 *
 * Exits 1 when a proofRef names a theorem that cannot be found in any .v file.
 *
 * Run: node --experimental-strip-types scripts/check-proof-refs.ts
 */

import { readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseSync } from "oxc-parser";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const COQDIR = join(REPO_ROOT, "formal", "coq");
const CONFORMANCE_INDEX = join(
  REPO_ROOT,
  "toolchain",
  "compiler-conformance-tests",
  "src",
  "conformance-index.ts",
);

// ---------------------------------------------------------------------------
// Parse proofRefs out of conformance-index.ts via oxc-parser. Each
// conformance rule is an object literal with sibling `id` and `proofRefs`
// properties, so scoping the lookup to one object literal's own properties
// (rather than a regex spanning multiple rules) can't cross rule boundaries.
// ---------------------------------------------------------------------------
interface AstNode {
  readonly type?: unknown;
  readonly properties?: unknown;
  readonly elements?: unknown;
  readonly computed?: unknown;
  readonly key?: unknown;
  readonly value?: unknown;
  readonly name?: unknown;
  readonly [field: string]: unknown;
}

function isRecord(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null;
}

function stringLiteral(node: unknown): string | undefined {
  return isRecord(node) &&
    node.type === "Literal" &&
    typeof node.value === "string"
    ? node.value
    : undefined;
}

function findProperty(obj: AstNode, name: string): unknown {
  if (!Array.isArray(obj.properties)) {
    return undefined;
  }
  for (const prop of obj.properties) {
    if (
      isRecord(prop) &&
      prop.type === "Property" &&
      !prop.computed &&
      isRecord(prop.key) &&
      prop.key.type === "Identifier" &&
      prop.key.name === name
    ) {
      return prop.value;
    }
  }
  return undefined;
}

function proofRefsOfRule(
  obj: AstNode,
): readonly [string, string[]] | undefined {
  const id = stringLiteral(findProperty(obj, "id"));
  const refsNode = findProperty(obj, "proofRefs");
  if (id === undefined || !isRecord(refsNode)) {
    return undefined;
  }
  if (
    refsNode.type !== "ArrayExpression" ||
    !Array.isArray(refsNode.elements)
  ) {
    return undefined;
  }
  const refs = refsNode.elements.flatMap((el: unknown) => {
    const text = stringLiteral(el);
    return text === undefined ? [] : [text];
  });
  return refs.length > 0 ? [id, refs] : undefined;
}

export function extractProofRefs(
  source: string,
  fileName: string = "conformance-index.ts",
): Map<string, string[]> {
  const result = new Map<string, string[]>();

  function visit(node: unknown): void {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!isRecord(node)) {
      return;
    }
    if (node.type === "ObjectExpression") {
      const entry = proofRefsOfRule(node);
      if (entry !== undefined) {
        result.set(entry[0], entry[1]);
      }
    }
    Object.values(node).forEach(visit);
  }

  visit(parseSync(fileName, source).program);
  return result;
}

const IDENT_CHAR = /[A-Za-z0-9_']/;

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && IDENT_CHAR.test(ch);
}

// Not \b-based: JS's \b runs on \w, which excludes the apostrophe that Coq
// identifiers can contain.
export function theoremDeclaredIn(theorem: string, text: string): boolean {
  let index = text.indexOf(theorem);
  while (index !== -1) {
    const before = text[index - 1];
    const after = text[index + theorem.length];
    if (!isIdentChar(before) && !isIdentChar(after)) {
      return true;
    }
    index = text.indexOf(theorem, index + 1);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Collect all .v files under formal/coq/ recursively.
// ---------------------------------------------------------------------------
async function collectVFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(".v"))
    .map((e) => join(e.parentPath, e.name));
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  const source = await readFile(CONFORMANCE_INDEX, "utf-8");
  const proofRefsById = extractProofRefs(source);

  if (proofRefsById.size === 0) {
    console.log(
      "check-proof-refs: no proofRefs found in conformance-index.ts — no-op.",
    );
    return;
  }

  if (!existsSync(COQDIR)) {
    console.log(
      "check-proof-refs: formal/coq/ does not exist yet — proof traceability check deferred.",
    );
    console.log(`  Pending proof references (${proofRefsById.size} rule(s)):`);
    for (const [id, refs] of proofRefsById) {
      console.log(`    ${id}: ${refs.join(", ")}`);
    }
    return;
  }

  const vFiles = await collectVFiles(COQDIR);
  const vContents = await Promise.all(
    vFiles.map(async (f) => ({ file: f, text: await readFile(f, "utf-8") })),
  );

  let failures = 0;
  for (const [id, refs] of proofRefsById) {
    for (const theorem of refs) {
      const found = vContents.some(({ text }) =>
        theoremDeclaredIn(theorem, text),
      );
      if (!found) {
        console.error(
          `check-proof-refs: MISSING  rule ${id} references "${theorem}" but it appears in no .v file under formal/coq/`,
        );
        failures++;
      } else {
        console.log(`check-proof-refs: OK       rule ${id} → "${theorem}"`);
      }
    }
  }

  if (failures > 0) {
    console.error(
      `\ncheck-proof-refs: ${failures} unresolved proof reference(s). Add the theorem to the appropriate .v file or remove the proofRef.`,
    );
    process.exitCode = 1;
    return;
  }

  console.log("check-proof-refs: all proof references resolve.");
}

if (process.argv[1] === import.meta.filename) {
  await main();
}
