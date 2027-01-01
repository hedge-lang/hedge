import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { execFileSync } from "node:child_process";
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
  vi.restoreAllMocks();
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

  it("ignores what is under src/ but is not a .hedge file", async (): Promise<void> => {
    const root = await writePackage({
      "src/main.hedge": "fn main() {}",
      "src/notes.md": "not Hedge",
      "src/old.hed": "not Hedge",
      "src/drafts/read-me.txt": "not Hedge",
    });

    await expect(build(root)).resolves.toBe(0);
  });

  it("skips the hidden files and folders under src/", async (): Promise<void> => {
    const root = await writePackage({
      "src/main.hedge": "fn main() {}",
      "src/.draft.hedge": "not Hedge",
      "src/.cache/old.hedge": "not Hedge",
    });

    await expect(build(root)).resolves.toBe(0);
  });

  it.each(["notes", "gone.hedge", ".#main.hedge"])(
    "builds past a link named %s that points nowhere",
    async (name): Promise<void> => {
      const root = await writePackage({ "src/main.hedge": "fn main() {}" });
      await symlink(join(root, "nowhere"), join(root, "src", name), "junction");

      await expect(build(root)).resolves.toBe(0);
    },
  );

  it("builds past a link that runs through a file", async (): Promise<void> => {
    const root = await writePackage({
      "src/main.hedge": "fn main() {}",
      "notes.txt": "",
    });
    const through = join(root, "notes.txt", "child");
    await symlink(through, join(root, "src/gone.hedge"), "junction");

    await expect(build(root)).resolves.toBe(0);
  });

  // Windows has no named pipes in the file system.
  it.runIf(process.platform !== "win32")(
    "does not read a named pipe called .hedge",
    async (): Promise<void> => {
      const root = await writePackage({ "src/main.hedge": "fn main() {}" });
      execFileSync("mkfifo", [join(root, "src/pipe.hedge")]);

      await expect(build(root)).resolves.toBe(0);
    },
  );

  it.each([
    { target: "itself", link: "src/me", at: "src/me" },
    { target: "its own folder", link: "src/again", at: "src" },
    { target: "the package root", link: "src/up", at: "" },
  ])("builds past a link to $target", async ({ link, at }): Promise<void> => {
    const root = await writePackage({ "src/main.hedge": "fn main() {}" });
    await symlink(join(root, at), join(root, link), "junction");

    await expect(build(root)).resolves.toBe(0);
  });

  it("builds past a link above a package folder whose name starts with two dots", async (): Promise<void> => {
    const outer = await writePackage({
      "..pkg/src/main.hedge": "fn main() {}",
      "stray.hedge": "fn helper() {}",
    });
    const root = join(outer, "..pkg");
    await symlink(outer, join(root, "src/up"), "junction");

    await expect(build(root)).resolves.toBe(0);
  });

  it("reads the modules of a linked folder", async (): Promise<void> => {
    const root = await writePackage({
      "src/main.hedge": "fn main() {}",
      "shared/utils.hedge": "fn helper() { missing(); }",
    });
    await symlink(join(root, "shared"), join(root, "src/shared"), "junction");
    const written = vi.spyOn(stderr, "write").mockReturnValue(true);

    const exitCode = await build(root);

    expect(exitCode).toBe(1);
    expect(written.mock.calls).toEqual([
      [
        `${join(root, "src", "shared", "utils.hedge")}: error[HEDGE-NAME-001]: Cannot find name "missing" in this scope.\n`,
      ],
    ]);
  });

  it.each([
    { lacking: "src/main.hedge", name: "src/net.hedge" },
    { lacking: "src/ directory", name: "main.hedge" },
    { lacking: "directory at src, only a file", name: "src" },
  ])("rejects a package with no $lacking", async ({ name }): Promise<void> => {
    const root = await writePackage({ [name]: "fn connect() {}" });
    const written = vi.spyOn(stderr, "write").mockReturnValue(true);

    const exitCode = await build(root);

    expect(exitCode).toBe(1);
    expect(written.mock.calls).toEqual([
      ["error[HEDGE-PACKAGE-001]: a package needs a `src/main.hedge` file\n"],
    ]);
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
  });
});

describe("build", (): void => {
  it("fails to open a file that does not exist", async (): Promise<void> => {
    await expect(build(join(dir, "nope.hedge"))).rejects.toThrow(
      /^ENOENT: no such file or directory, open /u,
    );
  });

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
