import { describe, it, expect } from "vitest";
import wabtInit from "wabt";
import { parseModule, ModuleModel } from "../src/wasm/module";
import { disassembleBody } from "../src/wasm/text";
import { ctxOf, captureSite } from "../src/wasm/codematch";
import { ModuleRec, DEFAULT_CONFIG } from "../src/page/module-rec";
import { CodeOps } from "../src/page/codeops";
import { CodeAnchor } from "../src/shared/codeanchor";
import { moduleIdentity } from "../src/decomp/annotations";

const wabt = await wabtInit();
const F = { simd: true, threads: true, bulk_memory: true, reference_types: true, exceptions: true, tail_call: true, multi_value: true, sat_float_to_int: true, sign_extension: true, extended_const: true };
const bin = (w: string) => wabt.parseWat("t.wat", w, F).toBinary({ write_debug_names: true }).buffer as Uint8Array;

/** player code: one accessor through `this` (param-rooted) and one through a static pointer chain */
const game = (o: { hp: number; root: number; pad: number }) => `(module
  (import "env" "log" (func $log (param i32)))
  (memory (export "memory") 4)
  (data (i32.const 0x10200) "ouch, hp low\\00")
  ${Array.from({ length: o.pad }, (_, i) => `(func $pad${i} (param i32) (result i32) local.get 0 i32.const ${i + 7} i32.add)`).join("\n")}
  (func $hurt (export "hurt") (param $p i32) (param $d f32)
    local.get $p
    local.get $p
    f32.load offset=${o.hp}
    local.get $d
    f32.sub
    f32.store offset=${o.hp}
    local.get $p
    f32.load offset=${o.hp}
    f32.const 25.5
    f32.lt
    if i32.const 0x10200 call $log end)
  (func $show (export "show") (result f32)
    i32.const ${o.root} i32.load
    i32.load offset=8
    f32.load offset=${o.hp}
    f32.const 2
    f32.mul))`;

const offOf = (m: ModuleModel, f: number, text: string, nth = 0) => { const b = m.bodies[f - m.numImportedFuncs]!; return disassembleBody(m.bytes, b.start, b.end).lines.filter((l) => l.text === text)[nth]!.off; };
const idx = (m: ModuleModel, n: string) => m.exports.find((e) => e.name === n)!.index;

const b1 = bin(game({ hp: 36, root: 0x20000, pad: 0 })), b2 = bin(game({ hp: 52, root: 0x20040, pad: 150 }));
const m1 = parseModule(b1), m2 = parseModule(b2);

function anchorV1(): CodeAnchor {
  const ctx = ctxOf(m1);
  const hurt = idx(m1, "hurt"), show = idx(m1, "show");
  const a = captureSite(ctx, hurt, offOf(m1, hurt, "f32.store offset=36"), { id: "s_hurt" }).site;
  const b = captureSite(ctx, show, offOf(m1, show, "f32.load offset=36"), { id: "s_show" }).site;
  return { v: 1, moduleId: moduleIdentity(b1), sites: [a, b], minScore: 0.6, auto: true, gen: 0 };
}

describe("load-time code anchors (ModuleRec)", () => {
  it("an updated module arms a line breakpoint at each matched accessor; the same module arms nothing", () => {
    const anchor = anchorV1();
    const rec = new ModuleRec(b2, { ...DEFAULT_CONFIG, codeAnchors: [{ bid: "r1", anchor }] });
    expect(rec.error).toBeNull();
    const hurt2 = idx(m2, "hurt");
    const r = rec.codeMatches.get("s_hurt")!;
    expect(r.verdict.ok).toBe(true);
    expect(r.verdict.best).toMatchObject({ func: hurt2, off: offOf(m2, hurt2, "f32.store offset=52"), memOff: 52 });
    const reqs = rec.rr!.bp.reqs;
    expect(reqs).toContainEqual({ func: hurt2, off: offOf(m2, hurt2, "f32.store offset=52"), enabled: true });
    expect(rec.rr!.bp.found.every(Boolean)).toBe(true);
    expect(WebAssembly.validate(rec.out as BufferSource)).toBe(true);
    expect(rec.notes.join(" ")).toMatch(/code anchors: 2\/2/);
    // unchanged build: nothing to do
    const same = new ModuleRec(b1, { ...DEFAULT_CONFIG, codeAnchors: [{ bid: "r1", anchor }] });
    expect(same.codeMatches.size).toBe(0);
    expect(same.rr!.bp.reqs.length).toBe(0);
  });
});

describe("resolving addresses (CodeOps.resolve)", () => {
  const fake = (rec: ModuleRec, mem: ArrayBuffer, bpHits: { id: number; ea: number }[]) => ({
    rec, buf: () => mem, bpHits, hits: new Map(), gv2: () => null, funcName: (i: number) => `f${i}`,
  }) as any;

  it("static chain evaluates immediately; the this-relative accessor needs the breakpoint to fire; both agree → one clear address", () => {
    const anchor = anchorV1();
    const rec = new ModuleRec(b2, { ...DEFAULT_CONFIG, codeAnchors: [{ bid: "r1", anchor }] });
    const mem = new ArrayBuffer(4 * 65536), dv = new DataView(mem);
    dv.setUint32(0x20040, 0x30000, true); dv.setUint32(0x30000 + 8, 0x31000, true);      // [[0x20040]+8] = player object
    const player = 0x31000 + 52;                                                         // health in the new build

    const ops0 = new CodeOps(fake(rec, mem, []));
    const r0 = ops0.resolve({ anchor });
    expect(r0.changed).toBe(true);
    // before the game ran the code: only the static chain speaks
    expect(r0.ballots[0]!.addr).toBe(player);
    expect(r0.ballots[0]!.sites).toEqual(["s_show"]);
    const hurtRow = r0.sites.find((s) => s.id === "s_hurt")!.rows[0]!;
    expect(hurtRow.formText).toBe("param0+0x34");   // this + 52: field offset known, object not
    expect(hurtRow.armed).toBe(true);
    expect(r0.waiting).toBe(true);

    // the game runs hurt(): the breakpoint reports ea = this + 52
    const hurtBp = rec.rr!.bp.reqs.findIndex((q) => q.func === idx(m2, "hurt"));
    const ops1 = new CodeOps(fake(rec, mem, [{ id: hurtBp, ea: player }, { id: hurtBp, ea: player }]));
    const r1 = ops1.resolve({ anchor });
    expect(r1.ballots[0]!.addr).toBe(player);
    expect(r1.ballots[0]!.sites.sort()).toEqual(["s_hurt", "s_show"]);
    expect(r1.ballots[0]!.score).toBeGreaterThan(r0.ballots[0]!.score);
    expect(r1.verdict.ok).toBe(true);
    expect(r1.waiting).toBe(false);
  });

  it("an accessor shared by many objects (enemies run the same code) is ambiguous, not guessed", () => {
    const anchor = anchorV1();
    anchor.sites = anchor.sites.filter((s) => s.id === "s_hurt");
    const rec = new ModuleRec(b2, { ...DEFAULT_CONFIG, codeAnchors: [{ bid: "r1", anchor }] });
    const bp = rec.rr!.bp.reqs.findIndex((q) => q.func === idx(m2, "hurt"));
    const ops = new CodeOps(fake(rec, new ArrayBuffer(65536 * 4), [{ id: bp, ea: 0x31034 }, { id: bp, ea: 0x32034 }]));
    const r = ops.resolve({ anchor });
    expect(r.ballots.length).toBe(2);
    expect(r.verdict.ok).toBe(false);
    expect(r.verdict.reason).toMatch(/equally/);
  });

  it("rebase carries the signature to the new build and records the new module id", () => {
    const anchor = anchorV1();
    const rec = new ModuleRec(b2, { ...DEFAULT_CONFIG, codeAnchors: [{ bid: "r1", anchor }] });
    const ops = new CodeOps(fake(rec, new ArrayBuffer(65536), []));
    const { anchor: next, kept } = ops.rebase({ anchor });
    expect(kept).toEqual([]);
    expect(next.moduleId).toBe(moduleIdentity(b2));
    expect(next.gen).toBe(1);
    expect(next.sites.map((s) => s.memOff)).toEqual([52, 52]);
    expect(next.sites[0]!.func).toBe(idx(m2, "hurt"));
  });
});
