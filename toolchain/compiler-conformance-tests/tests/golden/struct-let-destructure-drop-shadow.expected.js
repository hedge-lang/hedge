#!/usr/bin/env node

function Inner$Drop$drop(self) {
  print(self.v.v);
}

function main() {
  const o = ({inner: ({v: 5, [Symbol.dispose]() { let _s = this; Inner$Drop$drop({ get v() { return _s; }, set v(nv) { _s = nv; } });  }}), tag: 9, [Symbol.dispose]() { using _d0 = this.inner; }});
  const letDestructure = o;
  let inner;
  let tag;
  inner = letDestructure.inner;
  tag = letDestructure.tag;
  using dropShadow_inner = inner;
  print(tag);
}

main();
