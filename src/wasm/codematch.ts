/**
 * Engine of the code anchors (see ../shared/codeanchor.ts for the model).
 *
 *   captureSite   instruction at (func, off) → a CodeSite: tokens around it, each with a mask and a weight
 *   CodeMatcher   searches a (new) module for every site:
 *                   stage 1  ONE streaming pass over all function bodies. Each distinctive token of a site (a struct offset,
 *                            a constant, an imported call, a string) is a "key". A function gets one bit per key it contains;
 *                            the functions holding most keys are shortlisted. (Linear in the module size, no index in memory.)
 *                   stage 2  the shortlisted functions are aligned against the pattern: the best position of the access
 *                            instruction is the one whose neighbourhood aligns with the highest weighted score. Alignment (not
 *                            equality) is what lets the pattern survive instructions the compiler added or removed.
 *   explainSite   token-by-token verdict of a site at one location (for the UI)
 *
 * Everything here is pure (bytes in, data out) and resumable (`step(budgetMs)`), so the page can slice it and tests can
 * run it to completion.
 */
import { ModuleModel, funcDisplayName } from "./module";
import { Reader } from "./leb";
import { decode, newIns, parseBodyHeader, Ins } from "./decode";
import { BY_NAME, OpInfo } from "./opcodes";
import { findStaticLayout } from "./analysis";
import { CodeSite, FnFeat, Mask, Tok, MAX_TOKS, DEFAULT_MIN } from "../shared/codeanchor";

// ---------------------------------------------------------------------------------------------
// hashing
// ---------------------------------------------------------------------------------------------
const fnv = (s: string): number => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h | 0; };
const mix = (a: number, b: number): number => { const h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul((b + 0x7f4a7c15) | 0, 0xc2b2ae35); return (h ^ (h >>> 15)) | 0 || 1; };
const opKey = (op: OpInfo): number => op.prefix * 0x10000 + op.code;

// ---------------------------------------------------------------------------------------------
// module context: everything the tokenizer needs to know about a module (callee identities, static data, strings)
// ---------------------------------------------------------------------------------------------
const VT: Record<number, string> = { 0x7f: "i32", 0x7e: "i64", 0x7d: "f32", 0x7c: "f64", 0x7b: "v128", 0x70: "funcref", 0x6f: "externref" };
const sigText = (p: string[], r: string[]): string => `(${p.join(",")})->${r.join(",")}`;
const ADDR_MIN = 0x10000;

export class ModCtx {
  /** per function index: imported → hash of "module.field"; defined → hash of its signature */
  readonly calleeKey: Int32Array;
  /** per function index: import hash only (0 for defined functions) */
  readonly isImport: Uint8Array;
  readonly typeSig: string[];
  readonly typeHash: Int32Array;
  readonly importName: string[];
  dataLo = 0;
  dataHi = 0;
  private segs: { lo: number; hi: number; at: number }[] = [];
  private strMemo = new Map<number, { h: number; text: string }>();

  constructor(readonly m: ModuleModel) {
    this.typeSig = m.types.map((t) => (t ? sigText(t.params, t.results) : "?"));
    this.typeHash = Int32Array.from(this.typeSig, (s) => fnv("sig:" + s));
    const nf = m.funcTypeIdx.length;
    this.calleeKey = new Int32Array(nf);
    this.isImport = new Uint8Array(nf);
    this.importName = new Array<string>(m.numImportedFuncs).fill("");
    let k = 0;
    for (const imp of m.imports) {
      if (imp.kind !== 0) continue;
      this.importName[k] = `${imp.module}.${imp.field}`;
      this.calleeKey[k] = fnv("imp:" + this.importName[k]) | 1;
      this.isImport[k] = 1;
      k++;
    }
    for (let f = m.numImportedFuncs; f < nf; f++) this.calleeKey[f] = this.typeHash[m.funcTypeIdx[f]!] ?? 0;
    for (const d of m.data) if (d.mode === "active" && d.offset !== null && d.size > 0) this.segs.push({ lo: d.offset >>> 0, hi: (d.offset >>> 0) + d.size, at: d.dataStart });
    this.segs.sort((a, b) => a.lo - b.lo);
    let lo = this.segs.length ? this.segs[0]!.lo : 0x400, hi = this.segs.reduce((x, s) => Math.max(x, s.hi), 0);
    try { const lay = findStaticLayout(m); if (lay.end > hi) hi = lay.end; if (lay.ranges.length) lo = Math.min(lo, ...lay.ranges.map((r) => r.lo)); } catch { /* ignore */ }
    this.dataLo = lo; this.dataHi = hi;
  }

  inData(v: number): boolean { return v >= ADDR_MIN && v >= this.dataLo && v < this.dataHi; }

  /** NUL-terminated printable string at a static address (read from the module's own data segments) */
  str(addr: number): { h: number; text: string } | null {
    if (addr < this.dataLo || addr >= this.dataHi) return null;
    let r = this.strMemo.get(addr);
    if (r === undefined) {
      r = { h: 0, text: "" };
      const seg = this.segs.find((s) => addr >= s.lo && addr < s.hi);
      if (seg) {
        const b = this.m.bytes;
        let i = seg.at + (addr - seg.lo);
        const end = seg.at + (seg.hi - seg.lo);
        let s = "", ok = false;
        for (let n = 0; i < end && n < 64; i++, n++) {
          const c = b[i]!;
          if (c === 0) { ok = true; break; }
          if (!((c >= 0x20 && c < 0x7f) || c === 9 || c === 10 || c === 13)) break;
          s += String.fromCharCode(c);
        }
        if (ok && s.length >= 3) r = { h: fnv("str:" + s) | 1, text: s };
      }
      if (this.strMemo.size > 200000) this.strMemo.clear();
      this.strMemo.set(addr, r);
    }
    return r.h ? r : null;
  }

  funcSig(f: number): string { const t = this.m.types[this.m.funcTypeIdx[f]!]; return t ? sigText(t.params, t.results) : "?"; }
}

const ctxCache = new WeakMap<ModuleModel, ModCtx>();
export const ctxOf = (m: ModuleModel): ModCtx => { let c = ctxCache.get(m); if (!c) ctxCache.set(m, (c = new ModCtx(m))); return c; };

// ---------------------------------------------------------------------------------------------
// classification: how much does an instruction (and its immediate) tell?
// ---------------------------------------------------------------------------------------------
const enum K { NONE, LOCAL, GLOBAL, MEM, I32, STR, ADDR, I64, F32, F64, CALL, CALLIMP, CALLIND, LABEL, BT, BRT }
const MASK_STR: Mask[] = ["x", "s", "m"];

interface Cl { kind: number; w: number; m: 0 | 1 | 2; n: number; k: number; has: boolean; str: string }
const newCl = (): Cl => ({ kind: 0, w: 0, m: 2, n: 0, k: 0, has: false, str: "" });

const baseW = new Map<OpInfo, number>();
function baseWeight(op: OpInfo): number {
  let w = baseW.get(op);
  if (w !== undefined) return w;
  const n = op.name;
  if (n === "end" || n === "else" || n === "nop" || n === "drop" || n === "select" || n === "return" || n === "unreachable") w = 0.3;
  else if (/^f(32|64)\.(add|sub|mul|div|sqrt|min|max|neg|abs|floor|ceil|trunc|nearest|copysign)/.test(n)) w = 1.0;
  else if (/\.(trunc|convert|demote|promote|reinterpret|extend|wrap)/.test(n)) w = 0.9;
  else if (/^memory\.(size|grow|fill|copy|init)/.test(n)) w = 1.2;
  else if (/^i(32|64)\.(eqz|eq|ne|lt|gt|le|ge)/.test(n)) w = 0.7;
  else w = 0.6;
  baseW.set(op, w);
  return w;
}

const dvOf = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

/** fills `o` for the instruction in `ins`; allocation-free (the stage-1 pass calls it for every instruction of the module) */
function classify(ctx: ModCtx, ins: Ins, o: Cl): void {
  const op = ins.op;
  o.k = 0; o.has = true; o.m = 0; o.str = "";
  switch (op.imm) {
    case "": o.kind = K.NONE; o.has = false; o.w = baseWeight(op); o.n = 0; o.m = 2; return;
    case "local": o.kind = K.LOCAL; o.w = 0.5; o.m = 1; o.n = ins.a; return;
    case "global": o.kind = K.GLOBAL; o.w = 0.8; o.m = 2; o.n = ins.a; return;
    case "memarg": case "memarglane": {
      o.kind = K.MEM; o.m = 1;
      const off = ins.offset >>> 0;
      o.n = off | 0;
      o.w = op.access ? (off ? 2.2 : 1.2) : 1;
      o.k = off ? mix(opKey(op), off | 0) : 0;
      return;
    }
    case "i32": {
      const v = ins.num | 0;
      o.n = v;
      if (v === 0 || v === 1 || v === -1) { o.kind = K.I32; o.w = 0.6; o.m = 0; return; }
      const s = v > 0 ? ctx.str(v >>> 0) : null;
      if (s) { o.kind = K.STR; o.w = 3; o.m = 0; o.n = s.h; o.k = mix(0x57, s.h); o.str = s.text; return; }
      if (v > 0 && ctx.inData(v >>> 0)) { o.kind = K.ADDR; o.w = 0.8; o.m = 1; return; }
      o.kind = K.I32; o.w = 1.5; o.m = 0; o.k = mix(0x4c, v);
      return;
    }
    case "i64": {
      const big = ins.big;
      const lo = Number(big & 0xffffffffn) | 0, hi = Number((big >> 32n) & 0xffffffffn) | 0;
      o.kind = K.I64; o.n = mix(lo, hi);
      if (big === 0n || big === 1n || big === -1n) { o.w = 0.6; o.m = 0; return; }
      o.w = 2; o.m = 0; o.k = mix(0x64, o.n);
      return;
    }
    case "f32": {
      const bits = dvOf(ins.bytes!).getInt32(0, true);
      o.kind = K.F32; o.n = bits; o.m = 0;
      if (bits === 0 || bits === 0x3f800000) { o.w = 0.6; return; }
      o.w = 2; o.k = mix(0x32, bits);
      return;
    }
    case "f64": {
      const d = dvOf(ins.bytes!);
      const lo = d.getInt32(0, true), hi = d.getInt32(4, true);
      o.kind = K.F64; o.n = mix(lo, hi); o.m = 0;
      if (lo === 0 && (hi === 0 || hi === 0x3ff00000)) { o.w = 0.6; return; }
      o.w = 2; o.k = mix(0x33, o.n);
      return;
    }
    case "func": {
      const f = ins.a;
      if (op.name === "ref.func") { o.kind = K.CALL; o.w = 0.8; o.m = 2; o.n = 0; return; }
      o.n = ctx.calleeKey[f] ?? 0;
      if (ctx.isImport[f]) { o.kind = K.CALLIMP; o.w = 2.5; o.m = 0; o.k = mix(0x69, o.n); }
      else { o.kind = K.CALL; o.w = 1.5; o.m = 0; }
      return;
    }
    case "callind": o.kind = K.CALLIND; o.w = 1.5; o.m = 0; o.n = ctx.typeHash[ins.a] ?? 0; return;
    case "label": o.kind = K.LABEL; o.w = 0.5; o.m = 1; o.n = ins.a; return;
    case "brtable": o.kind = K.BRT; o.w = 0.6; o.m = 2; o.n = 0; return;
    case "bt": o.kind = K.BT; o.w = 0.4; o.m = 0; o.n = ins.bt | 0; return;
    default: o.kind = K.NONE; o.has = false; o.w = baseWeight(op); o.n = 0; o.m = 2; return;
  }
}

function btText(bt: number): string { return bt === -64 ? "" : bt < 0 ? (VT[bt & 0x7f] ?? "?") : `type ${bt}`; }

/** canonical text of the immediate (display / editing); the number `n` is what actually gets compared */
function immText(ctx: ModCtx, ins: Ins, o: Cl): { imm: string; note?: string } {
  switch (o.kind) {
    case K.LOCAL: return { imm: String(ins.a) };
    case K.GLOBAL: return { imm: `$g${ins.a}` };
    case K.MEM: return { imm: (ins.offset >>> 0) ? "+0x" + (ins.offset >>> 0).toString(16) : "" };
    case K.I32: { const v = ins.num | 0; return { imm: Math.abs(v) >= 0x1000 ? (v < 0 ? "-0x" + (-v).toString(16) : "0x" + v.toString(16)) : String(v) }; }
    case K.STR: return { imm: JSON.stringify(o.str.length > 24 ? o.str.slice(0, 22) + "…" : o.str), note: "string" };
    case K.ADDR: return { imm: "@0x" + (ins.num >>> 0).toString(16), note: "static address" };
    case K.I64: return { imm: String(ins.big) };
    case K.F32: return { imm: String(Math.fround(dvOf(ins.bytes!).getFloat32(0, true))) };
    case K.F64: return { imm: String(dvOf(ins.bytes!).getFloat64(0, true)) };
    case K.CALLIMP: return { imm: ctx.importName[ins.a] ?? "?", note: "imported" };
    case K.CALL: return ins.op.name === "ref.func" ? { imm: "" } : { imm: ctx.funcSig(ins.a), note: funcDisplayName(ctx.m, ins.a) };
    case K.CALLIND: return { imm: ctx.typeSig[ins.a] ?? "?" };
    case K.LABEL: return { imm: String(ins.a) };
    case K.BT: return { imm: btText(ins.bt | 0) };
    default: return { imm: "" };
  }
}

// ---------------------------------------------------------------------------------------------
// decoding a function into parallel arrays
// ---------------------------------------------------------------------------------------------
export interface DecodedFn {
  f: number;
  /** body start in the module (offsets are relative to it: the numbers the Code view shows) */
  start: number;
  n: number;
  ops: Int32Array;
  nums: Int32Array;
  offs: Int32Array;
  feat: FnFeat;
  /** with `withToks` only */
  toks?: Tok[];
  /** 0 none, 1 load, 2 store / rmw */
  acc?: Uint8Array;
  accSize?: Uint8Array;
  names?: string[];
}

export function decodeFunc(ctx: ModCtx, f: number, withToks = false): DecodedFn {
  const m = ctx.m;
  const bi = f - m.numImportedFuncs;
  const body = m.bodies[bi];
  if (!body) throw new RangeError(`function ${f} has no body (imported or out of range)`);
  const h = parseBodyHeader(m.bytes, body.start, body.end);
  const r = new Reader(m.bytes, h.codeStart, body.end);
  const cap = body.end - h.codeStart + 1;
  const ops = new Int32Array(cap), nums = new Int32Array(cap), offs = new Int32Array(cap);
  const toks: Tok[] | undefined = withToks ? [] : undefined;
  const acc = withToks ? new Uint8Array(cap) : undefined, accSize = withToks ? new Uint8Array(cap) : undefined;
  const names: string[] | undefined = withToks ? [] : undefined;
  const imports = new Set<string>(), strs = new Set<number>();
  const ins = newIns();
  const cl = newCl();
  let n = 0;
  while (!r.eof) {
    decode(r, ins);
    classify(ctx, ins, cl);
    ops[n] = opKey(ins.op); nums[n] = cl.n; offs[n] = ins.pos - body.start;
    if (cl.kind === K.CALLIMP) imports.add(ctx.importName[ins.a] ?? "");
    else if (cl.kind === K.STR) strs.add(cl.n);
    if (toks) {
      const t = immText(ctx, ins, cl);
      toks.push({ op: ins.op.name, imm: t.imm, n: cl.n, m: MASK_STR[cl.m]!, w: cl.w, k: cl.k, ...(t.note ? { note: t.note } : {}) });
      names!.push(ins.op.name);
      if (ins.op.access) { acc![n] = ins.op.access.store ? 2 : 1; accSize![n] = ins.op.access.size; }
    }
    n++;
  }
  const ex = m.exports.find((e) => e.kind === 0 && e.index === f);
  const feat: FnFeat = { sig: ctx.funcSig(f), size: body.end - body.start, nIns: n, imports: [...imports].sort().slice(0, 8), strs: [...strs].sort((a, b) => a - b).slice(0, 8), exp: ex?.name ?? "" };
  const out: DecodedFn = { f, start: body.start, n, ops, nums, offs, feat };
  if (toks) { out.toks = toks; out.acc = acc!; out.accSize = accSize!; out.names = names!; }
  return out;
}

// ---------------------------------------------------------------------------------------------
// capture
// ---------------------------------------------------------------------------------------------
export interface CaptureOpts {
  /** instructions kept before / after the access (default 20 / 14) */
  before?: number;
  after?: number;
  /** row address − effective address (default 0) */
  delta?: number;
  id?: string;
  w?: number;
  gen?: number;
}

const newId = () => "cs_" + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3);

export function captureSite(ctx: ModCtx, func: number, off: number, o: CaptureOpts = {}): { site: CodeSite; warnings: string[] } {
  const df = decodeFunc(ctx, func, true);
  const warnings: string[] = [];
  let idx = -1;
  for (let i = 0; i < df.n; i++) if (df.offs[i] === off) { idx = i; break; }
  if (idx < 0) throw new Error(`no instruction at +${off.toString(16)} in function ${func} (is this the module the hit came from?)`);
  if (!df.acc![idx]) {
    // a hit may be reported at the neighbouring instruction (call stack offsets): snap to the closest memory access
    let best = -1;
    for (let d = 1; d <= 3 && best < 0; d++) { if (idx - d >= 0 && df.acc![idx - d]) best = idx - d; else if (idx + d < df.n && df.acc![idx + d]) best = idx + d; }
    if (best < 0) throw new Error(`the instruction at +${off.toString(16)} is not a load or store (${df.names![idx]})`);
    warnings.push(`+${off.toString(16)} is ${df.names![idx]}; using the memory access ${df.names![best]} at +${df.offs[best]!.toString(16)}`);
    idx = best;
  }
  const before = Math.max(0, Math.min(MAX_TOKS - 8, o.before ?? 20)), after = Math.max(0, Math.min(MAX_TOKS - 8, o.after ?? 14));
  const lo = Math.max(0, idx - before), hi = Math.min(df.n, idx + after + 1);
  const toks = df.toks!.slice(lo, hi).map((t) => ({ ...t }));
  const anchorIdx = idx - lo;
  toks[anchorIdx]!.w = 5;
  const a = toks[anchorIdx]!;
  const site: CodeSite = {
    id: o.id ?? newId(), func, off: df.offs[idx]!, name: funcDisplayName(ctx.m, func),
    op: a.op, size: df.accSize![idx]!, kind: df.acc![idx] === 2 ? "store" : "load", memOff: a.n,
    anchorIdx, toks, fn: df.feat, delta: o.delta ?? 0, on: true, w: o.w ?? 0.85, gen: o.gen ?? 0,
  };
  const keys = toks.filter((t) => t.k && t.m !== "m").length;
  if (keys < 2) warnings.push("this pattern has few distinctive instructions (constants, struct offsets, imported calls, strings): it may match many functions — widen the window or pin another accessor");
  if (hi - lo < 8) warnings.push("the function is tiny: the pattern is short");
  return { site, warnings };
}

/** the same site, captured again from a (new) module at the matched location: the signature follows the code across updates */
export function rebaseSite(ctx: ModCtx, old: CodeSite, func: number, off: number): { site: CodeSite; warnings: string[] } {
  return captureSite(ctx, func, off, { before: old.anchorIdx, after: old.toks.length - old.anchorIdx - 1, delta: old.delta, id: old.id, w: old.w, gen: old.gen + 1 });
}

// ---------------------------------------------------------------------------------------------
// scoring a site against a decoded function: alignment
// ---------------------------------------------------------------------------------------------
const INS_PEN = 0.12;
const DEL_PEN = 0.15;
const SOFT = 0.7;
const EXACT_MISS = 0.4;

export interface Compiled {
  s: CodeSite;
  opId: Int32Array;
  n: Int32Array;
  mk: Uint8Array;
  w: Float64Array;
  has: Uint8Array;
  wsum: number;
  a: number;
  keys: number[];
  keyBit: Map<number, number>;
  sigH: number;
  need: number;
}

export function compileSite(s: CodeSite): Compiled {
  const L = s.toks.length;
  const opId = new Int32Array(L), n = new Int32Array(L), mk = new Uint8Array(L), w = new Float64Array(L), has = new Uint8Array(L);
  let wsum = 0;
  const keyW = new Map<number, number>();
  s.toks.forEach((t, i) => {
    const info = BY_NAME.get(t.op);
    opId[i] = info ? opKey(info) : -1;
    n[i] = t.n | 0; mk[i] = t.m === "x" ? 0 : t.m === "s" ? 1 : 2; w[i] = t.w; has[i] = t.imm !== "" ? 1 : 0;
    wsum += t.w;
    if (t.k && t.m !== "m") keyW.set(t.k, Math.max(keyW.get(t.k) ?? 0, t.w));
  });
  const keys = [...keyW].sort((x, y) => y[1] - x[1]).slice(0, 32).map(([k]) => k);
  const keyBit = new Map<number, number>();
  keys.forEach((k, i) => keyBit.set(k, i));
  const need = keys.length === 0 ? 0 : keys.length <= 2 ? 1 : Math.ceil(keys.length * 0.34);
  return { s, opId, n, mk, w, has, wsum, a: s.anchorIdx, keys, keyBit, sigH: fnv("sig:" + s.fn.sig), need };
}

function pairScore(c: Compiled, pi: number, tOp: number, tNum: number): number {
  if (tOp !== c.opId[pi]) return 0;
  const w = c.w[pi]!;
  if (!c.has[pi] || c.mk[pi] === 2 || tNum === c.n[pi]) return w;
  return w * (c.mk[pi] === 1 ? SOFT : EXACT_MISS);
}

/**
 * best[j] = best score of aligning the pattern tokens `order` (in scan order) to the text tokens scanned so far, where
 * the alignment may start anywhere in the text but must end at text position j (tokens between the last aligned one and
 * j are inserted: each costs INS_PEN). `rev` scans the text backwards (used for the part after the access).
 */
function sideDP(c: Compiled, order: number[], tOps: Int32Array, tNums: Int32Array, m: number, rev: boolean): Float64Array {
  const a = order.length;
  const out = new Float64Array(m + 1);
  let prev = new Float64Array(a + 1), cur = new Float64Array(a + 1);
  for (let i = 1; i <= a; i++) prev[i] = prev[i - 1]! - DEL_PEN * c.w[order[i - 1]!]!;
  out[0] = prev[a]!;
  for (let j = 1; j <= m; j++) {
    const ti = rev ? m - j : j - 1;
    const tOp = tOps[ti]!, tNum = tNums[ti]!;
    cur[0] = 0;
    for (let i = 1; i <= a; i++) {
      const p = order[i - 1]!;
      let best = prev[i - 1]! + pairScore(c, p, tOp, tNum);
      const del = cur[i - 1]! - DEL_PEN * c.w[p]!;
      if (del > best) best = del;
      const ins = prev[i]! - INS_PEN;
      if (ins > best) best = ins;
      cur[i] = best;
    }
    out[j] = cur[a]!;
    const t = prev; prev = cur; cur = t;
  }
  return out;
}

const range = (from: number, to: number): number[] => { const r: number[] = []; if (from <= to) for (let i = from; i <= to; i++) r.push(i); else for (let i = from; i >= to; i--) r.push(i); return r; };

export interface Pos { j: number; win: number }

/** best positions of the site's access instruction inside one decoded function (at most `top`, best first) */
export function alignSite(c: Compiled, df: DecodedFn, keep: number, top = 2): Pos[] {
  const m = df.n;
  const aop = c.opId[c.a]!;
  let any = false;
  for (let j = 0; j < m; j++) if (df.ops[j] === aop) { any = true; break; }
  if (!any || c.wsum <= 0) return [];
  const L = sideDP(c, range(0, c.a - 1), df.ops, df.nums, m, false);
  const R = sideDP(c, range(c.s.toks.length - 1, c.a + 1), df.ops, df.nums, m, true);
  const out: Pos[] = [];
  for (let j = 0; j < m; j++) {
    if (df.ops[j] !== aop) continue;
    const tot = L[j]! + pairScore(c, c.a, df.ops[j]!, df.nums[j]!) + R[m - 1 - j]!;
    const win = Math.max(0, tot) / c.wsum;
    if (win >= keep) out.push({ j, win: win > 1 - 1e-9 ? 1 : win });
  }
  out.sort((x, y) => y.win - x.win);
  return out.slice(0, top);
}

const jac = (a: readonly (string | number)[], b: readonly (string | number)[]): number => {
  if (!a.length && !b.length) return 1;
  const sb = new Set(b);
  let inter = 0;
  for (const x of new Set(a)) if (sb.has(x)) inter++;
  return inter / (new Set(a).size + sb.size - inter);
};

/** function-level similarity 0..1 (signature, size, imports, strings, export name); only the parts the site has count */
export function fnSimilarity(a: FnFeat, b: FnFeat): number {
  let s = 0, w = 0;
  const part = (v: number, wt: number) => { s += v * wt; w += wt; };
  const ar = (x: string) => { const [p = "", r = ""] = x.split("->"); return [p.length ? p.split(",").length : 0, r.length ? r.split(",").length : 0]; };
  if (a.sig === b.sig) part(1, 1); else { const [p1, r1] = ar(a.sig), [p2, r2] = ar(b.sig); part(p1 === p2 && r1 === r2 ? 0.4 : 0, 1); }
  part(Math.min(a.size, b.size) / Math.max(1, Math.max(a.size, b.size)), 0.5);
  if (a.imports.length) part(jac(a.imports, b.imports), 1);
  if (a.strs.length) part(jac(a.strs, b.strs), 1.2);
  if (a.exp) part(a.exp === b.exp ? 1 : 0, 1.5);
  return w ? s / w : 0;
}

const WIN_SHARE = 0.85;
export const combine = (win: number, fn: number): number => win * WIN_SHARE + fn * (1 - WIN_SHARE);

// ---------------------------------------------------------------------------------------------
// the matcher
// ---------------------------------------------------------------------------------------------
export interface Cand {
  func: number;
  /** offset of the access instruction (relative to the body start): usable as a line breakpoint site */
  off: number;
  score: number;
  win: number;
  fn: number;
  /** memarg offset of the matched access in THIS module (struct field offsets move between builds) */
  memOff: number;
  name: string;
}
export interface Verdict { ok: boolean; best: Cand | null; reason: string }
export interface SiteResult { id: string; cands: Cand[]; verdict: Verdict; shortlisted: number; keys: number }

export interface MatchOpts {
  minScore?: number;
  /** candidates kept per site */
  maxCands?: number;
  /** functions aligned per site (the best by key hits) */
  shortlist?: number;
}

type Short = { f: number; pc: number; size: number };

export class CodeMatcher {
  progress = 0;
  done = false;
  functions = 0;
  readonly ctx: ModCtx;
  private cs: Compiled[];
  private keyMap = new Map<number, number[]>();
  private short: Short[][];
  private next: number;
  private stage = 1;
  private pending: { f: number; sites: number[] }[] = [];
  private pi = 0;
  private cands: Cand[][];
  private min: number;
  private cap: number;
  private maxC: number;
  private res: SiteResult[] = [];

  constructor(readonly m: ModuleModel, sites: CodeSite[], o: MatchOpts = {}) {
    this.ctx = ctxOf(m);
    this.min = o.minScore ?? DEFAULT_MIN;
    this.cap = o.shortlist ?? 40;
    this.maxC = o.maxCands ?? 6;
    this.cs = sites.map(compileSite);
    this.short = this.cs.map(() => []);
    this.cands = this.cs.map(() => []);
    this.next = m.numImportedFuncs;
    this.functions = m.bodies.length;
    this.cs.forEach((c, si) => c.keys.forEach((k, bit) => { const l = this.keyMap.get(k); const code = (si << 5) | bit; if (l) l.push(code); else this.keyMap.set(k, [code]); }));
  }

  /** run for about `budgetMs`; returns true when finished */
  step(budgetMs = 12): boolean {
    if (this.done) return true;
    const t0 = performance.now();
    if (this.stage === 1) {
      const end = this.m.funcTypeIdx.length;
      let n = 0;
      while (this.next < end) {
        this.scan(this.next++);
        if ((++n & 15) === 0 && performance.now() - t0 > budgetMs) break;
      }
      this.progress = this.functions ? 0.9 * (this.next - this.m.numImportedFuncs) / this.functions : 0.9;
      if (this.next < end) return false;
      this.beginStage2();
    }
    while (this.pi < this.pending.length) {
      this.align(this.pending[this.pi++]!);
      if (performance.now() - t0 > budgetMs) break;
    }
    this.progress = 0.9 + (this.pending.length ? 0.1 * this.pi / this.pending.length : 0.1);
    if (this.pi < this.pending.length) return false;
    this.finish();
    return true;
  }

  run(): SiteResult[] { while (!this.step(1e9)); return this.res; }

  /** stage 1: one function. Bits for the keys it contains, then a shortlist entry per site that has enough of them */
  private scan(f: number): void {
    const m = this.m, ctx = this.ctx;
    const body = m.bodies[f - m.numImportedFuncs];
    if (!body) return;
    const S = this.cs.length;
    const masks = new Int32Array(S);
    try {
      const h = parseBodyHeader(m.bytes, body.start, body.end);
      const r = new Reader(m.bytes, h.codeStart, body.end);
      const ins = newIns();
      const cl = newCl();
      while (!r.eof) {
        decode(r, ins);
        classify(ctx, ins, cl);
        if (cl.k) {
          const hit = this.keyMap.get(cl.k);
          if (hit) for (const code of hit) masks[code >> 5] = masks[code >> 5]! | (1 << (code & 31));
        }
      }
    } catch { return; /* undecodable function */ }
    const size = body.end - body.start;
    for (let si = 0; si < S; si++) {
      const c = this.cs[si]!;
      let pc = 0;
      for (let v = masks[si]! >>> 0; v; v &= v - 1) pc++;
      if (c.keys.length) { if (pc < c.need) continue; }
      else if (!(ctx.typeHash[m.funcTypeIdx[f]!] === c.sigH && Math.abs(size - c.s.fn.size) <= c.s.fn.size * 0.5)) continue;
      const l = this.short[si]!;
      l.push({ f, pc, size });
      if (l.length > this.cap * 4) this.trim(si);
    }
  }

  private trim(si: number): void {
    const want = this.cs[si]!.s.fn.size;
    this.short[si]!.sort((a, b) => b.pc - a.pc || Math.abs(a.size - want) - Math.abs(b.size - want));
    this.short[si]!.length = Math.min(this.short[si]!.length, this.cap);
  }

  private beginStage2(): void {
    const by = new Map<number, number[]>();
    for (let si = 0; si < this.cs.length; si++) {
      this.trim(si);
      for (const s of this.short[si]!) { const l = by.get(s.f); if (l) l.push(si); else by.set(s.f, [si]); }
    }
    this.pending = [...by].map(([f, sites]) => ({ f, sites }));
    this.stage = 2; this.pi = 0;
  }

  private align(p: { f: number; sites: number[] }): void {
    let df: DecodedFn;
    try { df = decodeFunc(this.ctx, p.f); } catch { return; }
    if (df.n > 60000) return;
    for (const si of p.sites) {
      const c = this.cs[si]!;
      const fs = fnSimilarity(c.s.fn, df.feat);
      for (const pos of alignSite(c, df, this.min * 0.5 / WIN_SHARE)) {
        const score = combine(pos.win, fs);
        if (score < this.min * 0.6) continue;
        this.cands[si]!.push({ func: p.f, off: df.offs[pos.j]!, score, win: pos.win, fn: fs, memOff: df.nums[pos.j]!, name: funcDisplayName(this.m, p.f) });
      }
    }
  }

  private finish(): void {
    this.res = this.cs.map((c, si) => {
      const cands = this.cands[si]!.sort((a, b) => b.score - a.score || a.func - b.func || a.off - b.off).slice(0, this.maxC);
      return { id: c.s.id, cands, verdict: verdictFor(cands, this.min, c, this.short[si]!.length), shortlisted: this.short[si]!.length, keys: c.keys.length };
    });
    this.done = true; this.progress = 1;
  }

  results(): SiteResult[] { return this.res; }
}

function verdictFor(cands: Cand[], min: number, c: Compiled, shortlisted: number): Verdict {
  const best = cands[0] ?? null;
  if (!best) return { ok: false, best: null, reason: shortlisted ? "functions with similar constants were found, but none aligned with the pattern" : c.keys.length ? "none of the pattern's distinctive instructions exist in the new build" : "the pattern has no distinctive instruction to search by" };
  if (best.score < min) return { ok: false, best, reason: `best match ${Math.round(best.score * 100)}% is below the ${Math.round(min * 100)}% minimum` };
  const second = cands.find((x) => (x.func !== best.func || x.off !== best.off) && x.score >= min);
  if (second && second.score > best.score - 0.04) return { ok: false, best, reason: `${cands.filter((x) => x.score >= min).length} places match about equally (${best.name} and ${second.name}) — code was duplicated or inlined` };
  return { ok: true, best, reason: "" };
}

/** convenience: match to completion */
export function findSites(m: ModuleModel, sites: CodeSite[], o: MatchOpts = {}): SiteResult[] {
  return new CodeMatcher(m, sites, o).run();
}

// ---------------------------------------------------------------------------------------------
// explain: which tokens matched where
// ---------------------------------------------------------------------------------------------
export interface ExplainRow {
  /** index in site.toks */
  i: number;
  tok: Tok;
  /** exact: equal · soft: same op, immediate differs but tolerated · masked: wildcard · miss: no counterpart */
  state: "exact" | "soft" | "masked" | "miss" | "anchor";
  /** what the new build has there */
  text: string | null;
  off: number | null;
}
export interface Explain { score: number; win: number; fn: number; rows: ExplainRow[]; inserted: number; memOff: number; moved: boolean; feat: FnFeat }

function trace(c: Compiled, order: number[], tIdx: number[], df: DecodedFn): { map: Map<number, number>; ins: number } {
  const a = order.length, m = tIdx.length;
  const H: Float64Array[] = Array.from({ length: a + 1 }, () => new Float64Array(m + 1));
  const D: Uint8Array[] = Array.from({ length: a + 1 }, () => new Uint8Array(m + 1)); // 1 diag, 2 del(pattern), 3 ins(text)
  for (let i = 1; i <= a; i++) { H[i]![0] = H[i - 1]![0]! - DEL_PEN * c.w[order[i - 1]!]!; D[i]![0] = 2; }
  for (let j = 1; j <= m; j++) {
    for (let i = 1; i <= a; i++) {
      const p = order[i - 1]!;
      const t = tIdx[j - 1]!;
      let best = H[i - 1]![j - 1]! + pairScore(c, p, df.ops[t]!, df.nums[t]!), d = 1;
      const del = H[i - 1]![j]! - DEL_PEN * c.w[p]!;
      if (del > best) { best = del; d = 2; }
      const ins = H[i]![j - 1]! - INS_PEN;
      if (ins > best) { best = ins; d = 3; }
      H[i]![j] = best; D[i]![j] = d;
    }
  }
  const map = new Map<number, number>();
  let i = a, j = m, ins = 0;
  while (i > 0) {
    const d = j === 0 ? 2 : D[i]![j]!;
    if (d === 1) { const p = order[i - 1]!, t = tIdx[j - 1]!; map.set(p, pairScore(c, p, df.ops[t]!, df.nums[t]!) > 0 ? t : -2); i--; j--; }
    else if (d === 2) { map.set(order[i - 1]!, -1); i--; }
    else { ins++; j--; }
  }
  return { map, ins };
}

export function explainSite(ctx: ModCtx, site: CodeSite, func: number, off: number): Explain {
  const c = compileSite(site);
  const df = decodeFunc(ctx, func, true);
  let j0 = -1;
  for (let i = 0; i < df.n; i++) if (df.offs[i] === off) { j0 = i; break; }
  if (j0 < 0) throw new Error(`no instruction at +${off.toString(16)} in function ${func}`);
  const a = c.a, b = site.toks.length - a - 1;
  const slackL = a + 16, slackR = b + 16;
  const lo = Math.max(0, j0 - slackL), hi = Math.min(df.n - 1, j0 + slackR);
  const left = trace(c, range(0, a - 1), range(Math.max(lo, 0), j0 - 1), df);
  const right = trace(c, range(site.toks.length - 1, a + 1), range(hi, j0 + 1), df);
  // tIdx for the right side is scanned backwards (hi … j0+1) which is exactly the reverse order the pattern is walked in
  const rows: ExplainRow[] = [];
  let score = 0;
  const one = (i: number, t: number, state?: ExplainRow["state"]) => {
    const tok = site.toks[i]!;
    if (t < 0) { rows.push({ i, tok, state: "miss", text: null, off: null }); if (t === -1) score -= DEL_PEN * c.w[i]!; return; }
    const sc = pairScore(c, i, df.ops[t]!, df.nums[t]!);
    score += sc;
    const tt = df.toks![t]!;
    const st: ExplainRow["state"] = state ?? (tok.imm === "" || tok.m === "m" ? "masked" : df.nums[t] === c.n[i] ? "exact" : "soft");
    rows.push({ i, tok, state: tt.op === tok.op ? st : "miss", text: tokTextOf(tt), off: df.offs[t]! });
  };
  for (let i = 0; i < a; i++) one(i, left.map.get(i) ?? -1);
  one(a, j0, "anchor");
  for (let i = a + 1; i < site.toks.length; i++) one(i, right.map.get(i) ?? -1);
  // inserted text tokens cost, exactly as in the matcher's scorer
  score -= INS_PEN * (left.ins + right.ins);
  const win = Math.max(0, score) / c.wsum;
  const fn = fnSimilarity(site.fn, df.feat);
  const memOff = df.nums[j0]!;
  return { score: combine(win, fn), win, fn, rows, inserted: left.ins + right.ins, memOff, moved: memOff !== site.memOff, feat: df.feat };
}

const tokTextOf = (t: Tok): string => (t.imm ? `${t.op} ${t.imm}` : t.op);
