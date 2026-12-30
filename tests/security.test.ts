import { describe, it, expect } from "vitest";
import wabtInit from "wabt";
import { parseModule } from "../src/wasm/module";
import { rewriteModule, sharedUnsupported, CTRL, DEFAULT_INSTRUMENT } from "../src/wasm/rewrite";
import { WatchMem } from "../src/page/watchmem";
import { rowsToCsv, neutralizeFormula } from "../src/shared/csv";
import { pageKeyFromUrl } from "../src/shared/pagekey";

const wabt = await wabtInit();
const FEATURES = { threads: true, bulk_memory: true, reference_types: true, multi_value: true };
const compile = (wat: string) => wabt.parseWat("t.wat", wat, FEATURES).toBinary({ write_debug_names: true }).buffer as Uint8Array;
const noCfg = { ...DEFAULT_INSTRUMENT, funcHooks: false };
const body = `(func (export "f") (param i32) local.get 0 i32.load drop)`;

describe("CSV / TSV formula neutralisation (CWE-1236)", () => {
  it("prefixes cells that a spreadsheet would run as formulas", () => {
    for (const bad of ['=HYPERLINK("https://attacker.example","click")', "=WEBSERVICE(\"x\")", "+1+1", "-2+3", "@SUM(A1)", "\t=1+1", "\r=1+1", "  =1+1"]) {
      expect(neutralizeFormula(bad).startsWith("'")).toBe(true);
    }
  });
  it("leaves ordinary text and real numbers alone", () => {
    for (const ok of ["hello", "a=b", "0x1234", "-5", "+3.5", "1e9", ".5"]) expect(neutralizeFormula(ok)).toBe(ok);
    expect(neutralizeFormula(-42)).toBe("-42");
  });
  it("is applied by rowsToCsv before quoting", () => {
    expect(rowsToCsv([["=1+1", 'say "hi"', "x,y"]])).toBe(`'=1+1,"say ""hi""","x,y"`);
  });
});

describe("page key (CWE-346)", () => {
  it("keeps the historic form for https and tells other schemes apart", () => {
    expect(pageKeyFromUrl("https://game.example/play/index.html?x=1#h")).toBe("game.example/play/index.html");
    expect(pageKeyFromUrl("http://game.example/play/index.html")).toBe("http://game.example/play/index.html");
    expect(pageKeyFromUrl("http://game.example/p")).not.toBe(pageKeyFromUrl("https://game.example/p"));
  });
});

describe("control block in imported memory (CWE-200 / rewriter)", () => {
  const imported = parseModule(compile(`(module (import "env" "memory" (memory 1 1 shared)) ${body})`));
  const defined = parseModule(compile(`(module (memory (export "mem") 1 1 shared) ${body})`));

  it("is refused for an imported memory unless the caller verified the range is unused", () => {
    expect(sharedUnsupported(imported, CTRL.DEFAULT_ADDR, false, true)).toMatch(/imported/);
    expect(sharedUnsupported(imported, CTRL.DEFAULT_ADDR, true, true)).toBeNull();
    const a = rewriteModule(imported, { instrument: noCfg, shared: { reserved: true, ctrl: CTRL.DEFAULT_ADDR } });
    expect(a.shared).toBeNull();
    const b = rewriteModule(imported, { instrument: noCfg, shared: { reserved: true, ctrl: CTRL.DEFAULT_ADDR, importedMemoryFree: true } });
    expect(b.shared).not.toBeNull();
  });
  it("is still allowed for a memory the module defines itself", () => {
    expect(sharedUnsupported(defined, CTRL.DEFAULT_ADDR, false, true)).toBeNull();
  });
  it("WatchMem.init never overwrites application data", () => {
    const mem = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const wm = new WatchMem(mem, CTRL.DEFAULT_ADDR);
    expect(wm.init()).toBe(true);
    expect(wm.init()).toBe(true); // idempotent
    const mem2 = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    new Int32Array(mem2.buffer)[CTRL.DEFAULT_ADDR >> 2] = 0x12345678;
    expect(new WatchMem(mem2, CTRL.DEFAULT_ADDR).init()).toBe(false);
    expect(new Int32Array(mem2.buffer)[CTRL.DEFAULT_ADDR >> 2]).toBe(0x12345678);
  });
});
