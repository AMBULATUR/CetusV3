import { describe, it, expect } from "vitest";
import wabtInit from "wabt";
import { parseModule, ModuleModel } from "../src/wasm/module";
import { disassembleBody } from "../src/wasm/text";
import { addrForm, formText } from "../src/wasm/codeaddr";
import { resolveChain } from "../src/page/pointer";

const wabt = await wabtInit();
const F = { simd: true, threads: true, bulk_memory: true, reference_types: true, exceptions: true, tail_call: true, multi_value: true, sat_float_to_int: true, sign_extension: true, extended_const: true };
const comp = (w: string): ModuleModel => parseModule(wabt.parseWat("t.wat", w, F).toBinary({ write_debug_names: true }).buffer as Uint8Array);
const offOf = (m: ModuleModel, f: number, text: string) => { const b = m.bodies[f - m.numImportedFuncs]!; return disassembleBody(m.bytes, b.start, b.end).lines.find((l) => l.text === text)!.off; };

const m = comp(`(module (memory 2)
  (global $g (mut i32) (i32.const 0))
  (func (export "chain") (result f32)  i32.const 0x20000 i32.load i32.load offset=52 f32.load offset=36)
  (func (export "chain2") (result f32) i32.const 0x20000 i32.load offset=8 i32.const 4 i32.add i32.load f32.load offset=36)
  (func (export "static") (result f32) i32.const 0x20010 f32.load offset=4)
  (func (export "param") (param i32) (result f32) local.get 0 f32.load offset=36)
  (func (export "param2") (param i32) (result f32) local.get 0 i32.load offset=16 f32.load offset=8)
  (func (export "alias") (param i32) (result f32) (local i32) local.get 0 local.set 1 local.get 1 f32.load offset=12)
  (func (export "indexed") (param i32 i32) (result f32) local.get 0 local.get 1 i32.const 3 i32.shl i32.add f32.load)
  (func (export "loopvar") (param i32) (result f32) (local i32) local.get 0 local.set 1 loop local.get 1 i32.load local.set 1 local.get 1 i32.const 0 i32.ne br_if 0 end local.get 1 f32.load)
  (func (export "glob") (result f32) global.get $g i32.const 16 i32.sub f32.load offset=4)
)`);
const f = (n: string) => m.exports.find((e) => e.name === n)!.index;
const form = (n: string, ins: string) => addrForm(m, f(n), offOf(m, f(n), ins));

describe("static address form of an instruction", () => {
  it("global variable at a fixed address", () => { expect(form("static", "f32.load offset=4")).toEqual({ kind: "static", addr: 0x20014 }); });
  it("pointer chain rooted in a static cell: usable as a cheat-table path", () => {
    expect(form("chain", "f32.load offset=36")).toEqual({ kind: "chain", base: 0x20000, offsets: [52, 36] });
    // `+ const` between loads folds into the offset of the NEXT dereference
    expect(form("chain2", "f32.load offset=36")).toEqual({ kind: "chain", base: 0x20008, offsets: [4, 36] });
    // and it resolves in real memory exactly as the cheat table would
    const b = new ArrayBuffer(0x40000), dv = new DataView(b);
    dv.setUint32(0x20000, 0x30000, true); dv.setUint32(0x30000 + 52, 0x31000, true);
    const fm = form("chain", "f32.load offset=36") as { base: number; offsets: number[] };
    expect(resolveChain(b, fm)).toBe(0x31000 + 36);
  });
  it("argument-relative: the field offset is known, the object is not", () => {
    expect(form("param", "f32.load offset=36")).toEqual({ kind: "param", param: 0, offsets: [36] });
    expect(form("param2", "f32.load offset=8")).toEqual({ kind: "param", param: 0, offsets: [16, 8] });
    expect(form("alias", "f32.load offset=12")).toEqual({ kind: "param", param: 0, offsets: [12] }); // through a copy in a local
  });
  it("global-rooted", () => { expect(form("glob", "f32.load offset=4")).toMatchObject({ kind: "global", global: 0 }); });
  it("indexed / looped addresses are 'unknown', never guessed", () => {
    expect(form("indexed", "f32.load").kind).toBe("unknown");
    const l = form("loopvar", "f32.load");
    expect(l.kind).toBe("unknown");
  });
  it("renders like a cheat-table path", () => {
    expect(formText({ kind: "chain", base: 0x20000, offsets: [52, 36] })).toBe("[[0x20000]+0x34]+0x24");
    expect(formText({ kind: "param", param: 0, offsets: [36] })).toBe("param0+0x24");
    expect(formText({ kind: "param", param: 0, offsets: [16, 8] })).toBe("[param0+0x10]+0x8");
  });
});
