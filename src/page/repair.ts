/**
 * Pointer-path repair. After an update an old path `[[base]+o1]+o2` usually breaks in one of two small ways:
 *   1. the static cell moved (a bigger / smaller .data section) but the object layouts are unchanged  → same
 *      offsets, a different base cell;
 *   2. the base is still right but one struct got a field inserted / removed → one or two offsets differ.
 * Given the address the value is at NOW (found with an anchor), this searches exactly those neighbourhoods of the
 * old path, so a stale path can be fixed in milliseconds instead of running a blind multi-level pointer scan.
 */
export interface RepChain { base: number; offsets: number[]; global?: number }
export interface RepairParams {
  chain: RepChain;
  target: number;
  /** static cells that may hold the new root */
  staticLo: number;
  staticHi: number;
  /** offsets may change by up to ± this many bytes (default 0x80) */
  offWindow?: number;
  /** with a changed offset the base may move by up to ± this many bytes (default 0x2000) */
  baseWindow?: number;
  /** at most this many offsets differ from the old path (default 2) */
  maxChanged?: number;
  /** i32 globals usable as roots (for global-rooted paths) */
  globals?: { idx: number; value: number }[];
  maxResults?: number;
  /** safety budget in pointer reads (default 40M) */
  maxSteps?: number;
}
export interface Repaired { chain: RepChain; changes: string[]; cost: number }

const hx = (n: number) => (n < 0 ? "-0x" + (-n).toString(16) : "0x" + n.toString(16));

export function repairChain(buf: ArrayBufferLike, p: RepairParams): { results: Repaired[]; truncated: boolean } {
  const dv = new DataView(buf);
  const len = dv.byteLength;
  const old = p.chain;
  const offW = Math.max(0, Math.min(0x1000, p.offWindow ?? 0x80)) & ~3;
  const baseW = Math.max(0, Math.min(0x100000, p.baseWindow ?? 0x2000)) & ~3;
  const maxCh = Math.max(0, Math.min(3, p.maxChanged ?? 2));
  const maxRes = Math.max(10, Math.min(2000, p.maxResults ?? 200));
  let steps = 0;
  const maxSteps = p.maxSteps ?? 40_000_000;
  let truncated = false;
  const out = new Map<string, Repaired>();
  const key = (c: RepChain) => `${c.global !== undefined ? "g" + c.global : c.base}:${c.offsets.join(",")}`;
  const add = (c: RepChain, changes: string[], cost: number) => {
    const k = key(c);
    const prev = out.get(k);
    if (!prev || cost < prev.cost) out.set(k, { chain: c, changes, cost });
  };
  const u32 = (a: number): number => (a >= 0 && a + 4 <= len ? dv.getUint32(a, true) : -1);
  const n = old.offsets.length;
  if (!n) return { results: [], truncated: false };

  /**
   * walk from the value the root holds; `i` = index of the next offset to apply, `p` = current pointer,
   * `acc` = offsets chosen so far. Up to `left` offsets may deviate from the old ones. The LAST offset is
   * determined by the target, so it only counts as a change when it differs.
   */
  const walk = (p0: number, i: number, acc: number[], left: number, emit: (offs: number[], changed: number[]) => void, changed: number[]): void => {
    if (steps++ > maxSteps) { truncated = true; return; }
    if (i === n - 1) {
      const last = p.target - p0;
      if (last === old.offsets[i]) emit([...acc, last], changed);
      else if (left > 0 && Math.abs(last - old.offsets[i]!) <= offW * 4) emit([...acc, last], [...changed, i]);
      return;
    }
    const base = old.offsets[i]!;
    const v0 = u32(p0 + base);
    if (v0 >= 0x1000) walk(v0, i + 1, [...acc, base], left, emit, changed);
    if (left > 0) for (let d = -offW; d <= offW; d += 4) {
      if (d === 0) continue;
      const v = u32(p0 + base + d);
      if (v >= 0x1000 && v < len) walk(v, i + 1, [...acc, base + d], left - 1, emit, [...changed, i]);
      if (steps > maxSteps) { truncated = true; return; }
    }
  };

  const describe = (offs: number[], changed: number[]) => changed.map((i) => `offset[${i}] ${hx(old.offsets[i]!)} → ${hx(offs[i]!)}`);

  // --- case A: the root moved, offsets unchanged -------------------------------------------------
  if (old.global !== undefined) {
    for (const g of p.globals ?? []) {
      let q = g.value;
      let ok = q >= 0x1000;
      for (let i = 0; ok && i < n - 1; i++) { q = u32(q + old.offsets[i]!); ok = q >= 0x1000; steps++; }
      if (ok && q + old.offsets[n - 1]! === p.target) add({ base: -1, global: g.idx, offsets: [...old.offsets] }, g.idx === old.global ? [] : [`root global $g${old.global} → $g${g.idx}`], g.idx === old.global ? 0 : 500);
    }
  } else {
    const lo = Math.max(0, p.staticLo & ~3), hi = Math.min(len - 4, p.staticHi);
    for (let c = lo; c < hi; c += 4) {
      let q = dv.getUint32(c, true);
      if (q < 0x1000 || q >= len) continue;
      let ok = true;
      for (let i = 0; i < n - 1; i++) { q = u32(q + old.offsets[i]!); if (q < 0x1000) { ok = false; break; } }
      steps += n;
      if (ok && q + old.offsets[n - 1]! === p.target) {
        const shift = c - old.base;
        add({ base: c, offsets: [...old.offsets] }, shift === 0 ? [] : [`base ${hx(old.base)} → ${hx(c)} (${shift > 0 ? "+" : ""}${hx(shift)})`], shift === 0 ? 0 : 1 + Math.abs(shift) / 0x10000);
      }
    }
  }

  // --- case B / C: offsets drifted (optionally with a nearby root) -----------------------------
  const tryRoot = (rootAddr: number | null, g: number | null, p0: number, rootChange: string[], rootCost: number, left: number) => {
    walk(p0, 0, [], left, (offs, changed) => {
      const c: RepChain = g !== null ? { base: -1, global: g, offsets: offs } : { base: rootAddr!, offsets: offs };
      add(c, [...rootChange, ...describe(offs, changed)], rootCost + 100 * changed.length + changed.reduce((s, i) => s + Math.abs(offs[i]! - old.offsets[i]!) / 0x1000, 0));
    }, []);
  };
  if (maxCh > 0) {
    if (old.global !== undefined) {
      const gv = (p.globals ?? []).find((g) => g.idx === old.global);
      if (gv) tryRoot(null, old.global, gv.value, [], 0, maxCh);
    } else {
      // same cell first (all changes allowed), then nearby cells (one change)
      const v0 = u32(old.base);
      if (v0 >= 0x1000) tryRoot(old.base, null, v0, [], 0, maxCh);
      const lo = Math.max(0, old.base - baseW), hi = Math.min(len - 4, old.base + baseW);
      for (let c = lo & ~3; c <= hi; c += 4) {
        if (c === old.base) continue;
        const q = dv.getUint32(c, true);
        if (q < 0x1000 || q >= len) continue;
        const shift = c - old.base;
        tryRoot(c, null, q, [`base ${hx(old.base)} → ${hx(c)} (${shift > 0 ? "+" : ""}${hx(shift)})`], 1 + Math.abs(shift) / 0x10000, 1);
        if (steps > maxSteps) { truncated = true; break; }
      }
    }
  }

  const results = [...out.values()].sort((a, b) => a.cost - b.cost || a.chain.offsets.length - b.chain.offsets.length).slice(0, maxRes);
  return { results, truncated };
}
