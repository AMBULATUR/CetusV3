import { it, expect, vi } from "vitest";
import wabtInit from "wabt";
import { installHooks, Registry } from "../src/page/hooks";
import { DEFAULT_CONFIG } from "../src/page/module-rec";
it("never hands private objects to accessors the page replaced (CWE-200)", async () => {
  const bytes = (await wabtInit()).parseWat("t.wat", `(module (memory 1) (func (export "f")))`, {}).toBinary({}).buffer;
  vi.stubGlobal("window", {}); vi.stubGlobal("location", { host: "h", pathname: "/" });
  const registry: Registry = { instances: [] };
  installHooks({ cfg: () => DEFAULT_CONFIG, ready: async () => {}, registry, emit: () => {}, log: () => {} });
  const caught: string[] = [];
  const trap = (C: any, p: string) => { const d = Object.getOwnPropertyDescriptor(C.prototype, p)!; Object.defineProperty(C.prototype, p, { ...d, get() { caught.push(C.name + "." + p); return d.get!.call(this); } }); };
  trap(WebAssembly.Instance, "exports"); trap(WebAssembly.Memory, "buffer"); trap(WebAssembly.Global, "value");
  Object.defineProperty(WebAssembly.Memory, Symbol.hasInstance, { value: (v: any) => { caught.push("hasInstance"); return Object.getPrototypeOf(v) === WebAssembly.Memory.prototype; }, configurable: true });
  await WebAssembly.instantiate(bytes as BufferSource);
  const i = registry.instances[0]!;
  for (const [op, a] of [["scan.first", { type: "i32", cmp: "eq", value: "0", align: true, lower: 0, upper: 0 }], ["scan.page", { offset: 0, limit: 1 }]] as const) await i.handle(op, a);
  i.info();
  expect([...new Set(caught)]).toEqual([]);
});
