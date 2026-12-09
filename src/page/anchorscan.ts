/**
 * Time-sliced anchor search. One linear pass over linear memory looks for the seed key (a GUID / id), then every
 * hit is scored against the whole fingerprint (other keys rigidly, shape fields with the allowed slide).
 * Runs in small slices so the app keeps running; can be cancelled; tolerates `memory.grow` between slices.
 */
import { Anchor, CompiledAnchor, compileAnchor, scoreAt } from "../shared/anchor";

export interface AnchorHit {
  /** address of the target value */
  addr: number;
  /** 0..1 */
  score: number;
  /** slide: target − (position the keys alone predict) */
  d: number;
  /** address where the seed key was found */
  seedAt: number;
}

export interface AnchorScanOpts {
  lo?: number;
  hi?: number;
  /** keep at most this many hits */
  maxHits?: number;
  /** stop after this many seed hits (a key that matches everywhere) */
  maxSeedHits?: number;
}

const yieldTick = () => new Promise<void>((r) => setTimeout(r, 0));

export class AnchorScan {
  running = false;
  progress = 0;
  error: string | null = null;
  hits: AnchorHit[] = [];
  /** places where the seed key was found */
  seedHits = 0;
  truncated = false;
  readonly compiled: CompiledAnchor;
  private cancelled = false;

  constructor(private getBuf: () => ArrayBufferLike, anchor: Anchor, private o: AnchorScanOpts = {}) {
    this.compiled = compileAnchor(anchor);
  }

  cancel(): void { this.cancelled = true; }

  /** the minimum score worth showing (weak matches help to diagnose a broken anchor) */
  get keep(): number { return this.compiled.a.minScore * 0.6; }

  async run(budgetMs = 14): Promise<void> {
    this.running = true;
    const c = this.compiled;
    const maxHits = this.o.maxHits ?? 2000;
    const maxSeed = this.o.maxSeedHits ?? 5_000_000;
    const seed = c.seed;
    const byAddr = new Map<number, AnchorHit>();
    try {
      let buf = this.getBuf();
      let len = buf.byteLength;
      let dv = new DataView(buf);
      const lo0 = Math.max(0, Math.floor((this.o.lo ?? 0) / c.align) * c.align);
      const hi0 = Math.min(len, this.o.hi ?? len);
      const step = c.align;
      let u8 = new Uint8Array(buf), u16 = new Uint16Array(buf, 0, len >> 1), u32 = new Uint32Array(buf, 0, len >> 2);
      const refresh = () => {
        const b = this.getBuf();
        if (b === buf) return;
        buf = b; len = b.byteLength; dv = new DataView(b);
        u8 = new Uint8Array(b); u16 = new Uint16Array(b, 0, len >> 1); u32 = new Uint32Array(b, 0, len >> 2);
      };
      const consider = (at: number) => {
        this.seedHits++;
        let best = -1, bd = 0;
        for (const d of c.deltas) {
          const s = scoreAt(c, dv, len, at, d);
          if (s < 0) return; // a rigid key does not match: not this object
          const t = at - seed.f.off + d;
          if (t < 0 || t + 1 > len) continue;
          if (s > best + 1e-9) { best = s; bd = d; }
        }
        if (best < this.keep) return;
        const t = at - seed.f.off + bd;
        const prev = byAddr.get(t);
        if (!prev || best > prev.score) byAddr.set(t, { addr: t, score: best, d: bd, seedAt: at });
        if (byAddr.size > maxHits * 2) this.compact(byAddr, maxHits);
      };

      let i = lo0;
      while (i < hi0 && !this.cancelled) {
        refresh();
        const t0 = performance.now();
        const end = Math.min(hi0, len);
        let n = 0;
        let paused = false;
        // the seed width decides the comparison; every branch is a tight typed-array loop
        if (seed.size === 4 && step === 4) {
          for (; i + 4 <= end; i += 4) { if (u32[i >> 2] === seed.lo) consider(i); if ((++n & 0x3fff) === 0 && performance.now() - t0 > budgetMs) { i += 4; paused = true; break; } }
        } else if (seed.size === 8 && step === 4) {
          for (; i + 8 <= end; i += 4) { if (u32[i >> 2] === seed.lo && u32[(i >> 2) + 1] === seed.hi) consider(i); if ((++n & 0x3fff) === 0 && performance.now() - t0 > budgetMs) { i += 4; paused = true; break; } }
        } else if (seed.size === 2 && step === 2) {
          for (; i + 2 <= end; i += 2) { if (u16[i >> 1] === seed.lo) consider(i); if ((++n & 0x3fff) === 0 && performance.now() - t0 > budgetMs) { i += 2; paused = true; break; } }
        } else {
          // unaligned / byte-granular: compare the first byte, confirm with the full test
          const first = seed.lo & 0xff;
          for (; i + seed.size <= end; i += step) {
            if (u8[i] === first && seed.test(dv, i, len)) consider(i);
            if ((++n & 0x3fff) === 0 && performance.now() - t0 > budgetMs) { i += step; paused = true; break; }
          }
        }
        if (!paused) i = hi0; // the typed-array loops stop short of the end by the seed width: nothing is left to scan
        if (this.seedHits > maxSeed) { this.truncated = true; break; }
        this.progress = hi0 > lo0 ? Math.min(1, (i - lo0) / (hi0 - lo0)) : 1;
        if (i < hi0) await yieldTick();
      }
      this.compact(byAddr, maxHits);
      this.progress = 1;
    } catch (e) {
      this.error = String((e as Error)?.message ?? e);
    } finally {
      this.running = false;
    }
  }

  private compact(m: Map<number, AnchorHit>, max: number): void {
    const arr = [...m.values()].sort((a, b) => b.score - a.score || Math.abs(a.d) - Math.abs(b.d) || a.addr - b.addr);
    if (arr.length > max) { arr.length = max; this.truncated = true; }
    this.hits = arr;
    if (m.size > max) { m.clear(); for (const h of arr) m.set(h.addr, h); }
  }

  /**
   * Is the best candidate good enough to apply without asking? It must reach the anchor's minimum, and must not be
   * tied with a different candidate (a GUID that exists in several places).
   */
  verdict(): { ok: boolean; best: AnchorHit | null; reason: string } {
    const b = this.hits[0] ?? null;
    if (!b) return { ok: false, best: null, reason: this.seedHits ? "the key was found, but nothing around it matched the fingerprint" : "the key was not found in memory" };
    if (b.score < this.compiled.a.minScore) return { ok: false, best: b, reason: `best match ${Math.round(b.score * 100)}% is below the ${Math.round(this.compiled.a.minScore * 100)}% minimum` };
    const second = this.hits.find((h) => h.addr !== b.addr && h.score >= this.compiled.a.minScore);
    if (second && second.score > b.score - 0.05) return { ok: false, best: b, reason: `${this.hits.filter((h) => h.score >= this.compiled.a.minScore).length} candidates match about equally — pick one yourself` };
    return { ok: true, best: b, reason: "" };
  }
}
