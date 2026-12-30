import { NativeModule } from "./native";
import { ModuleModel, parseModule } from "../wasm/module";
import { moduleIdentity } from "../decomp/annotations";
import { rewriteModule, RewriteResult, FunctionPatch, InstrumentConfig, BpRequest, CTRL } from "../wasm/rewrite";
import { fromHex, fromBase64 } from "../wasm/leb";
import { Analysis, analyze } from "../wasm/analysis";
import { CodeMatcher, SiteResult } from "../wasm/codematch";
import { CodeAnchor, sitesOn } from "../shared/codeanchor";

/**
 * Extra guard on top of the user's reservation: an imported memory arrives populated by the application, so the
 * block is refused if the memory object is not at hand or the range already holds data. Zero bytes alone never
 * permit anything - they do not show that the application will not use the range later.
 */
function importedMemoryFree(model: ModuleModel | null, imports: unknown, ctrl: number): boolean {
  try {
    const imp = model?.imports.find((i) => i.kind === 2);
    if (!imp || !imports || typeof imports !== "object") return false;
    const mem = (imports as any)[imp.module]?.[imp.field];
    if (!(mem instanceof WebAssembly.Memory)) return false;
    const buf = mem.buffer;
    if (ctrl < 0 || ctrl + CTRL.SIZE > buf.byteLength) return false;
    const u8 = new Uint8Array(buf, ctrl, CTRL.SIZE);
    for (let i = 0; i < u8.length; i++) if (u8[i] !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

export interface StoredFunctionPatch {
  index: number | string;
  /** v2: hex of instruction bytes */
  code?: string;
  /** v2: hex of locals vector (count + entries) */
  locals?: string;
  /** legacy: instruction bytes (array / object with numeric keys / base64 string) */
  bytes?: unknown;
}
export interface StoredPatch {
  name: string;
  url: string;
  enabled: boolean;
  functionPatches?: StoredFunctionPatch[];
  index?: number | string;
  bytes?: unknown;
}

export interface PageConfig {
  enabled: boolean;
  instrument: InstrumentConfig;
  patches: StoredPatch[];
  pauseOnHit: boolean;
  logLevel: number;
  /** line breakpoints saved for this page (compiled in at load time) */
  lineBps: { func: number; off: number; enabled: boolean; cond?: string; pause?: boolean }[];
  /**
   * Where threaded (shared-memory) modules keep their watch table: an 8-byte aligned address the USER reserved.
   * Absent or 0 = never write one (no address can be proven unused from the module or from its current contents).
   */
  sharedCtrl?: number;
  /** code anchors of this page's cheat-table rows: when the module changed they are searched for at load time */
  codeAnchors?: { bid: string; anchor: CodeAnchor }[];
}

export const DEFAULT_CONFIG: PageConfig = {
  enabled: true,
  instrument: { slots: 8, write: true, read: true, funcHooks: true, funcSlots: 8 },
  patches: [],
  pauseOnHit: false,
  logLevel: 0,
  lineBps: [],
};

function legacyBytes(b: unknown): Uint8Array {
  if (b instanceof Uint8Array) return b;
  if (Array.isArray(b)) return Uint8Array.from(b as number[]);
  if (typeof b === "string") {
    try { return fromBase64(b); } catch { return fromHex(b); }
  }
  if (b && typeof b === "object") return Uint8Array.from(Object.values(b as Record<string, number>));
  throw new Error("unrecognised patch byte format");
}

export function collectPatches(list: StoredPatch[]): FunctionPatch[] {
  const out: FunctionPatch[] = [];
  for (const p of list) {
    if (!p.enabled) continue;
    const fps = p.functionPatches ?? (p.index !== undefined ? [{ index: p.index, bytes: p.bytes }] : []);
    for (const fp of fps) {
      const index = Number(fp.index);
      if (!Number.isInteger(index) || index < 0) continue;
      const code = fp.code !== undefined ? fromHex(fp.code) : legacyBytes(fp.bytes);
      out.push({ index, code, locals: fp.locals ? fromHex(fp.locals) : null });
    }
  }
  return out;
}

let nextModuleId = 1;

export class ModuleRec {
  id = nextModuleId++;
  model: ModuleModel | null = null;
  orig: Uint8Array;
  out: Uint8Array;
  rr: RewriteResult | null = null;
  error: string | null = null;
  notes: string[] = [];
  private _analysis: Analysis | null = null;
  userNames = new Map<number, string>();
  /** patches this record was built with (the worker-safe plain build re-applies them) */
  patchList: FunctionPatch[] = [];
  /**
   * Module handed to Web Workers. For threaded builds this is the import-free "worker-safe" instrumented
   * module (watchpoints armed in shared memory fire inside workers); otherwise the plain original.
   */
  plain: WebAssembly.Module | null = null;
  /** what `plain` is: "instrumented" (ring-buffer build) or "plain" */
  plainKind: "instrumented" | "plain" | null = null;
  instrument: InstrumentConfig | null = null;
  sharedCtrl: number = CTRL.DEFAULT_ADDR;
  /** pending async compile of the plain build (sync compile is capped at 8 MB on the main thread) */
  plainP: Promise<WebAssembly.Module | null> | null = null;
  /** code-anchor sites matched against this module at load time (site id → result) */
  codeMatches = new Map<string, SiteResult>();
  /** line breakpoints that were added only to learn the address behind a code anchor ("func:off") */
  codeBps = new Set<string>();

  /** imported memory 0 was handed to us and the control block range in it is all zero (see sharedUnsupported) */
  importedFree = false;

  constructor(bytes: Uint8Array, cfg: PageConfig, imports?: unknown) {
    this.orig = bytes.slice();
    this.out = this.orig;
    if (!cfg.enabled) { this.notes.push("Cetus disabled by settings"); this.tryParse(); return; }
    let patches: FunctionPatch[] = [];
    try { patches = collectPatches(cfg.patches); } catch (e) { this.notes.push("patch error: " + (e as Error).message); }
    this.patchList = patches;
    this.instrument = cfg.instrument;
    this.sharedCtrl = cfg.sharedCtrl ?? CTRL.DEFAULT_ADDR;
    try {
      this.model = parseModule(this.orig);
      this.notes.push(...this.model.warnings);
    } catch (e) {
      this.error = "parse failed: " + (e as Error).message;
      return;
    }
    const reserved = !!cfg.sharedCtrl;
    this.importedFree = reserved && importedMemoryFree(this.model, imports, this.sharedCtrl);
    if (!reserved && this.model.memories[0]?.limits.shared) this.notes.push("watchpoints do not reach Web Workers: no shared-memory block is reserved (Tools)");
    const bps: BpRequest[] = (cfg.lineBps ?? []).map((b) => ({ func: b.func, off: b.off, enabled: b.enabled }));
    this.matchCodeAnchors(cfg, bps);
    const attempts: { label: string; cfg: InstrumentConfig | null; patches: FunctionPatch[]; bps: BpRequest[] }[] = [
      { label: "full instrumentation", cfg: cfg.instrument, patches, bps },
      { label: "without read hooks", cfg: { ...cfg.instrument, read: false }, patches, bps },
      { label: "without line breakpoints", cfg: cfg.instrument, patches, bps: [] },
      { label: "without instrumentation", cfg: null, patches, bps: [] },
      { label: "without patches", cfg: null, patches: [], bps: [] },
    ];
    for (const a of attempts) {
      try {
        const rr = rewriteModule(this.model, { instrument: a.cfg, patches: a.patches, bps: a.bps, shared: reserved ? { ctrl: this.sharedCtrl, reserved, importedMemoryFree: this.importedFree } : null });
        if (!WebAssembly.validate(rr.bytes as BufferSource)) {
          let why = "validation failed";
          try { new NativeModule(rr.bytes as BufferSource); } catch (e) { why = (e as Error).message; }
          throw new Error(why);
        }
        this.rr = rr;
        this.out = rr.bytes;
        this.error = null;
        this.notes.push(...rr.warnings);
        if (a.label !== "full instrumentation") this.notes.push(`fell back to: ${a.label}`);
        return;
      } catch (e) {
        this.notes.push(`${a.label} failed: ${(e as Error).message}`);
        this.error = `${a.label} failed: ${(e as Error).message}`;
      }
    }
    this.out = this.orig;
    this.rr = null;
  }

  /**
   * Code anchors: if this is not the module the sites were captured from, find where their accessor instructions are
   * now and compile a line breakpoint into each. The breakpoint reports the effective address the first time the game
   * runs that code: that is the address of the value in this build. Bounded; never blocks the load for long.
   */
  private matchCodeAnchors(cfg: PageConfig, bps: BpRequest[]): void {
    const list = (cfg.codeAnchors ?? []).filter((c) => c.anchor.auto !== false && c.anchor.moduleId !== this.moduleId());
    if (!list.length || !this.model) return;
    const t0 = performance.now();
    try {
      const sites = list.flatMap((c) => sitesOn(c.anchor).map((s) => ({ s, min: c.anchor.minScore })));
      const mt = new CodeMatcher(this.model, sites.map((x) => x.s), { minScore: Math.min(...sites.map((x) => x.min)) });
      while (!mt.step(50)) if (performance.now() - t0 > 8000) { this.notes.push("code anchors: search stopped after 8 s — open the 🧬 dialog to run it in the background"); return; }
      const have = new Set(bps.map((b) => `${b.func}:${b.off}`));
      let added = 0, matched = 0;
      for (const r of mt.results()) {
        this.codeMatches.set(r.id, r);
        const min = sites.find((x) => x.s.id === r.id)?.min ?? 0.6;
        const good = r.cands.filter((c) => c.score >= min * 0.9).slice(0, r.verdict.ok ? 1 : 3);
        if (good.length) matched++;
        for (const c of good) {
          const k = `${c.func}:${c.off}`;
          if (have.has(k) || bps.length >= CTRL.MAX_BPS) continue;
          have.add(k); this.codeBps.add(k); added++;
          bps.push({ func: c.func, off: c.off, enabled: true });
        }
      }
      this.notes.push(`code anchors: ${matched}/${sites.length} accessor(s) found in the new build (${Math.round(performance.now() - t0)} ms), ${added} breakpoint(s) armed`);
    } catch (e) {
      this.notes.push("code anchors failed: " + (e as Error).message);
    }
  }

  private tryParse(): void {
    try { this.model = parseModule(this.orig); } catch { /* ignore */ }
  }

  get analysis(): Analysis {
    if (!this._analysis) this._analysis = analyze(this.model!);
    return this._analysis;
  }

  private _id: string | null = null;
  /** identity of the ORIGINAL module bytes (annotations are keyed by it; instrumentation never changes it) */
  moduleId(): string { return (this._id ??= moduleIdentity(this.orig)); }

  get K(): number { return this.rr?.K ?? 0; }

  /**
   * Bytes for the module that Web Workers receive via postMessage. Workers run no Cetus code, so the module
   * must not import `__cetus`. If the main build keeps its watch table in shared memory we can still give
   * workers an instrumented build (hits go to the ring buffer); otherwise they get the plain module.
   */
  workerBytes(): { bytes: Uint8Array; instrumented: boolean } {
    if (this.model && this.rr?.shared && this.instrument) {
      try {
        const rr = rewriteModule(this.model, { instrument: { ...this.instrument, funcHooks: false }, patches: this.patchList, bps: this.rr.bp.reqs, shared: { ctrl: this.rr.shared.ctrl, ring: true, reserved: true, importedMemoryFree: this.importedFree } });
        if (rr.shared?.ring && rr.K === 0 && WebAssembly.validate(rr.bytes as BufferSource)) return { bytes: rr.bytes, instrumented: true };
        this.notes.push("worker-safe instrumented build was not produced; workers get the plain module");
      } catch (e) {
        this.notes.push("worker-safe build failed: " + (e as Error).message);
      }
    }
    let bytes: Uint8Array = this.orig;
    if (this.patchList.length && this.model) {
      try { bytes = rewriteModule(this.model, { instrument: null, patches: this.patchList }).bytes; } catch { bytes = this.orig; }
    }
    return { bytes, instrumented: false };
  }
}
