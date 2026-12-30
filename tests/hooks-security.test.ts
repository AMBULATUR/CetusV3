/** Regression tests for hooks.ts / module-rec.ts / decompile / CSV findings. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import wabtInit from "wabt";
import { installHooks, Registry } from "../src/page/hooks";
import { DEFAULT_CONFIG, ModuleRec, PageConfig } from "../src/page/module-rec";
import { CTRL } from "../src/wasm/rewrite";
import { isActiveModule } from "../src/shared/moduleguard";
import { pageKeyFromUrl, scriptScope } from "../src/shared/pagekey";
import { neutralizeFormula, rowsToCsv } from "../src/shared/csv";

const wabt = await wabtInit();
const compile = (wat: string) => wabt.parseWat("t.wat", wat, { threads: true }).toBinary({}).buffer as Uint8Array;
const PRIVATE = compile(`(module (memory 1) (func (export "f") (param i32) local.get 0 i32.const 7 i32.store))`);

const NativeInstance = WebAssembly.Instance;
const nativeExports = Object.getOwnPropertyDescriptor(NativeInstance.prototype, "exports")!.get!;
const cfg: PageConfig = { ...DEFAULT_CONFIG };
const registry: Registry = { instances: [] };
const win: any = {};

beforeAll(() => {
  vi.stubGlobal("window", win);
  vi.stubGlobal("location", { host: "h", pathname: "/" });
  installHooks({ cfg: () => cfg, ready: async () => {}, registry, emit: () => {}, log: () => {} });
});
afterAll(() => vi.unstubAllGlobals());

describe("hidden memory stays hidden (CWE-200)", () => {
  const paths: [string, () => Promise<WebAssembly.Instance>][] = [
    ["instantiate(bytes)", async () => (await WebAssembly.instantiate(PRIVATE as BufferSource) as any).instance],
    ["instantiate(module)", async () => (await WebAssembly.instantiate(await WebAssembly.compile(PRIVATE as BufferSource))) as any],
    ["new Instance", async () => new WebAssembly.Instance(new WebAssembly.Module(PRIVATE as BufferSource))],
  ];
  for (const [name, make] of paths) {
    it(`${name}: the native exports getter cannot reach it`, async () => {
      const instance = await make();
      expect(instance).toBeInstanceOf(NativeInstance);
      expect(Object.keys(instance.exports)).toEqual(["f"]);
      expect(() => nativeExports.call(instance)).toThrow(TypeError);
      (instance.exports.f as any)(16);
      // Cetus itself still has the memory
      const mine = registry.instances.at(-1)!;
      expect(new Int32Array(mine.memory!.buffer)[4]).toBe(7);
    });
  }
  it("survives a page that replaced string and array helpers", async () => {
    const starts = String.prototype.startsWith;
    String.prototype.startsWith = () => false;
    try {
      const { instance } = await WebAssembly.instantiate(PRIVATE as BufferSource) as any;
      expect(Object.keys(instance.exports)).toEqual(["f"]);
    } finally { String.prototype.startsWith = starts; }
  });
  it("publishes no native entry points on window", () => expect(win.__cetusNative).toBe(true));
});

describe("validation fallback (CWE-674)", () => {
  it("does not re-enter the hooked Module constructor", () => {
    const validate = vi.spyOn(WebAssembly, "validate").mockReturnValue(false);
    const hooked = vi.spyOn(WebAssembly, "Module");
    try {
      const rec = new ModuleRec(PRIVATE, DEFAULT_CONFIG);
      expect(hooked).not.toHaveBeenCalled();
      expect(rec.rr).toBeNull();
      expect(rec.out).toBe(rec.orig);
    } finally { validate.mockRestore(); hooked.mockRestore(); }
  });
});

describe("control block needs a reservation (CWE-119 / CWE-908)", () => {
  const body = `(func (export "f") (param i32) local.get 0 i32.load drop)`;
  const imported = compile(`(module (import "env" "memory" (memory 1 1 shared)) ${body})`);
  const defined = compile(`(module (memory (export "m") 1 1 shared) ${body})`);
  const memory = () => new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });

  it("never places one by default, even in zero-filled memory", () => {
    for (const bytes of [imported, defined]) {
      const rec = new ModuleRec(bytes, DEFAULT_CONFIG, { env: { memory: memory() } });
      expect(rec.rr!.shared).toBeNull();
      expect(rec.importedFree).toBe(false);
      expect(rec.notes.join()).toMatch(/no shared-memory block is reserved/);
    }
    expect(new ModuleRec(defined, { ...DEFAULT_CONFIG, sharedCtrl: 0 }).rr!.shared).toBeNull();
  });
  it("places it where the user reserved it, unless that range already holds data", () => {
    const on = { ...DEFAULT_CONFIG, sharedCtrl: 0x400 };
    expect(new ModuleRec(defined, on).rr!.shared).toMatchObject({ ctrl: 0x400 });
    const free = memory(), used = memory();
    new Uint8Array(used.buffer)[0x400 + CTRL.SIZE - 1] = 1;
    expect(new ModuleRec(imported, on, { env: { memory: free } }).rr!.shared).not.toBeNull();
    expect(new ModuleRec(imported, on, { env: { memory: used } }).rr!.shared).toBeNull();
  });
});

describe("module ids belong to the active module (CWE-639)", () => {
  const a = { key: "1:0:1", info: { moduleId: "A" } }, b = { key: "2:0:1", info: { moduleId: "B" } };
  it("accepts only the module of the target that was asked and is still active", () => {
    expect(isActiveModule(a, a, "A")).toBe(true);
    expect(isActiveModule(a, a, "B")).toBe(false);
    expect(isActiveModule(a, b, "A")).toBe(false);
    expect(isActiveModule(a, { ...a, info: { moduleId: "C" } }, "A")).toBe(false);
    expect(isActiveModule(null, a, "A")).toBe(false);
    expect(isActiveModule({ key: "k", info: {} }, { key: "k", info: {} }, "")).toBe(false);
  });
});

describe("about:blank is keyed by origin (CWE-346)", () => {
  it("separates sites and stores nothing for opaque origins", () => {
    const a = pageKeyFromUrl("about:blank", "https://a.example");
    expect(a).not.toBe(pageKeyFromUrl("about:blank", "https://b.example"));
    expect(a).not.toBe(pageKeyFromUrl("about:srcdoc", "https://a.example"));
    expect(pageKeyFromUrl("about:blank#x", "https://a.example")).toBe(a);
    expect(pageKeyFromUrl("about:blank", "null")).toBe("");
    expect(pageKeyFromUrl("about:blank")).toBe("");
    expect(pageKeyFromUrl("data:text/html,x", "null")).toBe("");
    expect(scriptScope("")).not.toBe("*"); // never widen a page-only script to every page
    expect(scriptScope(null)).toBe("*");
  });
});

describe("spreadsheet formulas (CWE-1236)", () => {
  it("is not bypassed by other separators, quotes or full-width signs", () => {
    expect(neutralizeFormula("a;=1+1")).toBe("a;'=1+1");
    expect(neutralizeFormula('a,"=1+1')).toBe(`a,"'=1+1`);
    expect(neutralizeFormula('"=1+1"')).toBe(`'"=1+1"`);
    expect(neutralizeFormula("\uff1d1+1")).toBe("'\uff1d1+1");
    expect(neutralizeFormula("\n=1")).toMatch(/^'/);
    expect(rowsToCsv([["0x10", "x;@SUM(A1)"]])).toBe("0x10,x;'@SUM(A1)");
  });
});
