/**
 * Native WebAssembly entry points, captured when the bundle loads - before installHooks() replaces them.
 * Cetus' own compile / validate steps must use these, or they re-enter the hooks.
 */
export const NativeModule = WebAssembly.Module;
export const nativeCompile: typeof WebAssembly.compile = WebAssembly.compile.bind(WebAssembly);
