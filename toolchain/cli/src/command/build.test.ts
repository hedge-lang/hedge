import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stderr } from "node:process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { build } from "./build.js";

let dir: string;

beforeEach(async (): Promise<void> => {
  dir = await mkdtemp(join(tmpdir(), "hedge-cli-build-"));
});

afterEach(async (): Promise<void> => {
  await rm(dir, { recursive: true, force: true });
});

async function writeSource(name: string, source: string): Promise<string> {
  const file = join(dir, name);
  await writeFile(file, source, "utf8");
  return file;
}

/** Writes `files`, named from the package root, into the temporary package. */
async function writePackage(
  files: Readonly<Record<string, string>>,
): Promise<string> {
  for (const [name, source] of Object.entries(files)) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), source, "utf8");
  }
  return dir;
}

describe("building a package", (): void => {
  it("compiles a package of only src/main.hedge into dist/", async (): Promise<void> => {
    const root = await writePackage({
      "src/main.hedge": `pub fn answer() -> i32 { 42 } fn main() { print(answer()); }`,
    });

    const exitCode = await build(root);

    expect(exitCode).toBe(0);
    const js = await readFile(join(root, "dist/main.js"), "utf8");
    expect(js).toContain("function main()");
    const typedef = await readFile(join(root, "dist/main.d.ts"), "utf8");
    expect(typedef).toContain("answer");
  });

  it.each([
    { lacking: "src/main.hedge", name: "src/net.hedge" },
    { lacking: "a src/ directory", name: "main.hedge" },
  ])("rejects a package with no $lacking", async ({ name }): Promise<void> => {
    const root = await writePackage({ [name]: "fn connect() {}" });
    const written = vi.spyOn(stderr, "write").mockReturnValue(true);

    const exitCode = await build(root);

    expect(exitCode).toBe(1);
    expect(written.mock.calls).toEqual([
      ["error[HEDGE-PACKAGE-001]: a package needs a `src/main.hedge` file\n"],
    ]);
    written.mockRestore();
  });

  it("reports each file's errors under its path", async (): Promise<void> => {
    const root = await writePackage({
      "src/main.hedge": "fn main() { let x: i32 = true; }",
      "src/net/http.hedge": "fn connect() { missing(); }",
    });
    const written = vi.spyOn(stderr, "write").mockReturnValue(true);

    const exitCode = await build(root);

    expect(exitCode).toBe(1);
    expect(written.mock.calls).toEqual([
      [
        `${join(root, "src", "main.hedge")}: error[HEDGE-TYPE-001]: type mismatch: explicit annotation does not match initializer type\n` +
          `${join(root, "src", "net", "http.hedge")}: error[HEDGE-NAME-001]: Cannot find name "missing" in this scope.\n`,
      ],
    ]);
    written.mockRestore();
  });

  it("writes nothing for a package of more than one file, and says why", async (): Promise<void> => {
    const root = await writePackage({
      "src/main.hedge": "fn main() {}",
      "src/utils.hedge": "fn helper() {}",
    });
    const written = vi.spyOn(stderr, "write").mockReturnValue(true);

    const exitCode = await build(root);

    expect(exitCode).toBe(1);
    expect(written.mock.calls).toEqual([
      [
        "error[HEDGE-UNSUPPORTED-001]: a package of more than one file cannot be compiled to JavaScript yet\n",
      ],
    ]);
    await expect(readdir(root)).resolves.toEqual(["src"]);
    written.mockRestore();
  });
});

describe("build", (): void => {
  it("compiles a file to JS with no options", async (): Promise<void> => {
    const file = await writeSource(
      "main.hedge",
      `
      fn main() {
        let greeting = "Hello, world!";
        print(greeting);
      }
    `,
    );
    const exitCode = await build(file);
    expect(exitCode).toBe(0);
    const js = await readFile(join(dir, "main.js"), "utf8");
    expect(js).toContain("function main()");
  });

  it("accepts warnDropFlags and compiles cleanly, for a program that needs no drop flag", async (): Promise<void> => {
    const file = await writeSource(
      "cond.hedge",
      `
      struct Boxed { value: i32 }
      fn main() {
        let mut cond = true;
        let x = Boxed { value: 1 };
        if cond {
          let y = x;
          print(y.value);
        } else {
          print(0);
        }
      }
    `,
    );
    const exitCode = await build(file, { warnDropFlags: true });
    expect(exitCode).toBe(0);
    const js = await readFile(join(dir, "cond.js"), "utf8");
    expect(js).not.toMatch(/dropFlag/);
  });
});
