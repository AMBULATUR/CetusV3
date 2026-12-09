import { describe, it, expect } from "vitest";
import { captureAnchor, compileAnchor, parseKeySpecs, verifyAt, explainAt, suggestKeys, Anchor, AnchorField, W_KEY } from "../src/shared/anchor";
import { AnchorScan } from "../src/page/anchorscan";
import { repairChain } from "../src/page/repair";
import { resolveChain } from "../src/page/pointer";

const MEM = 0x40000;
const GUID = 0x1122334455667788n;

/** a deterministic "heap" full of unrelated data */
const noise = (dv: DataView, seed: number) => { let s = seed; for (let i = 0x2000; i < MEM - 4; i += 4) { s = (s * 1664525 + 1013904223) >>> 0; dv.setUint32(i, (s & 0x00ffffff) | 0x01000000, true); } };

/**
 * One "entity" (E = base). Relative to the target (health, at E+0x24):
 *   -0x24 vtable ptr · -0x20 padding · -0x1c u64 GUID · -0x14 kind=7 · -0x10 x · -0x0c y · -0x08 heap ptr · -0x04 team=3 · 0 health
 * `ins` models an update that inserted an 8-byte field at E+0x18: y / ptr / team / health move 8 bytes further.
 */
function writeEntity(dv: DataView, at: number, o: { guid?: bigint; health: number; x: number; y: number; vt: number; ptr: number; ins?: number }) {
  const ins = o.ins ?? 0;
  new Uint8Array(dv.buffer, at, 0x48).fill(0);
  dv.setUint32(at, o.vt, true);
  dv.setBigUint64(at + 8, o.guid ?? GUID, true);
  dv.setUint32(at + 0x10, 7, true);
  dv.setFloat32(at + 0x14, o.x, true);
  if (ins) dv.setUint32(at + 0x18, 0x7e57ab1e, true);
  dv.setFloat32(at + 0x18 + ins, o.y, true);
  dv.setUint32(at + 0x1c + ins, o.ptr, true);
  dv.setUint32(at + 0x20 + ins, 3, true);
  dv.setFloat32(at + 0x24 + ins, o.health, true);
  return at + 0x24 + ins;
}
const world = (seed: number, at: number, o: Parameters<typeof writeEntity>[2]) => { const b = new ArrayBuffer(MEM); const dv = new DataView(b); noise(dv, seed); const T = writeEntity(dv, at, o); return { b, dv, T }; };
const KEY = [{ off: -0x1c, type: "u64" as const }];

describe("anchor: capture", () => {
  it("classifies the words around the value, keeps the GUID exact, lists the target", () => {
    const w = world(1, 0x10000, { health: 87.5, x: 12.25, y: -3.5, vt: 0x1200, ptr: 0x20000 });
    const { anchor, warnings } = captureAnchor(w.b, w.T, "f32", { keys: KEY, before: 0x24, after: 8 });
    expect(warnings).toEqual([]);
    const f = (off: number) => anchor.fields.find((x) => x.off === off)!;
    expect(f(-0x1c)).toMatchObject({ kind: "eq", key: true, type: "u64", value: GUID.toString(), w: W_KEY, user: true });
    expect(f(-0x24).kind).toBe("ptr");                  // vtable
    expect(f(-0x20)).toMatchObject({ kind: "eq", value: 0 });
    expect(f(-0x14)).toMatchObject({ kind: "eq", value: 7 });
    expect(f(-0x10).kind).toBe("float");                // x
    expect(f(-0x0c).kind).toBe("float");                // y
    expect(f(-0x08).kind).toBe("ptr");                  // heap pointer
    expect(f(-0x04)).toMatchObject({ kind: "eq", value: 3 });
    expect(f(0).kind).toBe("float");                    // a float target must be a sane float, its value is never compared
    expect(anchor.samples).toBe(1);
  });
  it("parses key specs: offsets and absolute addresses", () => {
    expect(parseKeySpecs("-0x1c:u64, 0x10:u32", 0x1000)).toEqual([{ off: -0x1c, type: "u64" }, { off: 0x10, type: "u32" }]);
    expect(parseKeySpecs("@0x0fe4:u64", 0x1000)).toEqual([{ off: -0x1c, type: "u64" }]);
    expect(() => parseKeySpecs("4:nope", 0)).toThrow(/not a type/);
  });
  it("refine: constants stay exact, moving floats stay 'float', pointers stay 'ptr', changing junk becomes 'any'", () => {
    const a = world(1, 0x10000, { health: 100, x: 5.5, y: 1, vt: 0x1200, ptr: 0x20000 });
    a.dv.setUint32(a.T - 0x20, 0xdeadbeef, true);          // padding word that happens to hold junk
    const a1 = captureAnchor(a.b, a.T, "f32", { keys: KEY, before: 0x24, after: 8 }).anchor;
    const b = world(2, 0x18000, { health: 60, x: 9.75, y: 1, vt: 0x1260, ptr: 0x22000 });
    b.dv.setUint32(b.T - 0x20, 0xcafebabe, true);
    const r = captureAnchor(b.b, b.T, "f32", { merge: a1, before: 0x24, after: 8 });
    expect(r.warnings).toEqual([]);
    expect(r.anchor.samples).toBe(2);
    const f = (off: number) => r.anchor.fields.find((x) => x.off === off)!;
    expect(f(-0x24).kind).toBe("ptr");
    expect(f(-0x20).kind).toBe("any");
    expect(f(-0x1c)).toMatchObject({ key: true, kind: "eq" });
    expect(f(-0x14)).toMatchObject({ kind: "eq", value: 7 });
    expect(f(-0x10)).toMatchObject({ kind: "float" });     // x moved between captures
    expect(f(-0x10).value).toBeUndefined();
    expect(f(-0x0c)).toMatchObject({ kind: "eq" });        // y = 1.0 in both: a constant
    expect(f(-0x08).kind).toBe("ptr");
  });
  it("warns when the keys of a refine do not match (wrong object)", () => {
    const w = world(1, 0x10000, { health: 1, x: 1, y: 1, vt: 0x1200, ptr: 0x20000 });
    const a = captureAnchor(w.b, w.T, "f32", { keys: KEY }).anchor;
    w.dv.setBigUint64(0x10000 + 8, 42n, true);
    expect(captureAnchor(w.b, w.T, "f32", { merge: a }).warnings.join(" ")).toMatch(/different object|wrong address/);
    expect(captureAnchor(w.b, w.T, "f32", { merge: a, keys: KEY }).warnings.join(" ")).toMatch(/differs from the stored one/);
  });
  it("suggests identifier-like fields", () => {
    const w = world(1, 0x10000, { health: 87.5, x: 12.25, y: -3.5, vt: 0x1200, ptr: 0x20000 });
    expect(suggestKeys(w.b, w.T, 0x30, 0x10)).toContainEqual({ off: -0x1c, type: "u64", value: GUID.toString() });
  });
  it("refuses an address outside memory", () => {
    expect(() => captureAnchor(new ArrayBuffer(64), 62, "f32")).toThrow(/outside memory/);
  });
});

describe("anchor: compile", () => {
  const eq = (off: number, v: number, extra: Partial<AnchorField> = {}): AnchorField => ({ off, type: "u32", kind: "eq", value: v, key: false, w: 1, on: true, ...extra });
  const base = (fields: AnchorField[]): Anchor => ({ v: 1, type: "f32", fields, slide: 0, step: 4, minScore: 0.7, auto: true, samples: 1 });
  it("needs something distinctive to search by", () => {
    expect(() => compileAnchor(base([{ off: 0, type: "f32", kind: "float", key: false, w: 1, on: true }]))).toThrow(/at least one exact/);
    expect(() => compileAnchor(base([eq(4, 0, { key: true })]))).toThrow(/matches everywhere/);
    expect(() => compileAnchor(base([{ off: 4, type: "f32", kind: "float", key: true, w: 1, on: true }]))).toThrow(/must be an exact/);
  });
  it("promotes the best exact field to the seed when no key is marked", () => {
    const c = compileAnchor(base([eq(-8, 0x12345678), eq(-4, 5)]));
    expect(c.seed.f.off).toBe(-8);
    expect(c.keys.length).toBe(1);
  });
  it("rejects malformed input from storage", () => {
    expect(() => compileAnchor({} as any)).toThrow();
    expect(() => compileAnchor(base([{ off: 1.5, type: "u32", kind: "eq", value: 1, key: true, w: 1, on: true }]))).toThrow(/malformed/);
  });
});

describe("anchor: finding the value again after an update", () => {
  // learn from two runs of the old build (capture, then refine) — exactly what the UI does
  const learn = (window = { before: 0x24, after: 8 }, slide = 0): Anchor => {
    const a = world(11, 0x10000, { health: 87.5, x: 12.25, y: 1, vt: 0x1200, ptr: 0x20000 });
    const a1 = captureAnchor(a.b, a.T, "f32", { keys: KEY, ...window, slide }).anchor;
    const b = world(12, 0x18000, { health: 40, x: 3.5, y: 1, vt: 0x1260, ptr: 0x22000 });
    return captureAnchor(b.b, b.T, "f32", { merge: a1, ...window }).anchor;
  };
  const run = async (b: ArrayBuffer, a: Anchor) => { const s = new AnchorScan(() => b, a); await s.run(); expect(s.error).toBeNull(); return s; };

  it("finds the same object in the updated image (moved; position, health, pointers all changed)", async () => {
    const a = learn();
    const w = world(99, 0x2a000, { health: 12, x: 99.5, y: 1, vt: 0x1a40, ptr: 0x31000 });
    const s = await run(w.b, a);
    expect(s.hits[0]).toMatchObject({ addr: w.T, d: 0, score: 1 });
    expect(s.verdict()).toMatchObject({ ok: true });
  });

  it("follows the value when a field is inserted between the key and it — only with slide enabled", async () => {
    const win = { before: 0x0c, after: 8 };                  // the fingerprint sits after the insertion point
    const w = world(5, 0x30000, { health: 55, x: 1, y: 1, vt: 0x1a40, ptr: 0x31000, ins: 8 });
    const strict = await run(w.b, learn(win, 0));
    expect(strict.hits.some((h) => h.score >= 0.6)).toBe(false);
    const a = learn(win, 0x20);
    const s = await run(w.b, a);
    expect(s.hits[0]).toMatchObject({ addr: w.T, d: 8, score: 1 });
    // an address found through a slide also verifies as such (this is what the cheat table does every poll)
    const v = verifyAt(compileAnchor(a), w.dv, MEM, w.T);
    expect(v).toEqual({ score: 1, d: 8 });
  });

  it("does not auto-apply when the same GUID exists twice with the same fingerprint", async () => {
    const a = learn();
    const w = world(3, 0x20000, { health: 10, x: 1, y: 1, vt: 0x1a40, ptr: 0x31000 });
    writeEntity(w.dv, 0x28000, { health: 20, x: 3, y: 1, vt: 0x1a40, ptr: 0x31000 });
    const s = await run(w.b, a);
    expect(s.hits.length).toBe(2);
    const v = s.verdict();
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/2 candidates/);
  });

  it("prefers the copy whose surroundings match (a stray GUID in a lookup table loses)", async () => {
    const a = learn();
    const w = world(8, 0x20000, { health: 10, x: 1, y: 1, vt: 0x1a40, ptr: 0x31000 });
    w.dv.setBigUint64(0x28008, GUID, true);
    const s = await run(w.b, a);
    expect(s.hits[0]!.addr).toBe(w.T);
    expect(s.verdict().ok).toBe(true);
  });

  it("says why nothing was found", async () => {
    const b = new ArrayBuffer(MEM); noise(new DataView(b), 77);
    const s = await run(b, learn());
    expect(s.hits).toEqual([]);
    expect(s.verdict().reason).toMatch(/key was not found/);
  });

  it("explains per field, and survives cancel + memory growth between slices", async () => {
    const a = learn();
    const w = world(21, 0x2000, { health: 1, x: 1, y: 1, vt: 0x1a40, ptr: 0x31000 });
    const ex = explainAt(compileAnchor(a), w.dv, MEM, w.T);
    expect(ex.score).toBe(1);
    expect(ex.flags.filter((f) => f === false)).toEqual([]);
    expect(ex.flags[a.fields.findIndex((f) => f.key)]).toBe(true);
    let cur: ArrayBuffer = w.b;
    const sc = new AnchorScan(() => cur, a);
    const p = sc.run(0.001);
    const bigger = new ArrayBuffer(MEM * 2); new Uint8Array(bigger).set(new Uint8Array(w.b)); cur = bigger;
    await p;
    expect(sc.error).toBeNull();
    expect(sc.hits[0]!.addr).toBe(w.T);
    const sc2 = new AnchorScan(() => w.b, a); const p2 = sc2.run(0.001); sc2.cancel(); await p2;
    expect(sc2.running).toBe(false);
  });

  it("works with a u32 GUID, unaligned seeds and ranges", async () => {
    const b = new ArrayBuffer(0x4000); const dv = new DataView(b);
    dv.setUint32(0x1001, 0xa1b2c3d4, true);
    dv.setFloat32(0x1005, 42.5, true);
    const a: Anchor = { v: 1, type: "f32", slide: 0, step: 4, minScore: 0.5, auto: true, samples: 1, align: 1, fields: [
      { off: -4, type: "u32", kind: "eq", value: 0xa1b2c3d4, key: true, w: 8, on: true },
      { off: 0, type: "f32", kind: "range", min: 40, max: 50, key: false, w: 1, on: true },
    ] };
    const s = new AnchorScan(() => b, a); await s.run();
    expect(s.hits[0]).toMatchObject({ addr: 0x1005, score: 1 });
    // the key is there but the value left the range: the key alone never passes
    dv.setFloat32(0x1005, 90, true);
    const s2 = new AnchorScan(() => b, a); await s2.run();
    expect(s2.hits).toEqual([]);
    expect(s2.seedHits).toBe(1);
    expect(s2.verdict().reason).toMatch(/nothing around it matched/);
    // two shape fields, one of them broken → half
    const two: Anchor = { ...a, minScore: 0.4, fields: [...a.fields, { off: 4, type: "u32", kind: "eq", value: 7, key: false, w: 1, on: true }] };
    dv.setFloat32(0x1005, 45, true);
    const s3 = new AnchorScan(() => b, two); await s3.run();
    expect(s3.hits[0]!.score).toBeCloseTo(0.5, 5);
  });
});

describe("pointer-path repair", () => {
  const mem = () => { const b = new ArrayBuffer(0x40000); return { b, dv: new DataView(b) }; };
  it("finds a moved static root (same offsets)", () => {
    const { b, dv } = mem();
    // new build: root cell at 0x5230 (was 0x4000); object 0x20000 -> [+0x10] -> block 0x24000, value at +0x24
    dv.setUint32(0x5230, 0x20000, true); dv.setUint32(0x20010, 0x24000, true);
    const old = { base: 0x4000, offsets: [0x10, 0x24] };
    const r = repairChain(b, { chain: old, target: 0x24024, staticLo: 0x100, staticHi: 0x8000 });
    expect(r.results[0]!.chain).toEqual({ base: 0x5230, offsets: [0x10, 0x24] });
    expect(r.results[0]!.changes[0]).toMatch(/base 0x4000 → 0x5230/);
    expect(resolveChain(b, r.results[0]!.chain)).toBe(0x24024);
  });
  it("finds a changed inner offset with the same root", () => {
    const { b, dv } = mem();
    dv.setUint32(0x4000, 0x20000, true); dv.setUint32(0x20018, 0x24000, true); // was +0x10 → now +0x18
    const old = { base: 0x4000, offsets: [0x10, 0x24] };
    const r = repairChain(b, { chain: old, target: 0x24024, staticLo: 0x100, staticHi: 0x8000 });
    const best = r.results[0]!;
    expect(best.chain).toEqual({ base: 0x4000, offsets: [0x18, 0x24] });
    expect(best.changes).toEqual(["offset[0] 0x10 → 0x18"]);
  });
  it("finds a changed LAST offset (the field moved inside the struct)", () => {
    const { b, dv } = mem();
    dv.setUint32(0x4000, 0x20000, true); dv.setUint32(0x20010, 0x24000, true);
    const r = repairChain(b, { chain: { base: 0x4000, offsets: [0x10, 0x24] }, target: 0x2402c, staticLo: 0x100, staticHi: 0x8000 });
    expect(r.results[0]!.chain.offsets).toEqual([0x10, 0x2c]);
  });
  it("handles root moved + one offset changed, and Wasm global roots", () => {
    const { b, dv } = mem();
    dv.setUint32(0x4100, 0x20000, true); dv.setUint32(0x20014, 0x24000, true);
    const r = repairChain(b, { chain: { base: 0x4000, offsets: [0x10, 0x24] }, target: 0x24024, staticLo: 0x100, staticHi: 0x8000 });
    expect(r.results[0]!.chain).toEqual({ base: 0x4100, offsets: [0x14, 0x24] });
    // a global-rooted path whose global index changed
    dv.setUint32(0x20010, 0x24000, true);
    const g = repairChain(b, { chain: { base: -1, global: 3, offsets: [0x10, 0x24] }, target: 0x24024, staticLo: 0, staticHi: 0, globals: [{ idx: 5, value: 0x20000 }, { idx: 3, value: 0x9000 }] });
    expect(g.results[0]!.chain).toEqual({ base: -1, global: 5, offsets: [0x10, 0x24] });
  });
  it("returns the old path with no changes when it is still valid, and nothing when hopeless", () => {
    const { b, dv } = mem();
    dv.setUint32(0x4000, 0x20000, true); dv.setUint32(0x20010, 0x24000, true);
    const same = repairChain(b, { chain: { base: 0x4000, offsets: [0x10, 0x24] }, target: 0x24024, staticLo: 0x100, staticHi: 0x8000 });
    expect(same.results[0]).toMatchObject({ changes: [], cost: 0 });
    const none = repairChain(b, { chain: { base: 0x4000, offsets: [0x10, 0x24] }, target: 0x3f000, staticLo: 0x100, staticHi: 0x8000 });
    expect(none.results).toEqual([]);
  });
});
