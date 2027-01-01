/**
 * @module
 *
 * Compiling the files of a package. The caller reads them; nothing here touches
 * a file system.
 */

import type { Code } from "./codegen/output.js";
import { errorDiagnostic, type Diagnostic } from "./diagnostics/index.js";
import { compileModules, type CompileOptions } from "./driver.js";
import { tokenize } from "./lexer/lexer.js";
import { isSome, none, type Option } from "./option.js";

export interface SourceFile {
  /** Where the file is under `src/`, with `/` between the names. */
  readonly path: string;
  readonly source: string;
}

export interface FileDiagnostics {
  readonly path: string;
  readonly diagnostics: readonly Diagnostic[];
}

export interface PackageResult {
  /** What is wrong with the package as a whole. */
  readonly diagnostics: readonly Diagnostic[];
  readonly files: readonly FileDiagnostics[];
  readonly code: Option<Code>;
}

const ROOT_MODULE = "main.hedge";

/** Whether the whole of `name` is one identifier. `_` binds nothing. */
function isModuleName(name: string): boolean {
  const [first] = tokenize(name).tokens;
  // The text of `r#name` is `name`, so the raw spelling does not match.
  return name !== "_" && first?.kind === "ident" && first.text === name;
}

/** What is wrong with the names that `path` gives its module. */
function nameProblems(path: string): readonly Diagnostic[] {
  const names = path.replace(/\.hedge$/u, "").split("/");
  if (names.at(-1) === "index") {
    return [errorDiagnostic({ kind: "PackageReservedFileName" }, none())];
  }
  return names
    .filter((name) => !isModuleName(name))
    .map((name) =>
      errorDiagnostic({ kind: "PackageInvalidModuleName", name }, none()),
    );
}

/** Where `path` sits in the module tree: `net/http.hedge` is `net::http`, and
 * the root module is nowhere below itself. */
function modulePathOf(path: string): readonly string[] {
  if (path === ROOT_MODULE) return [];
  return path.replace(/\.hedge$/, "").split("/");
}

export function compilePackage(
  sources: readonly SourceFile[],
  options: CompileOptions = {},
): PackageResult {
  const modules = sources.map((file) => ({
    ...file,
    modulePath: modulePathOf(file.path),
  }));
  const compiled = compileModules(modules, options).map((result) => {
    const { path } = result.module;
    const problems = nameProblems(path);
    let { code } = result;
    if (problems.length > 0) code = none();
    return { path, diagnostics: [...problems, ...result.diagnostics], code };
  });
  const root = compiled.find((file) => file.path === ROOT_MODULE);
  const files = compiled.map(({ path, diagnostics }) => ({
    path,
    diagnostics,
  }));
  if (root === undefined) {
    const missing = errorDiagnostic({ kind: "PackageMissingRoot" }, none());
    return { diagnostics: [missing], files, code: none() };
  }
  if (!compiled.every((file) => isSome(file.code))) {
    return { diagnostics: [], files, code: none() };
  }
  if (compiled.length === 1) {
    return { diagnostics: [], files, code: root.code };
  }
  const several = errorDiagnostic({ kind: "PackageCannotEmitModules" }, none());
  return { diagnostics: [several], files, code: none() };
}
