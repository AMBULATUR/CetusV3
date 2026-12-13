import { describe, it, expect } from "vitest";
import wabtInit from "wabt";
import { parseModule, ModuleModel } from "../src/wasm/module";
import { disassembleBody } from "../src/wasm/text";
import { ctxOf, captureSite, rebaseSite, findSites, CodeMatcher, explainSite, decodeFunc } from "../src/wasm/codematch";
import { CodeSite, patternText, siteStrength, sanitizeAnchor, tally, verdictOf } from "../src/shared/codeanchor";

const wabt = await wabtInit();
const FEATURES = { simd: true, threads: true, bulk_memory: true, reference_types: true, exceptions: true, tail_call: true, multi_value: true, sat_float_to_int: true, sign_extension: true, extended_const: true };
const compile = (wat: string): ModuleModel => {
  const m = wabt.parseWat("t.wat", wat, FEATURES);
  return parseModule(m.toBinary({ write_debug_names: true }).buffer as Uint8Array);
};

interface Variant {
  /** the struct offset of `health` */
  health: number;
  /** push every function index over 127, so `call` immediates grow from 1 to 2 LEB bytes */
  filler: number;
  /** swap the order of the two imports (imported function indices change) */
  swapImports: boolean;
  /** add a local before `hp` (all later local indices shift) and extra instructions in the middle */
  changed: boolean;
  /** where the strings live */
  strAt: number;
  /** a second, identical copy of damage() (inlining / template duplication) */
  dup: boolean;
  /** remove everything distinctive (a different game) */
  alien: boolean;
  /** do not export damage() (so nothing but its code identifies it) */
  hide?: boolean;
}
const V1: Variant = { health: 36, filler: 0, swapImports: false, changed: false, strAt: 0x10100, dup: false, alien: false };

function game(v: Variant): string {
  const imports = v.swapImports
    ? `(import "env" "rand" (func $rand (result f32))) (import "env" "log" (func $log (param i32)))`
    : `(import "env" "log" (func $log (param i32))) (import "env" "rand" (func $rand (result f32)))`;
  const fillers = Array.from({ length: v.filler }, (_, i) => `(func $filler${i} (param i32) (result i32) local.get 0 i32.const ${i + 1000} i32.add)`).join("\n");
  const dmg = (name: string, exp: boolean) => `
  (func $${name} ${exp ? `(export "${name}")` : ""} (param $p i32) (param $amt f32)
    ${v.changed ? "(local $dbg i32)" : ""}
    (local $hp f32)
    local.get $p
    f32.load offset=${v.health}
    local.set $hp
    local.get $hp
    local.get $amt
    f32.sub
    local.set $hp
    local.get $hp
    f32.const 0
    f32.lt
    if
      f32.const 0
      local.set $hp
      i32.const ${v.strAt}
      call $log
    end
    ${v.changed ? "local.get $p i32.load offset=4 drop local.get $p i32.const 12 i32.add drop" : ""}
    local.get $p
    local.get $hp
    f32.store offset=${v.health}
    local.get $p
    i32.const 3
    i32.store offset=${v.health + 4}
    local.get $p
    call $notify)`;
  if (v.alien) {
    return `(module (memory 1) (func (export "f") (param i32) local.get 0 i32.const 5 i32.add drop) (func (export "g") (param i32) local.get 0 i64.load offset=8 drop))`;
  }
  return `(module
  ${imports}
  (memory (export "memory") 2)
  (data (i32.const ${v.strAt}) "player died\\00")
  (data (i32.const ${v.strAt + 16}) "heal\\00")
  (global $sp (mut i32) (i32.const 65536))
  ${fillers}
  (func $notify (param i32) local.get 0 i32.const 77 i32.store offset=${v.health + 8})
  (func $move (export "move") (param $p i32) (param $dx f32)
    local.get $p
    local.get $p
    f32.load offset=16
    local.get $dx
    f32.add
    f32.store offset=16)
  (func $score (export "score") (param $p i32)
    local.get $p
    local.get $p
    i32.load offset=${v.health + 12}
    i32.const 100
    i32.add
    i32.store offset=${v.health + 12})
  (func $heal (export "heal") (param $p i32) (param $amt f32)
    local.get $p
    local.get $p
    f32.load offset=${v.health}
    local.get $amt
    f32.add
    f32.const 100
    f32.min
    f32.store offset=${v.health}
    i32.const ${v.strAt + 16}
    call $log)
  ${dmg("damage", !v.hide)}
  ${v.dup ? dmg("damage2", !v.hide) : ""}
  (func $hud (export "hud") (param $p i32) (result f32)
    local.get $p
    f32.load offset=${v.health}
    call $rand
    f32.mul))`;
}

const fnByExport = (m: ModuleModel, name: string): number => m.exports.find((e) => e.name === name)!.index;
const fnByName = (m: ModuleModel, name: string): number => [...m.funcNames].find(([, n]) => n === name)![0];
/** offset of the first line of `func` whose text equals `text` */
function offOf(m: ModuleModel, func: number, text: string, nth = 0): number {
  const b = m.bodies[func - m.numImportedFuncs]!;
  const d = disassembleBody(m.bytes, b.start, b.end);
  const hits = d.lines.filter((l) => l.text === text);
  if (!hits[nth]) throw new Error(`no "${text}" in function ${func}:\n${d.text}`);
  return hits[nth]!.off;
}

const v1 = compile(game(V1));
const damage1 = fnByExport(v1, "damage");
const storeOff1 = offOf(v1, damage1, "f32.store offset=36");
const cap = () => captureSite(ctxOf(v1), damage1, storeOff1);

describe("code anchors: capture", () => {
  it("captures the store, its neighbourhood, weights and masks", () => {
    const { site } = cap();
    expect(site.op).toBe("f32.store");
    expect(site.kind).toBe("store");
    expect(site.size).toBe(4);
    expect(site.memOff).toBe(36);
    expect(site.toks[site.anchorIdx]).toMatchObject({ op: "f32.store", imm: "+0x24", m: "s", w: 5 });
    const ops = site.toks.map((t) => t.op);
    expect(ops).toContain("call");
    expect(ops).toContain("f32.sub");
    // the string constant is recognised as a string, not an address: exact, heavy, a key
    const str = site.toks.find((t) => t.note === "string")!;
    expect(str).toMatchObject({ imm: '"player died"', m: "x", w: 3 });
    expect(str.k).not.toBe(0);
    // imported calls are exact and keys; internal calls are exact on signature only
    const calls = site.toks.filter((t) => t.op === "call");
    expect(calls.find((t) => t.note === "imported")).toMatchObject({ imm: "env.log", m: "x" });
    expect(calls.find((t) => t.note !== "imported")!.imm).toBe("(i32)->");
    // global / local immediates are not exact
    expect(site.toks.filter((t) => t.op === "local.get").every((t) => t.m === "s")).toBe(true);
    expect(site.fn.imports).toEqual(["env.log"]);
    expect(site.fn.sig).toBe("(i32,f32)->");
    expect(site.fn.exp).toBe("damage");
    expect(siteStrength(site).level).not.toBe("weak");
    expect(patternText(site)).toContain("» f32.store +0x24 «");
  });
  it("snaps a hit reported one instruction off to the memory access, and refuses non-memory sites", () => {
    const o = offOf(v1, damage1, "local.get 1"); // somewhere that is not a memory access
    const r = (() => { try { return captureSite(ctxOf(v1), damage1, o); } catch (e) { return e as Error; } })();
    // local.get 1 is within 3 instructions of f32.sub / f32.load: either snaps or refuses, never silently pins garbage
    if (r instanceof Error) expect(r.message).toMatch(/not a load or store/);
    else expect(r.site.op).toMatch(/load|store/);
    expect(() => captureSite(ctxOf(v1), damage1, 9999)).toThrow(/no instruction/);
  });
  it("warns about a too-generic pattern", () => {
    const m = compile(`(module (memory 1) (func (export "f") (param i32) local.get 0 i32.load drop))`);
    const f = fnByExport(m, "f");
    const { warnings, site } = captureSite(ctxOf(m), f, offOf(m, f, "i32.load"));
    expect(warnings.join(" ")).toMatch(/few distinctive/);
    expect(siteStrength(site).level).toBe("weak");
  });
});

describe("code anchors: finding the code again after an update", () => {
  it("same build: exact match at the same place", () => {
    const { site } = cap();
    const [r] = findSites(v1, [site]);
    expect(r!.verdict.ok).toBe(true);
    expect(r!.verdict.best).toMatchObject({ func: damage1, off: storeOff1, memOff: 36 });
    expect(r!.verdict.best!.score).toBeGreaterThan(0.97);
  });

  const UPDATED: Variant = { health: 44, filler: 140, swapImports: true, changed: true, strAt: 0x10a40, dup: false, alien: false };
  const v2 = compile(game(UPDATED));
  const damage2 = fnByExport(v2, "damage");

  it("a raw byte AOB would not survive this update (the reason sites are instruction tokens)", () => {
    const bytes = (m: ModuleModel, f: number) => { const b = m.bodies[f - m.numImportedFuncs]!; return Buffer.from(m.bytes.subarray(b.start, b.end)).toString("hex"); };
    const b1 = bytes(v1, damage1), b2 = bytes(v2, damage2);
    // the call to $notify is `10 <idx>`: one LEB byte in v1, two bytes in v2 — the byte sequence around it is different
    expect(b1).not.toBe(b2);
    expect(b2.length).toBeGreaterThan(b1.length);
    expect(damage2).toBeGreaterThan(damage1 + 100);
  });

  it("finds the accessor in the updated build: new function index, new offset, moved struct field, still unique", () => {
    const { site } = cap();
    const [r] = findSites(v2, [site]);
    expect(r!.verdict.ok).toBe(true);
    const best = r!.verdict.best!;
    expect(best.func).toBe(damage2);
    expect(best.func).not.toBe(damage1);
    expect(best.memOff).toBe(44);                    // health moved from +0x24 to +0x2c, and we know it now
    expect(best.off).toBe(offOf(v2, damage2, "f32.store offset=44"));
    expect(best.score).toBeGreaterThan(0.75);
    // the competitor functions (heal / hud store or load the same field) are not mistaken for it
    for (const c of r!.cands.slice(1)) expect(c.score).toBeLessThan(best.score - 0.04);
  });

  it("does not pick heal()/hud() although they touch the same field", () => {
    const heal1 = fnByExport(v1, "heal");
    const { site } = captureSite(ctxOf(v1), heal1, offOf(v1, heal1, "f32.store offset=36"));
    const [r] = findSites(v2, [site]);
    expect(r!.verdict.ok).toBe(true);
    expect(r!.verdict.best!.func).toBe(fnByExport(v2, "heal"));
    expect(r!.verdict.best!.memOff).toBe(44);
  });

  it("explains the match token by token (exact / soft / masked / inserted code)", () => {
    const { site } = cap();
    const e = explainSite(ctxOf(v2), site, damage2, offOf(v2, damage2, "f32.store offset=44"));
    expect(e.moved).toBe(true);
    expect(e.memOff).toBe(44);
    const byState = (s: string) => e.rows.filter((r) => r.state === s).length;
    expect(byState("anchor")).toBe(1);
    expect(byState("exact")).toBeGreaterThan(3);
    expect(byState("soft")).toBeGreaterThan(0);        // local indices shifted, the struct offset moved
    expect(e.inserted).toBeGreaterThan(0);              // the instructions the update added
    const str = e.rows.find((r) => r.tok.note === "string")!;
    expect(str.state).toBe("exact");                    // the moved string is recognised by its CONTENT
    const [r] = findSites(v2, [site]);
    expect(Math.abs(e.score - r!.verdict.best!.score)).toBeLessThan(0.02); // explain and the matcher agree
  });

  it("rebasing carries the site onto the new build, and from there back to a third", () => {
    const { site } = cap();
    const [r] = findSites(v2, [site]);
    const b = r!.verdict.best!;
    const { site: s2 } = rebaseSite(ctxOf(v2), site, b.func, b.off);
    expect(s2.id).toBe(site.id);
    expect(s2.gen).toBe(1);
    expect(s2.memOff).toBe(44);
    expect(s2.func).toBe(damage2);
    const [r2] = findSites(v2, [s2]);
    expect(r2!.verdict.best!.score).toBeGreaterThan(0.97);   // perfect in the build it was rebased from
    const [r3] = findSites(v1, [s2]);                         // and still finds the old build: windows are comparable
    expect(r3!.verdict.best!.func).toBe(damage1);
  });

  it("two identical copies of the function (inlining / templates) are reported as ambiguous, never guessed", () => {
    const a = compile(game({ ...V1, hide: true }));
    const fa = fnByName(a, "damage");
    const { site } = captureSite(ctxOf(a), fa, offOf(a, fa, "f32.store offset=36"));
    const v3 = compile(game({ ...UPDATED, dup: true, hide: true }));
    const [r] = findSites(v3, [site]);
    expect(r!.verdict.ok).toBe(false);
    expect(r!.verdict.reason).toMatch(/equally/);
    expect(r!.cands.filter((c) => c.score > 0.7).length).toBeGreaterThanOrEqual(2);
    expect(new Set(r!.cands.slice(0, 2).map((c) => c.func)).size).toBe(2);
  });

  it("…but an export name that only one copy has is evidence, and breaks the tie", () => {
    const v3 = compile(game({ ...UPDATED, dup: true }));   // damage + damage2, both exported under different names
    const { site } = cap();                                 // captured from the function exported as "damage"
    const [r] = findSites(v3, [site]);
    expect(r!.verdict.ok).toBe(true);
    expect(r!.verdict.best!.func).toBe(fnByExport(v3, "damage"));
  });

  it("nothing like it in a different program: not found, with a reason", () => {
    const alien = compile(game({ ...V1, alien: true }));
    const { site } = cap();
    const [r] = findSites(alien, [site]);
    expect(r!.verdict.ok).toBe(false);
    expect(r!.verdict.best).toBeNull();
    expect(r!.verdict.reason).toMatch(/none of the pattern's distinctive|aligned/);
  });

  it("several sites in one pass, and the matcher is resumable in small slices", () => {
    const { site } = cap();
    const heal1 = fnByExport(v1, "heal");
    const s2 = captureSite(ctxOf(v1), heal1, offOf(v1, heal1, "f32.store offset=36")).site;
    const mt = new CodeMatcher(v2, [site, s2]);
    let steps = 0;
    while (!mt.step(0)) { steps++; if (steps > 100000) throw new Error("did not finish"); }
    expect(steps).toBeGreaterThan(1);
    expect(mt.progress).toBe(1);
    const [a, b] = mt.results();
    expect(a!.verdict.best!.func).toBe(damage2);
    expect(b!.verdict.best!.func).toBe(fnByExport(v2, "heal"));
  });

  it("the module is decoded without allocation per function that is not shortlisted (stage 1 only reads)", () => {
    const { site } = cap();
    const mt = new CodeMatcher(v2, [site]);
    mt.run();
    expect(mt.results()[0]!.shortlisted).toBeGreaterThan(0);
    expect(mt.results()[0]!.shortlisted).toBeLessThan(10); // 140 fillers never reach the alignment stage
  });
});

describe("code anchors: data model", () => {
  it("sanitize rejects malformed anchors and keeps good ones", () => {
    const { site } = cap();
    expect(sanitizeAnchor(null)).toBeNull();
    expect(sanitizeAnchor({ v: 2 })).toBeNull();
    const ok = sanitizeAnchor({ v: 1, moduleId: "x", sites: [site, { id: 1 }], minScore: 5, auto: true, gen: 0 });
    expect(ok!.sites.length).toBe(1);
    expect(ok!.minScore).toBe(1);
  });
  it("tally: independent accessors agreeing on one address beat one confident accessor; duplicates of one voter do not add up", () => {
    const b = tally([
      { addr: 0x1000, siteId: "a", weight: 0.7, via: "run" }, { addr: 0x1000, siteId: "a", weight: 0.7, via: "run" },
      { addr: 0x2000, siteId: "b", weight: 0.8, via: "run" },
      { addr: 0x1000, siteId: "c", weight: 0.6, via: "static" },
    ]);
    expect(b[0]!.addr).toBe(0x1000);
    expect(b[0]!.sites.sort()).toEqual(["a", "c"]);
    expect(b[0]!.score).toBeCloseTo(1 - 0.3 * 0.4, 5);
    expect(verdictOf(b, 0.6).ok).toBe(true);
    expect(verdictOf([{ addr: 1, score: 0.8, sites: ["a"], via: ["run"] }, { addr: 2, score: 0.78, sites: ["b"], via: ["run"] }], 0.6).ok).toBe(false);
    expect(verdictOf([], 0.6).ok).toBe(false);
  });
  it("decodeFunc offsets are the ones the Code view / line breakpoints use", () => {
    const df = decodeFunc(ctxOf(v1), damage1, true);
    const i = df.names!.indexOf("f32.store");
    expect(df.offs[i]).toBe(storeOff1);
  });
});

describe("code anchors: a site pinned as a CodeSite round-trips through JSON (storage / messaging)", () => {
  it("JSON round trip keeps matching", () => {
    const { site } = cap();
    const back = JSON.parse(JSON.stringify(site)) as CodeSite;
    const [r] = findSites(v1, [back]);
    expect(r!.verdict.ok).toBe(true);
  });
});
