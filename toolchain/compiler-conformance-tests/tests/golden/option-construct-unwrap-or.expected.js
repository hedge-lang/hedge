#!/usr/bin/env node

function __hedgeDisposableOrNull(value) {
  return value != null && typeof value[Symbol.dispose] === "function" ? value : null;
}

function __hedgeDisposeArray(arr) {
  arr[Symbol.dispose] = function () {
    for (const el of arr) {
      if (el != null && typeof el[Symbol.dispose] === "function") {
        el[Symbol.dispose]();
      }
    }
  };
  return arr;
}

function Option$unwrap_or(self, default$1) {
  using self$1 = self;
  let dropFlag_default = true;
  using dropGuard_default = ({ [Symbol.dispose]() { if (dropFlag_default) __hedgeDisposableOrNull(default$1)?.[Symbol.dispose](); } });
  return (() => {
    const matchScrutinee = self$1;
    switch (matchScrutinee.tag) {
      case "Some": {
        const x = matchScrutinee.data[0];
        matchScrutinee.data[0] = void 0;
        return x;
      }
      case "None": {
        return (dropFlag_default = false, default$1);
      }
      default: {
        throw new Error("unreachable");
      }
    }
  })();
}

function main() {
  const some = ({tag: "Some", data: __hedgeDisposeArray([7]), [Symbol.dispose]() { using _d0 = this.data; }});
  const none = ({tag: "None", [Symbol.dispose]() {}});
  print(Option$unwrap_or(some, 0));
  print(Option$unwrap_or(none, 9));
}

main();
