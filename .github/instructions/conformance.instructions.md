---
applyTo: "toolchain/compiler-conformance-tests/**"
---

The fixture contract is in [the fixture README](../../toolchain/compiler-conformance-tests/tests/README.md).

- A generated or regenerated `.expected.js` or `.expected.stderr` snapshot passes even when the compiler is wrong. Check that it matches what the `.hedge` source means.
- `must-fail/` holds genuine language rejections, never "not yet supported" guardrails.
- Execution fixtures avoid `pub` items.
- Do not add a test that depends on a feature not existing yet.
