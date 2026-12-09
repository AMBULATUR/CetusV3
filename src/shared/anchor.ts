/**
 * Anchors: a way to find a value again after the app was UPDATED.
 *
 * A pointer path `[[base]+o1]+o2` dies on every update because the static base moves and/or the object layout
 * changes. An anchor does not describe *how to get there*; it describes *what the surroundings of the value look
 * like*, relative to the value:
 *
 *   key fields   – rigid identity data that is the same in every run and build: GUIDs (u32 / u64), type ids, magic
 *                  numbers. They seed the search (one fast linear scan of memory) and must all match.
 *   shape fields – a fingerprint around the target that tolerates change:
 *                    eq     exact value (enum, constant, flag)
 *                    float  "a sane finite float lives here" – survives any value change (positions, health, …)
 *                    range  number inside [min, max]
 *                    ptr    "a pointer into memory lives here" – survives heap moves and static-base shifts
 *                    any    ignored (volatile / padding)
 *
 * A candidate must carry every key (a gate); its score is how much of the shape fingerprint matches.
 * `slide` lets the target move relative to the keys (a field was inserted / removed between the GUID and the value
 * in the new build): every position within ±slide of the original distance is tried and the best score wins.
 *
 * Everything here is pure (ArrayBuffer in, data out) so it can be unit-tested and used from the page and the UI.
 */
import { ValType, TYPE_INFO, isValType, readVal, writeVal, enc, dec } from "./codec";

export type FieldKind = "eq" | "range" | "float" | "ptr" | "any";
export const FIELD_KINDS: FieldKind[] = ["eq", "float", "range", "ptr", "any"];

export interface AnchorField {
  /** byte offset from the target address (negative = before it) */
  off: number;
  type: ValType;
  kind: FieldKind;
  /** eq: exact value, transport-encoded (u64 as decimal string) */
  value?: number | string;
  min?: number;
  max?: number;
  /** identity field: must match, positions the search (GUIDs…) */
  key: boolean;
  /** weight in the match score */
  w: number;
  on: boolean;
  /** edited by hand: “refine” never rewrites it */
  user?: boolean;
}

export interface Anchor {
  v: 1;
  /** type of the target value itself */
  type: ValType;
  fields: AnchorField[];
  /** the target may sit this many bytes (±) away from where the keys say it should be */
  slide: number;
  /** granularity of the slide (1, 2, 4 or 8) */
  step: number;
  /** minimum match 0..1 for a candidate to be accepted automatically */
  minScore: number;
  /** re-find automatically when the stored path / address stops matching */
  auto: boolean;
  /** how many captures were merged into this anchor */
  samples: number;
  /** alignment of the seed scan (default: natural, at most 4) */
  align?: number;
}

export const W_KEY = 8;
export const W_INT = 1;
export const W_ZERO = 0.3;
export const W_FLOAT = 0.4;
export const W_PTR = 0.5;
export const MAX_FIELDS = 512;
export const MAX_SLIDE = 0x400;

export const fieldSize = (f: Pick<AnchorField, "type" | "kind">): number => TYPE_INFO[f.kind === "ptr" ? "u32" : f.type].size;
export const fmtOff = (n: number): string => (n < 0 ? "-0x" + (-n).toString(16) : "+0x" + n.toString(16));

// ---------------------------------------------------------------------------------------------
// compile
// ---------------------------------------------------------------------------------------------
export interface CField {
  f: AnchorField;
  /** index in anchor.fields */
  idx: number;
  size: number;
  lo: number;
  hi: number;
  test(dv: DataView, at: number, len: number): boolean;
}

export interface CompiledAnchor {
  a: Anchor;
  keys: CField[];
  shape: CField[];
  seed: CField;
  keyW: number;
  shapeW: number;
  /** slide offsets in the order they are tried: 0, +step, −step, +2·step … */
  deltas: number[];
  /** alignment of the seed scan */
  align: number;
}

const scratch = new DataView(new ArrayBuffer(8));
/** raw little-endian words of a value of this type (so equality is bit-exact, also for floats) */
export function rawWords(type: ValType, value: number | string): [number, number] {
  scratch.setUint32(0, 0, true);
  scratch.setUint32(4, 0, true);
  writeVal(scratch, 0, type, dec(type, value));
  return [scratch.getUint32(0, true), scratch.getUint32(4, true)];
}

export const isPtrWord = (w: number, memLen: number): boolean => (w & 3) === 0 && w >= 0x1000 && w < memLen;
/** a 32-bit pattern that reads as a "normal" float of plausible magnitude (≈3e-5 … 1e9) */
export const looksFloatWord = (w: number): boolean => { const e = (w >>> 23) & 0xff; return e >= 0x70 && e <= 0x9d; };

function compileField(f: AnchorField, idx: number): CField {
  const size = fieldSize(f);
  const type: ValType = f.kind === "ptr" ? "u32" : f.type;
  switch (f.kind) {
    case "eq": {
      if (f.value === undefined) throw new Error(`field ${fmtOff(f.off)}: exact fields need a value`);
      const [lo, hi] = rawWords(type, f.value);
      const lmask = size === 1 ? 0xff : size === 2 ? 0xffff : 0xffffffff;
      const l = (lo & lmask) >>> 0;
      return {
        f, idx, size, lo: l, hi,
        test: size === 8 ? (dv, at, len) => at >= 0 && at + 8 <= len && dv.getUint32(at, true) === l && dv.getUint32(at + 4, true) === hi
          : size === 4 ? (dv, at, len) => at >= 0 && at + 4 <= len && dv.getUint32(at, true) === l
          : size === 2 ? (dv, at, len) => at >= 0 && at + 2 <= len && dv.getUint16(at, true) === l
          : (dv, at, len) => at >= 0 && at + 1 <= len && dv.getUint8(at) === l,
      };
    }
    case "range": {
      const min = Number(f.min ?? -Infinity), max = Number(f.max ?? Infinity);
      if (Number.isNaN(min) || Number.isNaN(max)) throw new Error(`field ${fmtOff(f.off)}: bad range`);
      return { f, idx, size, lo: 0, hi: 0, test: (dv, at, len) => { if (at < 0 || at + size > len) return false; const v = Number(readVal(dv, at, type)); return v >= min && v <= max; } };
    }
    case "float": {
      const t: ValType = type === "f64" ? "f64" : "f32";
      return { f, idx, size: TYPE_INFO[t].size, lo: 0, hi: 0, test: (dv, at, len) => { if (at < 0 || at + TYPE_INFO[t].size > len) return false; const v = Number(readVal(dv, at, t)); return Number.isFinite(v) && (v === 0 || (Math.abs(v) >= 1e-12 && Math.abs(v) <= 1e12)); } };
    }
    case "ptr":
      return { f, idx, size: 4, lo: 0, hi: 0, test: (dv, at, len) => at >= 0 && at + 4 <= len && isPtrWord(dv.getUint32(at, true), len) };
    default:
      return { f, idx, size, lo: 0, hi: 0, test: () => true };
  }
}

const trivial = (c: CField): boolean => (c.lo === 0 && c.hi === 0) || (c.size === 8 ? c.lo === 0xffffffff && c.hi === 0xffffffff : c.lo === (c.size === 4 ? 0xffffffff : c.size === 2 ? 0xffff : 0xff));

/** validate (the anchor comes from storage / messaging) and prepare for searching */
export function compileAnchor(a: Anchor): CompiledAnchor {
  if (!a || a.v !== 1 || !Array.isArray(a.fields)) throw new Error("not an anchor");
  if (!isValType(a.type)) throw new Error("anchor: bad target type");
  const norm = a.fields.slice(0, MAX_FIELDS).map((f, i) => {
    if (!f || !isValType(f.type) || !Number.isInteger(f.off) || Math.abs(f.off) > (1 << 20) || !FIELD_KINDS.includes(f.kind)) throw new Error(`anchor: field ${i} is malformed`);
    const w = Number.isFinite(f.w) && f.w > 0 ? Math.min(f.w, 100) : 1;
    return compileField({ ...f, w, ...(f.kind === "ptr" ? { type: "u32" as ValType } : {}) }, i);
  });
  const active = norm.filter((c) => c.f.on && c.f.kind !== "any");
  let keys = active.filter((c) => c.f.key);
  for (const k of keys) if (k.f.kind !== "eq") throw new Error(`key field ${fmtOff(k.f.off)} must be an exact (eq) field`);
  let shape = active.filter((c) => !c.f.key);
  if (!keys.length) {
    // no GUID given: the most distinctive exact field of the fingerprint seeds the search
    const cand = shape.filter((c) => c.f.kind === "eq" && c.size >= 4 && !trivial(c)).sort((x, y) => y.size - x.size || y.f.w - x.f.w)[0];
    if (!cand) throw new Error("the anchor needs at least one exact, distinctive field to search by (a GUID / id / magic number). Mark one as a key.");
    keys = [cand];
    shape = shape.filter((c) => c !== cand);
  }
  const seed = [...keys].sort((x, y) => Number(trivial(x)) - Number(trivial(y)) || y.size - x.size)[0]!;
  if (trivial(seed)) throw new Error("the only key is 0 / -1: that matches everywhere. Use a GUID or another distinctive value as a key.");
  const keyW = keys.reduce((s, c) => s + c.f.w, 0);
  const shapeW = shape.reduce((s, c) => s + c.f.w, 0);
  const slide = Math.max(0, Math.min(MAX_SLIDE, Math.floor(a.slide) || 0));
  const step = [1, 2, 4, 8].includes(a.step) ? a.step : 4;
  const deltas = [0];
  for (let d = step; d <= slide; d += step) deltas.push(d, -d);
  const align = [1, 2, 4].includes(a.align ?? 0) ? a.align! : Math.min(seed.size, 4);
  return { a, keys, shape, seed, keyW, shapeW, deltas, align };
}

// ---------------------------------------------------------------------------------------------
// scoring
// ---------------------------------------------------------------------------------------------
/**
 * Score of the target being `seedAddr − seed.off + d`, given that the seed key was found at `seedAddr`.
 * Keys are rigid (positioned from the seed) and are a GATE: all must match, otherwise −1. The score is then the
 * weighted fraction of the shape fields (positioned from the target) that match, so "the GUID is there but nothing
 * around it looks right" scores 0, never a passing mark. With no shape fields at all, a key match scores 1.
 */
export function scoreAt(c: CompiledAnchor, dv: DataView, len: number, seedAddr: number, d = 0): number {
  for (const k of c.keys) if (!k.test(dv, seedAddr + (k.f.off - c.seed.f.off), len)) return -1;
  if (c.shapeW <= 0) return 1;
  const t = seedAddr - c.seed.f.off + d;
  let got = 0;
  for (const s of c.shape) if (s.test(dv, t + s.f.off, len)) got += s.f.w;
  const r = got / c.shapeW;
  return r > 1 - 1e-9 ? 1 : r; // (sums of 0.4 / 0.3 weights are not exact in floating point)
}

/** best score for "the target is at t" (tries every allowed slide) */
export function verifyAt(c: CompiledAnchor, dv: DataView, len: number, t: number): { score: number; d: number } {
  let best = -1, bd = 0;
  for (const d of c.deltas) {
    const s = scoreAt(c, dv, len, t - d + c.seed.f.off, d);
    if (s > best + 1e-9) { best = s; bd = d; }
  }
  return { score: best, d: bd };
}

/** per-field verdicts at t (index = anchor.fields index; null = not part of the score) */
export function explainAt(c: CompiledAnchor, dv: DataView, len: number, t: number): { score: number; d: number; flags: (boolean | null)[] } {
  const v = verifyAt(c, dv, len, t);
  const flags: (boolean | null)[] = new Array(c.a.fields.length).fill(null);
  const seedAddr = t - v.d + c.seed.f.off;
  for (const k of c.keys) flags[k.idx] = k.test(dv, seedAddr + (k.f.off - c.seed.f.off), len);
  for (const s of c.shape) flags[s.idx] = s.test(dv, t + s.f.off, len);
  return { ...v, flags };
}

// ---------------------------------------------------------------------------------------------
// capture / refine
// ---------------------------------------------------------------------------------------------
export interface KeySpec { off: number; type: ValType }
export interface CaptureOpts {
  before?: number;
  after?: number;
  /** identity fields (GUIDs) as offsets from the target */
  keys?: KeySpec[];
  /** merge this capture into an existing anchor (bytes that differ between captures stop being exact) */
  merge?: Anchor | null;
  slide?: number;
  minScore?: number;
}

type Sample = { kind: "ptr" | "float" | "eq"; w: number };
const clampInt = (n: unknown, lo: number, hi: number, d: number): number => { const v = Math.floor(Number(n)); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };

function classify(w: number, memLen: number): Sample {
  if (isPtrWord(w, memLen)) return { kind: "ptr", w };
  if (looksFloatWord(w)) return { kind: "float", w };
  return { kind: "eq", w };
}

function fromSample(off: number, s: Sample): AnchorField {
  if (s.kind === "ptr") return { off, type: "u32", kind: "ptr", key: false, w: W_PTR, on: true };
  if (s.kind === "float") return { off, type: "f32", kind: "float", value: s.w, key: false, w: W_FLOAT, on: true };
  return { off, type: "u32", kind: "eq", value: s.w, key: false, w: s.w === 0 || s.w === 0xffffffff ? W_ZERO : W_INT, on: true };
}

/** the same word seen in a second capture: what stays the same stays exact; what changes becomes a shape */
function mergeField(e: AnchorField, s: Sample): AnchorField {
  if (e.user || e.key || e.kind === "any") return e;
  if (e.kind === "ptr") return s.kind === "ptr" ? e : { ...e, kind: "any" };
  if (e.kind === "float") {
    const { value: seen, ...rest } = e;
    if (!(s.kind === "float" || (s.kind === "eq" && looksFloatWord(s.w)))) return { ...rest, kind: "any" };
    // identical in both captures: a constant (max health, scale …) → exact; different: a moving float → stays a shape
    if (seen !== undefined && (Number(seen) >>> 0) === s.w) return { ...rest, type: "u32", kind: "eq", value: s.w, w: W_INT };
    return rest;
  }
  if (e.kind === "eq" && e.type === "u32" && e.value !== undefined) {
    const ew = Number(e.value) >>> 0;
    if (ew === s.w) return e;
    const { value: _v, ...rest } = e;
    void _v;
    if (s.kind === "ptr" && (ew & 3) === 0 && ew >= 0x1000) return { ...rest, kind: "ptr", w: W_PTR };
    if (looksFloatWord(ew) && looksFloatWord(s.w)) return { ...rest, kind: "float", type: "f32", w: W_FLOAT };
    return { ...rest, kind: "any" };
  }
  return e;
}

export function captureAnchor(buf: ArrayBufferLike, addr: number, type: ValType, o: CaptureOpts = {}): { anchor: Anchor; warnings: string[] } {
  const dv = new DataView(buf);
  const len = dv.byteLength;
  const tSize = TYPE_INFO[type].size;
  if (!Number.isInteger(addr) || addr < 0 || addr + tSize > len) throw new Error("the address is outside memory");
  const warnings: string[] = [];
  const before = clampInt(o.before, 0, 0x4000, 0x30) & ~3;
  const after = clampInt(o.after, 0, 0x4000, 0x30) & ~3;
  const old = o.merge && o.merge.v === 1 ? o.merge : null;

  const byKey = new Map<string, AnchorField>();
  const k = (off: number, size: number) => `${off}:${size}`;
  for (const f of old?.fields ?? []) byKey.set(k(f.off, fieldSize(f)), { ...f });

  // identity fields requested now (or kept from the anchor being refined)
  for (const ks of o.keys ?? []) {
    if (!isValType(ks.type) || !Number.isInteger(ks.off)) { warnings.push("ignored a malformed key"); continue; }
    const size = TYPE_INFO[ks.type].size;
    const at = addr + ks.off;
    if (at < 0 || at + size > len) { warnings.push(`key ${fmtOff(ks.off)} is outside memory`); continue; }
    const value = enc(readVal(dv, at, ks.type));
    const prev = byKey.get(k(ks.off, size));
    if (prev && prev.kind === "eq" && prev.key && String(prev.value) !== String(value)) warnings.push(`key ${fmtOff(ks.off)} differs from the stored one (${String(prev.value)} → ${String(value)}): this is probably a different object`);
    byKey.set(k(ks.off, size), { off: ks.off, type: ks.type, kind: "eq", value, key: true, w: W_KEY, on: true, user: true });
  }
  if (old) {
    for (const f of old.fields) {
      if (!f.key || f.kind !== "eq" || f.value === undefined || (o.keys ?? []).some((x) => x.off === f.off)) continue;
      const at = addr + f.off, size = fieldSize(f);
      if (at < 0 || at + size > len) continue;
      const now = enc(readVal(dv, at, f.type));
      if (String(now) !== String(f.value)) warnings.push(`key ${fmtOff(f.off)} is ${String(now)} here but ${String(f.value)} in the anchor: wrong address, or a different object`);
    }
  }

  // spans that must not be re-learned as ordinary words
  const spans: [number, number][] = [[0, tSize]];
  for (const f of byKey.values()) if (f.key || f.user) spans.push([f.off, f.off + fieldSize(f)]);
  const overlaps = (a: number, b: number) => spans.some(([x, y]) => a < y && b > x);

  for (let off = -before; off < after; off += 4) {
    if (overlaps(off, off + 4)) continue;
    const at = addr + off;
    if (at < 0 || at + 4 > len) continue;
    const s = classify(dv.getUint32(at, true), len);
    const key = k(off, 4);
    const e = byKey.get(key);
    byKey.set(key, e ? mergeField(e, s) : fromSample(off, s));
  }

  // the target itself is volatile by definition: its value is never compared. A float target must still be a sane float
  // (that rules out look-alike positions); an integer target is listed but not scored (switch it on in the table if you want)
  const tk = k(0, tSize);
  if (!byKey.has(tk)) byKey.set(tk, { off: 0, type, kind: TYPE_INFO[type].float ? "float" : "any", key: false, w: W_FLOAT, on: true });

  const fields = [...byKey.values()].sort((a, b) => a.off - b.off).slice(0, MAX_FIELDS);
  const anchor: Anchor = {
    v: 1, type, fields,
    slide: clampInt(o.slide ?? old?.slide, 0, MAX_SLIDE, 0),
    step: old?.step ?? 4,
    minScore: Math.max(0.05, Math.min(1, Number(o.minScore ?? old?.minScore ?? 0.6) || 0.6)),
    auto: old?.auto ?? true,
    samples: (old?.samples ?? 0) + 1,
    ...(old?.align !== undefined ? { align: old.align } : {}),
  };
  if (!fields.some((f) => f.key)) warnings.push("no key field yet — mark a GUID / id near the value as a key (Keys box), or the best exact field is used to search");
  return { anchor, warnings };
}

// ---------------------------------------------------------------------------------------------
// helpers for the UI
// ---------------------------------------------------------------------------------------------
function parseOff(s: string): number {
  const t = s.trim().replace(/_/g, "");
  const m = /^([+-])?\s*(0x[0-9a-f]+|\d+)$/i.exec(t);
  if (!m) throw new Error(`"${s}" is not an offset`);
  const v = /^0x/i.test(m[2]!) ? parseInt(m[2]!, 16) : parseInt(m[2]!, 10);
  return m[1] === "-" ? -v : v;
}

/** "-0x20:u64, 0x10:u32, @0x4a10:u64" — offsets from the target, or `@` + absolute address */
export function parseKeySpecs(text: string, target: number): KeySpec[] {
  const out: KeySpec[] = [];
  for (const tok of text.split(/[,;\s]+/).filter(Boolean)) {
    const [pos, ty = "u32"] = tok.split(":");
    if (!isValType(ty)) throw new Error(`"${ty}" is not a type (use u32, u64, i32, f32 …)`);
    const off = pos!.startsWith("@") ? parseOff(pos!.slice(1)) - target : parseOff(pos!);
    out.push({ off, type: ty });
  }
  return out;
}

/** words around `addr` that look like identifiers (high-entropy u64 / u32 that are neither pointers nor floats) */
export function suggestKeys(buf: ArrayBufferLike, addr: number, before = 0x80, after = 0x100): { off: number; type: "u64" | "u32"; value: string }[] {
  const dv = new DataView(buf);
  const len = dv.byteLength;
  const out: { off: number; type: "u64" | "u32"; value: string; score: number }[] = [];
  const entropy = (bytes: number[]) => new Set(bytes).size;
  for (let off = -(before & ~3); off < (after & ~3); off += 4) {
    const at = addr + off;
    if (at < 0 || at + 4 > len) continue;
    const lo = dv.getUint32(at, true);
    const hi = at + 8 <= len ? dv.getUint32(at + 4, true) : 0;
    const asBytes = (w: number) => [w & 255, (w >>> 8) & 255, (w >>> 16) & 255, w >>> 24];
    const plain = (w: number) => isPtrWord(w, len) || looksFloatWord(w) || w < 0x10000 || w === 0xffffffff;
    if (hi && !plain(lo) && !plain(hi) && entropy([...asBytes(lo), ...asBytes(hi)]) >= 6 && ((addr + off) & 7) === 0) out.push({ off, type: "u64", value: ((BigInt(hi) << 32n) | BigInt(lo)).toString(), score: 10 });
    else if (!plain(lo) && entropy(asBytes(lo)) >= 3 && lo >= 0x01000000) out.push({ off, type: "u32", value: String(lo), score: 1 });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 12).map(({ off, type, value }) => ({ off, type, value }));
}

export function anchorSummary(a: Anchor): string {
  const keys = a.fields.filter((f) => f.key && f.on).length;
  const shape = a.fields.filter((f) => !f.key && f.on && f.kind !== "any").length;
  return `${keys} key${keys === 1 ? "" : "s"} · ${shape} shape field${shape === 1 ? "" : "s"}${a.slide ? ` · slide ±0x${a.slide.toString(16)}` : ""} · ${Math.round(a.minScore * 100)}% min`;
}
