/**
 * Native WebAssembly entry points, captured when the bundle loads - before installHooks() replaces them.
 * Cetus' own compile / validate steps must use these, or they re-enter the hooks.
 */
export const NativeModule = WebAssembly.Module;
export const nativeCompile: typeof WebAssembly.compile = WebAssembly.compile.bind(WebAssembly);

// Accessors captured before any page script runs. Reading `instance.exports`, `memory.buffer` or `global.value` the
// ordinary way calls whatever getter the page has put on the prototype, with our private object as the receiver.
const apply = Reflect.apply;
const define = Object.defineProperty;
const descriptor = (proto: object, key: string) => Object.getOwnPropertyDescriptor(proto, key)!;
const exportsGet = descriptor(WebAssembly.Instance.prototype, "exports").get!;
const bufferGet = descriptor(WebAssembly.Memory.prototype, "buffer").get!;
const value = typeof WebAssembly.Global === "function" ? descriptor(WebAssembly.Global.prototype, "value") : null;

export const exportsOf = (i: WebAssembly.Instance): WebAssembly.Exports => apply(exportsGet, i, []);
/** brand check that runs no page code (unlike instanceof, which a page can redirect with Symbol.hasInstance) */
export function isMemory(v: unknown): v is WebAssembly.Memory {
  try { apply(bufferGet, v, []); return true; } catch { return false; }
}
/** give an object Cetus keeps its own native accessors, so later `.buffer` / `.value` skip the prototype */
export function pin(obj: unknown): void {
  try {
    if (isMemory(obj)) { define(obj, "buffer", { get: () => apply(bufferGet, obj, []) }); return; }
    apply(value!.get!, obj, []); // throws unless it is a Global
    define(obj as object, "value", { get: () => apply(value!.get!, obj, []), set: (v: unknown) => apply(value!.set!, obj, [v]) });
  } catch { /* neither, or already pinned */ }
}
