import { afterAll, expect, it, vi } from "vitest";
import wabtInit from "wabt";
import { installHooks, Registry } from "../src/page/hooks";
import { CetusInstance } from "../src/page/instance";
import { DEFAULT_CONFIG } from "../src/page/module-rec";

afterAll(() => vi.unstubAllGlobals());

it("never hands an instance to a replaced array method or index setter (CWE-200)", async () => {
  const bytes = (await wabtInit()).parseWat("t.wat", `(module (memory 1))`, {}).toBinary({}).buffer as Uint8Array;
  vi.stubGlobal("window", {}); vi.stubGlobal("location", { host: "h", pathname: "/" });
  const registry: Registry = { instances: [] };
  installHooks({ cfg: () => DEFAULT_CONFIG, ready: async () => {}, registry, emit: () => {}, log: () => {} });

  const proto = Array.prototype as any;
  const push = proto.push, apply = Reflect.apply;
  let leaked = false;
  proto.push = function (this: unknown[], ...args: unknown[]) {
    for (let i = 0; i < args.length; i++) if (args[i] instanceof CetusInstance) leaked = true;
    return apply(push, this, args);
  };
  Object.defineProperty(proto, "0", { configurable: true, set(v) { if (v instanceof CetusInstance) leaked = true; Object.defineProperty(this, "0", { value: v, writable: true, enumerable: true, configurable: true }); } });
  try { await WebAssembly.instantiate(bytes as BufferSource); }
  finally { proto.push = push; delete proto[0]; }

  expect(registry.instances).toHaveLength(1);
  expect(leaked).toBe(false);
});
