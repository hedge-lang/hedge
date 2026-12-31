#!/usr/bin/env node

function Item$Drop$drop(self) {
  print(self.v.v);
}

function main() {
  const p = ({a: ({v: 1, [Symbol.dispose]() { let _s = this; Item$Drop$drop({ get v() { return _s; }, set v(nv) { _s = nv; } });  }}), b: ({v: 2, [Symbol.dispose]() { let _s = this; Item$Drop$drop({ get v() { return _s; }, set v(nv) { _s = nv; } });  }}), [Symbol.dispose]() { using _d0 = this.a; using _d1 = this.b; }});
  const letDestructure = p;
  let a;
  let b;
  a = letDestructure.a;
  b = letDestructure.b;
  using dropGuard_a = ({ [Symbol.dispose]() { a[Symbol.dispose](); } });
  using dropShadow_b = b;
  ((_new) => { const _old = a; a = _new; _old[Symbol.dispose](); })(({v: 99, [Symbol.dispose]() { let _s = this; Item$Drop$drop({ get v() { return _s; }, set v(nv) { _s = nv; } });  }}));
  print(a.v);
  print(b.v);
}

main();
