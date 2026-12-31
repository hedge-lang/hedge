#!/usr/bin/env node

function Inner$Drop$drop(self) {
  print(self.v.v);
}

function f(paramDestructure) {
  let inner;
  let tag;
  inner = paramDestructure.inner;
  tag = paramDestructure.tag;
  using dropShadow_inner = inner;
  return tag;
}

function main() {
  print(f(({inner: ({v: 5, [Symbol.dispose]() { let _s = this; Inner$Drop$drop({ get v() { return _s; }, set v(nv) { _s = nv; } });  }}), tag: 9, [Symbol.dispose]() { using _d0 = this.inner; }})));
}

main();
