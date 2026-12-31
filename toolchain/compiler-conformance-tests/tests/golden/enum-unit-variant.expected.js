#!/usr/bin/env node

function main() {
  const m = ({tag: "Quit", [Symbol.dispose]() {}});
  print("constructed");
}

main();
