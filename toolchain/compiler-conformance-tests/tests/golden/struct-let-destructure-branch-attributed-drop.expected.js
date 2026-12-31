#!/usr/bin/env node

function Item$Drop$drop(self) {
  print(self.v.v);
}

function consume(x) {
  using x$1 = x;
}

function main() {
  const cond = true;
  const p = ({a: ({v: 1, [Symbol.dispose]() { let _s = this; Item$Drop$drop({ get v() { return _s; }, set v(nv) { _s = nv; } });  }}), b: ({v: 2, [Symbol.dispose]() { let _s = this; Item$Drop$drop({ get v() { return _s; }, set v(nv) { _s = nv; } });  }}), [Symbol.dispose]() { using _d0 = this.a; using _d1 = this.b; }});
  const letDestructure = p;
  let a;
  let b;
  a = letDestructure.a;
  b = letDestructure.b;
  let dropFlag_a = true;
  using dropGuard_a = ({ [Symbol.dispose]() { if (dropFlag_a) a[Symbol.dispose](); } });
  using dropShadow_b = b;
  if (cond) { consume((dropFlag_a = false, a)); }
  print(b.v);
}

main();
