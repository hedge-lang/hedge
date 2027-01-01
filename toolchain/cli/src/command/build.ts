#!/usr/bin/env node
import type { Stats } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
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
  const target = await targetOf(path);
  if (target?.isDirectory()) return buildPackage(path, options);
  const result = compile(await readFile(path, "utf8"), options);
  report([renderDiagnostics(result.diagnostics)]);
  return emit(result.code, path, path.replace(/\.hed(ge)?$/u, ""));
}

async function buildPackage(
  root: string,
  options: CompileOptions,
): Promise<number> {
  const src = join(root, "src");
  const result = compilePackage(await sourcesIn(src, "", []), options);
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
 * Hidden entries are not part of a package, and neither is a link that leads
 * nowhere or back into a folder being read. A package with no `src/` directory
 * has none. `above` holds the real paths of the folders being read. */
async function sourcesIn(
  src: string,
  folder: string,
  above: readonly string[],
): Promise<SourceFile[]> {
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
      const reading = [...above, await realpath(join(src, folder))];
      const entered = await realpath(join(src, path));
      if (reading.some((each) => contains(entered, each))) continue;
      found.push(...(await sourcesIn(src, path, reading)));
      // Reading a named pipe or a device may never finish.
    } else if (name.endsWith(".hedge") && target.isFile()) {
      found.push({ path, source: await readFile(join(src, path), "utf8") });
    }
  }
  return found;
}

/** What is at `path`, following links, if they lead to anything. */
async function targetOf(path: string): Promise<Stats | undefined> {
  try {
    return await stat(path);
  } catch (error: unknown) {
    const nowhere = ["ENOENT", "ENOTDIR", "ELOOP"];
    if (nowhere.some((code) => hasCode(error, code))) return undefined;
    throw error;
  }
}

/** Whether `path` is `folder` or is somewhere under it. */
function contains(folder: string, path: string): boolean {
  const inside = relative(folder, path);
  const leaves = inside === ".." || inside.startsWith(`..${sep}`);
  return !leaves && !isAbsolute(inside);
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
