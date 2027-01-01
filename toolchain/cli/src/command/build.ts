#!/usr/bin/env node
import type { Stats } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stderr, stdout } from "node:process";

import {
  compile,
  compilePackage,
  isSome,
  type CompileOptions,
  type CompileResult,
  type SourceFile,
} from "@hedge-lang/compiler";

import { renderDiagnostics, renderFileDiagnostics } from "../util/render.js";

/** Builds the package rooted at `path` if it is a directory, and otherwise
 * the single file it names. */
export async function build(
  path: string,
  options: CompileOptions = {},
): Promise<number> {
  if ((await stat(path)).isDirectory()) return buildPackage(path, options);
  const result = compile(await readFile(path, "utf8"), options);
  report([renderDiagnostics(result.diagnostics)]);
  return emit(result.code, path, path.replace(/\.hed(ge)?$/u, ""));
}

async function buildPackage(
  root: string,
  options: CompileOptions,
): Promise<number> {
  const src = join(root, "src");
  const result = compilePackage(await sourcesIn(src, ""), options);
  report([
    renderDiagnostics(result.diagnostics),
    ...result.files.flatMap((file) =>
      renderFileDiagnostics(join(src, file.path), file.diagnostics),
    ),
  ]);
  const dist = join(root, "dist");
  if (isSome(result.code)) await mkdir(dist, { recursive: true });
  return emit(result.code, join(src, "main.hedge"), join(dist, "main"));
}

function report(rendered: readonly string[]): void {
  const lines = rendered.filter((each) => each !== "");
  if (lines.length > 0) stderr.write(`${lines.join("\n")}\n`);
}

/** The source files in `src/<folder>` and below, in the order of their paths.
 * Hidden entries are not part of a package, and neither is a link that points
 * nowhere. A package with no `src/` directory has none. */
async function sourcesIn(src: string, folder: string): Promise<SourceFile[]> {
  const entries = await readdir(join(src, folder), {
    withFileTypes: true,
  }).catch((error: unknown) => {
    const noSrc = hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR");
    if (folder === "" && noSrc) return [];
    throw error;
  });
  const names = entries.map((entry) => entry.name).sort();
  const found: SourceFile[] = [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const path = joined(folder, name);
    const target = await targetOf(join(src, path));
    if (target === undefined) continue;
    if (target.isDirectory()) {
      found.push(...(await sourcesIn(src, path)));
    } else if (name.endsWith(".hedge")) {
      found.push({ path, source: await readFile(join(src, path), "utf8") });
    }
  }
  return found;
}

/** What is at `path`, following links, if anything is. */
async function targetOf(path: string): Promise<Stats | undefined> {
  return stat(path).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  });
}

function joined(folder: string, name: string): string {
  if (folder === "") return name;
  return `${folder}/${name}`;
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Writes what was generated beside `base`, if anything was. */
async function emit(
  codeOption: CompileResult["code"],
  source: string,
  base: string,
): Promise<number> {
  if (!isSome(codeOption)) {
    return 1;
  }
  const code = codeOption.value;
  if (isSome(code.javascript)) {
    await writeFile(`${base}.js`, code.javascript.value, "utf8");
    stdout.write(`Compiled ${source} -> ${base}.js\n`);
  }
  if (isSome(code.typedef)) {
    await writeFile(`${base}.d.ts`, code.typedef.value, "utf8");
    stdout.write(`Compiled ${source} -> ${base}.d.ts\n`);
  }
  return 0;
}
