# Hedge syntax highlighting

A TextMate grammar for `.hedge` files.

## IntelliJ IDEA

1. Open **Settings > Editor > TextMate Bundles**.
2. Click **+** and select this folder (`editors/hedge`).
3. Apply, then reopen any `.hedge` file.

## Visual Studio Code

Copy or link this folder into `~/.vscode/extensions/`, then restart the editor.

## Changing the grammar

The grammar follows the compiler's lexer in `toolchain/compiler/src/lexer/`. A test in `scripts/textmate-grammar.test.ts` fails when the grammar's keyword list differs from the lexer's.
