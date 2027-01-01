/** The functions emitted once into a program that uses them. */

/**
 * `[T; N]` is move-only (never `Copy`, even when `T` is - see
 * `semantics/type-capabilities.ts`'s own note on why), so every array
 * reaching scope end without being moved needs disposing like any other
 * move-only value. A bare JS `Array`/`TypedArray` has no `[Symbol.dispose]`
 * of its own, so every array construction attaches one via this shared
 * helper - emitted once per compiled program, only when an array is
 * actually constructed (see `generate`'s own `usesArrayDisposeHelper`
 * check). The disposer recursively disposes each element that has its own
 * `[Symbol.dispose]` (a nested array, or a struct - every struct literal
 * always emits one, see `StructExpression` codegen below) - an element type
 * with neither (every primitive) is a no-op.
 */
export const ARRAY_DISPOSE_HELPER_NAME = "__hedgeDisposeArray";
export const ARRAY_DISPOSE_HELPER = `function ${ARRAY_DISPOSE_HELPER_NAME}(arr) {
  arr[Symbol.dispose] = function () {
    for (const el of arr) {
      if (el != null && typeof el[Symbol.dispose] === "function") {
        el[Symbol.dispose]();
      }
    }
  };
  return arr;
}`;

/** Keeps one witness object per set of witness parameters, which are few and
 * live as long as the program. A plain `Map`, since a parameter can be
 * `undefined` where a bound went unresolved. */
export const WITNESS_CACHE_HELPER_NAME = "__hedgeCachedWitness";
export const WITNESS_CACHE_HELPER = `function ${WITNESS_CACHE_HELPER_NAME}(build) {
  const root = new Map();
  return (...params) => {
    let node = root;
    for (const param of params) {
      if (!node.has(param)) node.set(param, new Map());
      node = node.get(param);
    }
    if (!node.has(root)) node.set(root, build(...params));
    return node.get(root);
  };
}`;

export const DISPOSABLE_OR_NULL_HELPER_NAME = "__hedgeDisposableOrNull";
export const DISPOSABLE_OR_NULL_HELPER = `function ${DISPOSABLE_OR_NULL_HELPER_NAME}(value) {
  return value != null && typeof value[Symbol.dispose] === "function" ? value : null;
}`;

/**
 * `Proxy`-based rest-pattern view (`..tail`) for a non-numeric array, which
 * has no `subarray` zero-copy option. Indices below `len` write through to
 * `target`; everything else (length, iteration, dispose) lives on `extras`,
 * never `target` - otherwise disposing the view would clobber the original.
 */
export const ARRAY_SLICE_VIEW_HELPER_NAME = "__hedgeArraySliceView";
export const ARRAY_SLICE_VIEW_HELPER = String.raw`function ${ARRAY_SLICE_VIEW_HELPER_NAME}(target, start, len) {
  const extras = {};
  return new Proxy(extras, {
    get(_, prop) {
      if (prop === "length") return len;
      if (prop === Symbol.iterator) {
        return function* () {
          for (let i = 0; i < len; i++) yield target[start + i];
        };
      }
      if (typeof prop === "string" && /^\d+$/.test(prop)) {
        const i = Number(prop);
        return i < len ? target[start + i] : undefined;
      }
      return extras[prop];
    },
    set(_, prop, value) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) {
        const i = Number(prop);
        if (i < len) {
          target[start + i] = value;
          return true;
        }
      }
      extras[prop] = value;
      return true;
    },
  });
}`;
