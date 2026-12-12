/**
 * 🧬 Code anchor dialog (cheat table row). The value's address changes with every update; the code that touches it
 * mostly stays recognisable. Pin the instructions that read / write the value, and after an update Cetus finds them
 * again, reads the address they use, and re-links the row (address and, when the code spells it out, the pointer path).
 * Engine: wasm/codematch.ts · address forms: wasm/codeaddr.ts · page side: page/codeops.ts
 */
import { h, hex, dataTable, toast, errMsg, link, select, parseNum, modal, field } from "../ui";
import { rpc, Bookmark, getCurrent } from "../api";
import { Ctx } from "../ctx";
import { CodeAnchor, CodeSite, Mask, MASKS, MASK_HELP, DEFAULT_MIN, codeAnchorSummary, fmtMemOff, patternText, siteStrength, siteSummary } from "../../shared/codeanchor";
import { TYPE_INFO, ValType, dec, fmtVal } from "../../shared/codec";
import { formatChain } from "../../shared/addrexpr";

export interface CodeEnv { eff(b: Bookmark): number; changed(): void }

/** what `code.resolve` returns */
export interface Resolved {
  moduleId: string; changed: boolean; waiting: boolean;
  sites: { id: string; name: string; delta: number; state: string; reason: string; rows: { cand: { func: number; off: number; score: number; memOff: number; name: string }; form: { kind: string; base?: number; offsets?: number[] }; formText: string; staticEa: number | null; armed: boolean; bp: number; auto: boolean; runEas: { ea: number; n: number }[] }[] }[];
  ballots: { addr: number; score: number; sites: string[]; via: string[] }[];
  verdict: { ok: boolean; best: { addr: number; score: number } | null; reason: string };
}

/**
 * Re-link a row to `addr` that the code anchors found: a pointer path from the code itself when it spells one out and
 * evaluates to this address, else a repair of the old path, else a fixed address (the old path is kept as a candidate).
 */
export async function applyCodeResult(b: Bookmark, r: Resolved, addr: number): Promise<string> {
  b.anchorHint = addr;
  let how = "address";
  let chain: { base: number; offsets: number[] } | null = null;
  for (const s of r.sites) for (const row of s.rows) {
    if (!chain && row.form.kind === "chain" && row.staticEa !== null && row.staticEa + s.delta === addr) chain = { base: row.form.base!, offsets: [...row.form.offsets!] };
  }
  if (chain) { b.ptr = chain; how = "pointer path from the code " + formatChain(chain); }
  else {
    const old = b.ptr ?? b.ptrCandidates?.[0];
    let fixed: { base: number; offsets: number[]; global?: number } | null = null;
    if (old) {
      try {
        const rep = await rpc<{ rows: { chain: { base: number; offsets: number[]; global?: number }; now: number | null }[] }>("anchor.repair", { chain: old, target: addr, type: b.type }, undefined, true);
        fixed = rep.rows.find((x) => x.now === addr)?.chain ?? null;
      } catch { /* fall through to a plain address */ }
    }
    if (fixed) { b.ptr = { base: fixed.base, offsets: [...fixed.offsets], ...(fixed.global !== undefined ? { global: fixed.global } : {}) }; how = "repaired pointer path " + formatChain(b.ptr); }
    else {
      if (b.ptr) b.ptrCandidates = [b.ptr, ...(b.ptrCandidates ?? [])].slice(0, 5000);
      delete b.ptr;
      b.addr = addr;
    }
  }
  if (!b.ptr) b.addr = addr;
  // carry the signatures onto this build so the NEXT update starts from this one
  if (b.code) {
    try {
      const nb = await rpc<{ anchor: CodeAnchor }>("code.rebase", { anchor: b.code }, undefined, true);
      b.code = nb.anchor;
    } catch { /* keep the old signatures */ }
  }
  // the breakpoints armed just to learn the address are not needed any more
  for (const s of r.sites) for (const row of s.rows) if (row.auto && row.armed) void rpc("bp.config", { func: row.cand.func, off: row.cand.off, enabled: false }, undefined, true).catch(() => {});
  return how;
}

type Acc = { func: number; off: number; name: string; op: string; memOff: number; size: number; count: number; kinds: string[] };

export function openCodeModal(ctx: Ctx, b: Bookmark, env: CodeEnv): void {
  const type = b.type as ValType;
  if (!TYPE_INFO[type]) return void toast("Code anchors work on numeric rows, not on text rows.", "info");
  let draft: CodeAnchor = b.code ? (JSON.parse(JSON.stringify(b.code)) as CodeAnchor) : { v: 1, moduleId: getCurrent()?.info.moduleId ?? "", sites: [], minScore: DEFAULT_MIN, auto: true, gen: 0 };
  const jobKey = "codedlg:" + b.id;
  let closed = false;
  const size = TYPE_INFO[type].size;
  const addr = () => env.eff(b);

  const status = h("span", { class: "muted" });
  const bar = h("progress", { max: 1, value: 0, style: { width: "140px" } });
  const minIn = h("input", { type: "number", min: 20, max: 100, value: Math.round(draft.minScore * 100), style: { width: "56px" }, title: "how well the pattern must align to be applied automatically" });
  const autoChk = h("input", { type: "checkbox", checked: draft.auto !== false });
  const before = h("input", { type: "text", class: "mono", value: "20", style: { width: "44px" }, title: "instructions kept before the access" });
  const after = h("input", { type: "text", class: "mono", value: "14", style: { width: "44px" }, title: "instructions kept after the access" });
  const summary = h("div", { class: "muted" });
  const apply = () => { draft.minScore = Math.max(0.2, Math.min(1, (Number(minIn.value) || 62) / 100)); draft.auto = autoChk.checked; };

  // ---- 1. accessors ---------------------------------------------------------------------------------
  const accTable = dataTable<Acc>([
    { title: "Function", render: (r) => link(`${r.name}`, () => ctx.openCode(r.func, r.off), "open in the Code view") },
    { title: "Instruction", width: "170px", render: (r) => h("span", { class: "mono" }, `${r.op}${fmtMemOff(r.memOff) ? " " + fmtMemOff(r.memOff) : ""}`) },
    { title: "+off", width: "70px", render: (r) => h("span", { class: "mono" }, "+" + r.off.toString(16).padStart(4, "0")) },
    { title: "Seen", width: "90px", render: (r) => `${r.kinds.join("/")} ×${r.count}` },
    { title: "", width: "64px", render: (r) => h("button", { class: "primary", disabled: draft.sites.some((s) => s.func === r.func && s.off === r.off), onclick: () => void pin(r) }, "Pin") },
  ], { empty: "Nothing yet — arm the watchpoints, make the game read / write the value (take damage, spend gold …) and press “Refresh accessors”." });
  accTable.el.style.maxHeight = "170px";

  async function arm() {
    const a = addr();
    if (a < 0) return toast("the row does not resolve to an address right now", "error");
    try { await rpc("watch.set", { addr: a, size, flags: 3 }); toast("Watching reads and writes of this value — now use it in the game", "ok", 3500); } catch (e) { toast(errMsg(e), "error"); }
  }
  async function refresh() {
    const a = addr();
    if (a < 0) return;
    try { accTable.setRows(await rpc<Acc[]>("code.hits", { addr: a, size })); } catch (e) { toast(errMsg(e), "error"); }
  }
  async function pin(r: Acc) {
    try {
      apply();
      const res = await rpc<{ site: CodeSite; warnings: string[]; formText: string; moduleId: string }>("code.capture", { func: r.func, off: r.off, before: parseNum(before.value), after: parseNum(after.value) });
      if (!draft.sites.length) draft.moduleId = res.moduleId;
      draft.sites = draft.sites.filter((s) => !(s.func === res.site.func && s.off === res.site.off));
      draft.sites.push(res.site);
      for (const w of res.warnings) toast(w, "info", 6000);
      renderSites(); accTable.setRows(accTable.rows);
    } catch (e) { toast(errMsg(e), "error"); }
  }

  // ---- 2. pinned sites -------------------------------------------------------------------------------
  const openTok = new Set<string>();
  const siteTable = dataTable<CodeSite>([
    { title: "On", width: "34px", render: (s) => { const c = h("input", { type: "checkbox", checked: s.on }); c.addEventListener("change", () => { s.on = c.checked; }); return c; } },
    { title: "Accessor", render: (s) => h("span", null, link(siteSummary(s), () => { if (openTok.has(s.id)) openTok.delete(s.id); else openTok.add(s.id); renderSites(); }, "show / edit the pattern"), h("span", { class: "muted" }, `  captured in ${s.name} +${s.off.toString(16)}`)) },
    { title: "Strength", width: "78px", render: (s) => { const st = siteStrength(s); return h("span", { class: st.level === "weak" ? "warn" : st.level === "strong" ? "ok" : "muted", title: st.note }, st.level); } },
    { title: "Δ", width: "58px", render: (s) => { const i = h("input", { type: "text", class: "mono", value: String(s.delta), style: { width: "46px" }, title: "row address − the address this instruction touches (0 = the instruction accesses the value itself)" }); i.addEventListener("change", () => { try { s.delta = parseNum(i.value); } catch { i.value = String(s.delta); } }); return i; } },
    { title: "", width: "30px", render: (s) => h("button", { class: "icon danger", title: "remove", onclick: () => { draft.sites = draft.sites.filter((x) => x !== s); renderSites(); } }, "✕") },
  ], { empty: "No accessor pinned yet. Pin one or two instructions from the list above (more is safer)." });
  siteTable.el.style.maxHeight = "150px";
  const patBox = h("div", { class: "stack", style: { gap: "6px" } });
  function renderSites() {
    siteTable.setRows(draft.sites);
    summary.textContent = draft.sites.length ? codeAnchorSummary(draft) : "No code anchor on this row yet.";
    patBox.replaceChildren(...draft.sites.filter((s) => openTok.has(s.id)).map((s) => {
      const t = dataTable<{ i: number }>([
        { title: "Instruction", render: ({ i }) => { const k = s.toks[i]!; return h("span", { class: "mono", style: i === s.anchorIdx ? { fontWeight: "700" } : {} }, (i === s.anchorIdx ? "» " : "") + k.op + (k.imm ? " " + k.imm : "") + (k.note ? "  ;; " + k.note : "")); } },
        { title: "Mask", width: "70px", render: ({ i }) => { const k = s.toks[i]!; const sel = select<string>(MASKS.map((m) => [m, m === "x" ? "exact" : m === "s" ? "soft" : "??"] as [string, string]), k.m, (v) => { k.m = v as Mask; k.user = true; }); sel.title = MASK_HELP[k.m]; return sel; } },
        { title: "Wt", width: "56px", render: ({ i }) => { const k = s.toks[i]!; const w = h("input", { type: "number", step: 0.1, min: 0, value: k.w, style: { width: "48px" } }); w.addEventListener("change", () => { k.w = Math.max(0, Number(w.value) || 0); k.user = true; }); return w; } },
      ], { empty: "" });
      t.setRows(s.toks.map((_, i) => ({ i })));
      t.el.style.maxHeight = "200px";
      return h("div", { class: "stack", style: { gap: "4px" } }, h("div", { class: "muted" }, `Pattern of ${s.name}: exact = must match · soft = a different value keeps partial credit · ?? = ignored. The » line is the access itself.`), t.el,
        h("button", { onclick: () => void navigator.clipboard?.writeText(patternText(s)).then(() => toast("pattern copied", "ok", 1200)) }, "Copy pattern"));
    }));
  }

  // ---- 3. find ---------------------------------------------------------------------------------------
  const resultBox = h("div", { class: "stack", style: { gap: "6px" } });
  const note = h("div");
  const ballotTable = dataTable<Resolved["ballots"][number]>([
    { title: "Address", width: "110px", render: (r) => link(hex(r.addr), () => ctx.openMemory(r.addr), "show in memory view") },
    { title: "Confidence", width: "100px", render: (r) => h("span", { class: r.score >= draft.minScore ? "ok" : "warn" }, `${Math.round(r.score * 100)}%`) },
    { title: "Evidence", render: (r) => `${r.sites.filter((x) => x !== "data").length} accessor(s)${r.via.includes("static") ? " · static path" : ""}${r.via.includes("run") ? " · seen at run time" : ""}${r.via.includes("data") ? " · data anchor agrees" : ""}` },
    { title: "", width: "64px", render: (r) => h("button", { class: "primary", onclick: () => void use(r.addr) }, "Use") },
  ], { empty: "No address yet." });
  ballotTable.el.style.maxHeight = "140px";
  let last: Resolved | null = null;

  async function find() {
    apply();
    if (!draft.sites.some((s) => s.on)) return toast("pin an accessor first", "info");
    findBtn.disabled = true; resultBox.replaceChildren(); note.replaceChildren();
    try {
      await rpc("code.start", { key: jobKey, anchor: draft });
      let s: any;
      for (;;) {
        s = await rpc("code.status", { key: jobKey });
        bar.value = s.progress; status.textContent = s.error ? `error: ${s.error}` : `searching… ${Math.round(s.progress * 100)}%`;
        if (!s.running || closed) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      if (closed || s.error) return;
      status.textContent = "";
      await resolve();
    } catch (e) { toast(errMsg(e), "error"); } finally { findBtn.disabled = false; }
  }

  async function resolve() {
    apply();
    const r = await rpc<Resolved>("code.resolve", { anchor: draft, ...(b.anchor ? { data: b.anchor } : {}), type });
    last = r;
    const unchanged = !r.changed;
    resultBox.replaceChildren(...r.sites.map((s) => {
      const t = dataTable<Resolved["sites"][number]["rows"][number]>([
        { title: `${s.name}`, render: (x) => link(`${x.cand.name} +${x.cand.off.toString(16)}`, () => ctx.openCode(x.cand.func, x.cand.off), "open in the Code view") },
        { title: "Match", width: "70px", render: (x) => h("span", { class: x.cand.score >= draft.minScore ? "ok" : "warn" }, `${Math.round(x.cand.score * 100)}%`) },
        { title: "Struct offset", width: "130px", render: (x) => { const old = draft.sites.find((d) => d.id === s.id)?.memOff; return h("span", { class: "mono" }, old !== undefined && old !== x.cand.memOff ? `${fmtMemOff(old) || "0"} → ${fmtMemOff(x.cand.memOff) || "0"}` : fmtMemOff(x.cand.memOff) || "0"); } },
        { title: "Address expression", render: (x) => h("span", { class: "mono" }, x.formText) },
        { title: "Value address", width: "150px", render: (x) => (x.staticEa !== null ? link(hex(x.staticEa + s.delta), () => ctx.openMemory(x.staticEa! + s.delta)) : x.runEas.length ? h("span", { class: "mono" }, x.runEas.map((e) => hex(e.ea + s.delta)).join(", ")) : h("span", { class: "muted" }, x.armed ? "waiting for the game to run it" : "needs a page reload (breakpoint not armed)")) },
        { title: "", width: "70px", render: (x) => h("button", { onclick: () => void explain(s.id, x.cand.func, x.cand.off) }, "Explain") },
      ], { empty: s.reason || "not found" });
      t.setRows(s.rows);
      t.el.style.maxHeight = "110px";
      return h("div", null, h("div", { class: s.state === "ok" ? "ok" : "warn" }, `${s.name}: ${s.state === "ok" ? "found" : s.state === "ambiguous" ? "ambiguous — " + s.reason : s.state === "lost" ? "not found — " + s.reason : s.reason}`), t.el);
    }));
    ballotTable.setRows(r.ballots);
    if (unchanged) note.replaceChildren(h("div", { class: "banner info" }, "This is the same build the anchors were captured from — nothing moved. (Use the search to check the patterns still match.)"));
    else if (r.verdict.ok) note.replaceChildren(h("div", { class: "banner info" }, `Found ${hex(r.verdict.best!.addr)} (${Math.round(r.verdict.best!.score * 100)}% confidence). `, h("button", { class: "primary", onclick: () => void use(r.verdict.best!.addr) }, "Use this address")));
    else note.replaceChildren(h("div", { class: "banner" }, r.waiting ? "The accessors were found. Play until the game runs that code (take damage, spend gold …), then press “Update addresses”." : r.verdict.reason));
  }

  async function use(a: number) {
    if (!last) return;
    apply();
    b.code = JSON.parse(JSON.stringify(draft)) as CodeAnchor;
    const how = await applyCodeResult(b, last, a);
    void ctx.saveData(); env.changed();
    draft = JSON.parse(JSON.stringify(b.code)) as CodeAnchor;
    renderSites();
    toast(`Row now follows ${hex(a)} — ${how}`, "ok", 5000);
  }

  async function explain(id: string, func: number, off: number) {
    const site = draft.sites.find((s) => s.id === id);
    if (!site) return;
    try {
      const e = await rpc<{ score: number; win: number; fn: number; inserted: number; moved: boolean; memOff: number; rows: { i: number; tok: { op: string; imm: string; m: string }; state: string; text: string | null }[] }>("code.explain", { site, func, off });
      const t = dataTable<(typeof e.rows)[number]>([
        { title: "Pattern", render: (r) => h("span", { class: "mono" }, r.tok.op + (r.tok.imm ? " " + r.tok.imm : "")) },
        { title: "", width: "70px", render: (r) => h("span", { class: r.state === "exact" || r.state === "anchor" ? "ok" : r.state === "miss" ? "warn" : "muted" }, r.state) },
        { title: "In this build", render: (r) => h("span", { class: "mono" }, r.text ?? "—") },
      ], { empty: "" });
      t.setRows(e.rows); t.el.style.maxHeight = "340px";
      modal(`Match of ${site.name} → ${hex(func, 1)} +${off.toString(16)}`, h("div", { class: "stack", style: { minWidth: "620px", gap: "6px" } }, h("div", { class: "muted" }, `${Math.round(e.score * 100)}% overall · pattern ${Math.round(e.win * 100)}% · function ${Math.round(e.fn * 100)}% · ${e.inserted} instruction(s) in between that the pattern did not have${e.moved ? ` · struct offset moved to ${fmtMemOff(e.memOff) || "0"}` : ""}`), t.el), [{ label: "Close", onClick: () => {} }]);
    } catch (er) { toast(errMsg(er), "error"); }
  }

  const findBtn = h("button", { class: "primary", title: "search this build's code for the pinned patterns" }, "Find in this build");
  findBtn.onclick = () => void find();

  const body = h("div", { class: "stack", style: { minWidth: "900px", gap: "8px" } },
    h("div", { class: "muted" }, "A pointer path and a data anchor describe where the value is. A code anchor describes who uses it: the instructions that read / write it. After an update the new build is searched for the same instructions (an alignment that tolerates indexes, constants and struct offsets that moved), and the address they use tells where the value is now — and the new struct offset."),
    h("div", { class: "row" }, h("b", null, "1. Collect accessors"), h("button", { onclick: () => void arm() }, "Watch reads + writes"), h("button", { onclick: () => void refresh() }, "Refresh accessors"), field("Window before", before), field("after", after)),
    accTable.el,
    h("div", { class: "row", style: { borderTop: "1px solid var(--line)", paddingTop: "8px" } }, h("b", null, "2. Pinned accessors"), field("Min match %", minIn), h("label", { class: "chk", title: "after an update, find the value by itself and re-link the row" }, autoChk, "Auto re-find after an update")),
    summary, siteTable.el, patBox,
    h("div", { class: "row", style: { borderTop: "1px solid var(--line)", paddingTop: "8px" } }, h("b", null, "3. After an update:"), findBtn, h("button", { onclick: () => void resolve().catch((e) => toast(errMsg(e), "error")), title: "read the addresses the accessors used since the page loaded" }, "Update addresses"), bar, status),
    note, resultBox, ballotTable.el,
  );
  renderSites();
  void refresh();
  if (draft.sites.length) void resolve().catch(() => {});
  void dec; void fmtVal;

  modal(`Code anchor for ${b.desc || hex(b.anchorHint ?? b.addr)}`, body, [
    ...(b.code ? [{ label: "Remove code anchor", onClick: () => { delete b.code; void ctx.saveData(); env.changed(); closed = true; void rpc("code.cancel", { key: jobKey }).catch(() => {}); } }] : []),
    { label: "Save code anchor", primary: true, onClick: () => { if (!draft.sites.length) { toast("nothing to save — pin an accessor first", "info"); return false; } apply(); b.code = JSON.parse(JSON.stringify(draft)) as CodeAnchor; void ctx.saveData(); env.changed(); closed = true; void rpc("code.cancel", { key: jobKey }).catch(() => {}); toast("Code anchor saved — it is searched for automatically when the app is updated (reload the page once after saving)", "ok", 4500); } },
    { label: "Close", onClick: () => { closed = true; void rpc("code.cancel", { key: jobKey }).catch(() => {}); } },
  ]);
}
