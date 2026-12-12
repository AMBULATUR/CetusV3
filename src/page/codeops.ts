/**
 * Page side of the code anchors: collect accessors of a value, capture sites, search the running module, and turn
 * matched instructions into addresses. Engine: ../wasm/codematch.ts · address forms: ../wasm/codeaddr.ts
 */
import type { CetusInstance } from "./instance";
import { CodeMatcher, SiteResult, Cand, ctxOf, captureSite, rebaseSite, explainSite, decodeFunc } from "../wasm/codematch";
import { addrForm, formText, AddrForm } from "../wasm/codeaddr";
import { CodeAnchor, CodeSite, Vote, tally, verdictOf, sanitizeAnchor, sitesOn } from "../shared/codeanchor";
import { Anchor, compileAnchor, verifyAt } from "../shared/anchor";
import { resolveChain } from "./pointer";

interface Job { mt: CodeMatcher; ids: string[]; error: string | null; cancelled: boolean }

export class CodeOps {
  private jobs = new Map<string, Job>();
  constructor(private inst: CetusInstance) {}

  private model() { const m = this.inst.rec.model; if (!m) throw new Error("module is not parsed"); return m; }

  /** instructions that touched [addr, addr+size) according to the watchpoints (arm W / R on the row first) */
  hits(a: { addr: number; size?: number }) {
    const m = this.model(), ctx = ctxOf(m);
    const lo = a.addr, hi = a.addr + Math.max(1, a.size ?? 4);
    const seen = new Map<string, any>();
    for (const h of this.inst.hits.values()) {
      if (h.kind === "func" || h.off === null || h.fn < m.numImportedFuncs || h.addr < lo - 7 || h.addr >= hi) continue;
      const k = `${h.fn}:${h.off}`;
      const old = seen.get(k);
      if (old) { old.count += h.count; old.kinds.add(h.kind); continue; }
      let op = "", memOff = 0, size = 0, snapped = h.off;
      try {
        const df = decodeFunc(ctx, h.fn, true);
        let i = Array.prototype.indexOf.call(df.offs.subarray(0, df.n), h.off);
        if (i >= 0 && !df.acc![i]) for (let d = 1; d <= 3; d++) { if (i - d >= 0 && df.acc![i - d]) { i -= d; break; } if (i + d < df.n && df.acc![i + d]) { i += d; break; } }
        if (i >= 0) { op = df.names![i]!; memOff = df.nums[i]!; size = df.acc![i] ? df.accSize![i]! : 0; snapped = df.offs[i]!; }
      } catch { /* undecodable */ }
      seen.set(k, { func: h.fn, off: snapped, name: this.inst.funcName(h.fn), op, memOff, size, count: h.count, kinds: new Set([h.kind]), memory: !!size });
    }
    return [...seen.values()].map((x) => ({ ...x, kinds: [...x.kinds] })).filter((x) => x.memory).sort((x, y) => y.count - x.count);
  }

  capture(a: { func: number; off: number; before?: number; after?: number; delta?: number; id?: string }) {
    const m = this.model();
    const { site, warnings } = captureSite(ctxOf(m), a.func, a.off, { ...(a.before !== undefined ? { before: a.before } : {}), ...(a.after !== undefined ? { after: a.after } : {}), ...(a.delta !== undefined ? { delta: a.delta } : {}), ...(a.id ? { id: a.id } : {}) });
    const form = addrForm(m, site.func, site.off);
    return { site, warnings, form, formText: formText(form), moduleId: this.inst.rec.moduleId() };
  }

  explain(a: { site: CodeSite; func: number; off: number }) {
    const s = sanitizeAnchor({ v: 1, moduleId: "", sites: [a.site] })?.sites[0];
    if (!s) throw new Error("malformed site");
    return explainSite(ctxOf(this.model()), s, a.func, a.off);
  }

  // ---- background search -------------------------------------------------------------------------
  start(a: { key: string; anchor: CodeAnchor }) {
    const an = sanitizeAnchor(a.anchor);
    if (!an) throw new Error("malformed code anchor");
    this.jobs.get(a.key)?.mt && (this.jobs.get(a.key)!.cancelled = true);
    const sites = sitesOn(an);
    if (!sites.length) throw new Error("no accessor is switched on");
    const job: Job = { mt: new CodeMatcher(this.model(), sites, { minScore: an.minScore }), ids: sites.map((s) => s.id), error: null, cancelled: false };
    this.jobs.set(a.key, job);
    while (this.jobs.size > 6) this.jobs.delete(this.jobs.keys().next().value as string);
    const tick = () => {
      if (job.cancelled) return;
      try {
        if (job.mt.step(12)) { for (const r of job.mt.results()) this.inst.rec.codeMatches.set(r.id, r); return; }
      } catch (e) { job.error = String((e as Error)?.message ?? e); return; }
      setTimeout(tick, 0);
    };
    setTimeout(tick, 0);
    return true;
  }
  status(a: { key: string }) {
    const j = this.jobs.get(a.key);
    if (!j) return { started: false, running: false, progress: 0, error: null as string | null, results: [] as SiteResult[] };
    return { started: true, running: !j.mt.done && !j.error && !j.cancelled, progress: j.mt.progress, error: j.error, results: j.mt.done ? j.mt.results() : [] };
  }
  cancel(a: { key: string }) { const j = this.jobs.get(a.key); if (j) j.cancelled = true; return true; }

  // ---- from matched instructions to addresses ------------------------------------------------------
  /**
   * Evidence per site candidate:
   *   static  the address expression of the matched instruction is rooted in a static cell / global → evaluate it now
   *   run     a line breakpoint compiled at the matched instruction reported effective addresses
   * plus the old data anchor (if the row has one) as one more independent voter. Returns ranked addresses and the
   * breakdown the dialog shows.
   */
  resolve(a: { anchor: CodeAnchor; data?: Anchor | null; type?: string }) {
    const an = sanitizeAnchor(a.anchor);
    if (!an) throw new Error("malformed code anchor");
    const inst = this.inst, m = this.model();
    const buf = inst.buf();
    const dv = new DataView(buf);
    let data: ReturnType<typeof compileAnchor> | null = null;
    if (a.data) { try { data = compileAnchor(a.data); } catch { data = null; } }
    const reqs = inst.rec.rr?.bp.reqs ?? [];
    const votes: Vote[] = [];
    const sites = sitesOn(an).map((s) => {
      const r = inst.rec.codeMatches.get(s.id);
      if (!r) return { id: s.id, name: s.name, delta: s.delta, state: "nomatch" as const, reason: "not searched in this module yet", cands: [] as Cand[], rows: [] as any[], verdict: null };
      const rows = r.cands.filter((c) => c.score >= an.minScore * 0.9).slice(0, 3).map((c) => {
        const form: AddrForm = addrForm(m, c.func, c.off);
        let staticEa: number | null = null;
        if (form.kind === "static") staticEa = form.addr;
        else if (form.kind === "chain") staticEa = resolveChain(buf, { base: form.base, offsets: form.offsets }, inst.gv2);
        else if (form.kind === "global") staticEa = resolveChain(buf, { base: -1, global: form.global, offsets: form.offsets }, inst.gv2);
        const id = reqs.findIndex((q) => q.func === c.func && q.off === c.off);
        const eas = new Map<number, number>();
        if (id >= 0) for (const h of inst.bpHits) if (h.id === id) eas.set(h.ea, (eas.get(h.ea) ?? 0) + 1);
        const w = Math.min(0.95, c.score) * s.w;
        if (staticEa !== null && staticEa >= 0 && staticEa < dv.byteLength) votes.push({ addr: staticEa + s.delta, siteId: s.id, weight: w, via: "static" });
        for (const ea of eas.keys()) votes.push({ addr: ea + s.delta, siteId: s.id, weight: w, via: "run" });
        return { cand: c, form, formText: formText(form), staticEa, armed: id >= 0, bp: id, auto: inst.rec.codeBps.has(`${c.func}:${c.off}`), runEas: [...eas].map(([ea, n]) => ({ ea, n })).slice(0, 12) };
      });
      return { id: s.id, name: s.name, delta: s.delta, state: r.verdict.ok ? ("ok" as const) : r.cands.length ? ("ambiguous" as const) : ("lost" as const), reason: r.verdict.reason, cands: r.cands, rows, verdict: r.verdict };
    });
    if (data) for (const v of [...new Set(votes.map((x) => x.addr))]) { if (verifyAt(data, dv, dv.byteLength, v).score >= data.a.minScore) votes.push({ addr: v, siteId: "data", weight: 0.8, via: "data" }); }
    const ballots = tally(votes).slice(0, 12);
    const ty = a.type;
    const rowsOut = ballots.map((b) => ({ ...b, v: ty && b.addr + 4 <= dv.byteLength ? dv.getUint32(b.addr, true) : null }));
    return { moduleId: inst.rec.moduleId(), changed: inst.rec.moduleId() !== an.moduleId, sites, ballots: rowsOut, verdict: verdictOf(ballots, an.minScore), waiting: sites.some((s) => s.rows.some((r) => r.armed && !r.runEas.length && r.staticEa === null)) };
  }

  /** carry the sites onto this build: the signatures are re-captured at the matched instructions (best candidate, or the one the user chose) */
  rebase(a: { anchor: CodeAnchor; choose?: Record<string, { func: number; off: number }> }) {
    const an = sanitizeAnchor(a.anchor);
    if (!an) throw new Error("malformed code anchor");
    const ctx = ctxOf(this.model());
    const sites: CodeSite[] = [], kept: string[] = [];
    for (const s of an.sites) {
      const pick = a.choose?.[s.id] ?? this.inst.rec.codeMatches.get(s.id)?.verdict.best ?? null;
      if (!pick || !s.on) { sites.push(s); kept.push(s.id); continue; }
      try { sites.push(rebaseSite(ctx, s, pick.func, pick.off).site); } catch { sites.push(s); kept.push(s.id); }
    }
    return { anchor: { ...an, moduleId: this.inst.rec.moduleId(), sites, gen: an.gen + 1 } as CodeAnchor, kept };
  }
}
