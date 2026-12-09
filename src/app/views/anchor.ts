/**
 * ⚓ Anchor dialog (cheat table row): learn what a value's surroundings look like, find the value again after the
 * app was updated, and — if the row also has a pointer path — repair that path around the re-found address.
 * The engine lives in shared/anchor.ts (model, capture, scoring) and page/anchorscan.ts + page/repair.ts (search).
 */
import { h, hex, dataTable, toast, errMsg, link, select, parseNum, modal, field } from "../ui";
import { rpc, Bookmark } from "../api";
import { Ctx } from "../ctx";
import { Anchor, AnchorField, FieldKind, FIELD_KINDS, W_KEY, anchorSummary, fmtOff, parseKeySpecs } from "../../shared/anchor";
import { VAL_TYPES, ValType, TYPE_INFO, dec, enc, fmtVal, parseVal } from "../../shared/codec";
import { formatChain } from "../../shared/addrexpr";

export interface AnchorEnv {
  /** address the row resolves to right now (−1 = unresolved) */
  eff(b: Bookmark): number;
  /** the row changed: save + redraw */
  changed(): void;
}

type Row = { f: AnchorField; i: number };
type HitRow = { addr: number; score: number; d: number; v: any };
type Chk = { ok: boolean | null; now: string | null };

const KIND_HELP: Record<FieldKind, string> = {
  eq: "exact value (GUID, id, enum, constant)",
  float: "any sane float (survives value changes)",
  range: "number inside [min, max]",
  ptr: "any pointer into memory (survives heap moves)",
  any: "ignored",
};

export function openAnchorModal(ctx: Ctx, b: Bookmark, env: AnchorEnv): void {
  const type = b.type as ValType;
  if (!TYPE_INFO[type]) return void toast("Anchors work on numeric rows, not on text rows.", "info");
  let draft: Anchor | null = b.anchor ? (JSON.parse(JSON.stringify(b.anchor)) as Anchor) : null;
  const start = env.eff(b);
  const jobKey = "dlg:" + b.id;
  let closed = false;
  let best = -1; // address the user is working with (selected / re-found)
  const checks = new Map<number, Chk>();

  const hexIn = (v: number, w = "64px") => h("input", { type: "text", class: "mono", value: "0x" + v.toString(16), style: { width: w } });
  const addrIn = h("input", { type: "text", class: "mono", value: start >= 0 ? hex(start) : "", style: { width: "110px" }, title: "where the value is in THIS run (find it with the Scanner after an update)" });
  const before = hexIn(0x30), after = hexIn(0x30), slideIn = hexIn(draft?.slide ?? 0, "56px");
  const minIn = h("input", { type: "number", min: 5, max: 100, value: Math.round((draft?.minScore ?? 0.6) * 100), style: { width: "56px" }, title: "how much of the fingerprint (weighted) must match" });
  const autoChk = h("input", { type: "checkbox", checked: draft?.auto !== false });
  const keysIn = h("input", { type: "text", class: "mono", placeholder: "-0x1c:u64, 0x10:u32, @0x4a10:u64", style: { width: "260px" }, title: "identity fields (GUIDs / ids): offset from the value, or @ + absolute address, then :type" });
  const addIn = h("input", { type: "text", class: "mono", placeholder: "0x10:u32", style: { width: "110px" } });
  const real = () => { try { return parseNum(addrIn.value); } catch { return -1; } };
  const summary = h("div", { class: "muted" });
  const warn = h("div");
  const suggest = h("div", { class: "row", style: { flexWrap: "wrap", gap: "4px" } });
  const status = h("span", { class: "muted" });
  const bar = h("progress", { max: 1, value: 0, style: { width: "140px" } });
  const findBtn = h("button", { class: "primary" }, "Find in memory");
  const stopBtn = h("button", { style: { display: "none" } }, "Stop");

  const keysToText = (a: Anchor | null) => (a?.fields ?? []).filter((f) => f.key).map((f) => `${f.off < 0 ? "-" : ""}0x${Math.abs(f.off).toString(16)}:${f.type}`).join(", ");
  keysIn.value = keysToText(draft);

  // ---- fingerprint table ----------------------------------------------------------------------
  const num = (v: number | undefined) => (v === undefined ? "" : String(v));
  const table = dataTable<Row>([
    { title: "On", width: "34px", render: ({ f }) => { const c = h("input", { type: "checkbox", checked: f.on }); c.addEventListener("change", () => { f.on = c.checked; f.user = true; }); return c; } },
    { title: "Offset", width: "72px", render: ({ f }) => h("span", { class: "mono" }, fmtOff(f.off)) },
    { title: "Type", width: "76px", render: ({ f, i }) => (f.kind === "ptr" ? h("span", { class: "muted" }, "u32") : select<string>(VAL_TYPES.map((t) => [t, t] as [string, string]), f.type, (v) => void retype(f, i, v as ValType))) },
    { title: "Kind", width: "84px", render: ({ f, i }) => { const s = select<string>(FIELD_KINDS.map((k) => [k, k] as [string, string]), f.kind, (v) => { setKind(f, i, v as FieldKind); renderFields(); }); s.title = KIND_HELP[f.kind]; return s; } },
    { title: "Value / range", render: ({ f }) => valueEditor(f) },
    { title: "Key", width: "40px", render: ({ f, i }) => { const c = h("input", { type: "checkbox", checked: f.key, title: "identity field: must match, and the search is seeded by it" }); c.addEventListener("change", () => { if (c.checked) { setKind(f, i, "eq"); f.key = true; f.w = W_KEY; } else { f.key = false; f.w = 1; } f.user = true; renderFields(); }); return c; } },
    { title: "Wt", width: "58px", render: ({ f }) => { const w = h("input", { type: "number", min: 0.1, step: 0.1, value: f.w, style: { width: "50px" } }); w.addEventListener("change", () => { f.w = Math.max(0.1, Number(w.value) || 1); f.user = true; }); return w; } },
    { title: "Match here", width: "150px", render: ({ i }) => { const c = checks.get(i); if (!c) return h("span", { class: "muted" }, "—"); return h("span", { class: "mono" }, c.ok === null ? "" : c.ok ? h("span", { class: "ok" }, "✓ ") : h("span", { class: "warn" }, "✗ "), c.now ?? ""); } },
    { title: "", width: "30px", render: ({ i }) => h("button", { class: "icon danger", title: "remove this field", onclick: () => { draft!.fields.splice(i, 1); checks.clear(); renderFields(); } }, "✕") },
  ], { empty: "No fingerprint yet — enter the key field(s) above and press “Capture”." });
  table.el.style.maxHeight = "260px";

  function valueEditor(f: AnchorField): Node {
    if (f.kind === "eq") {
      const t: ValType = f.type;
      const i = h("input", { type: "text", class: "mono", value: f.value === undefined ? "" : fmtVal(t, dec(t, f.value)), spellcheck: false, style: { width: "190px" } });
      i.addEventListener("change", () => { try { f.value = enc(parseVal(t, i.value)); f.user = true; } catch (e) { toast(errMsg(e), "error"); i.value = f.value === undefined ? "" : fmtVal(t, dec(t, f.value)); } });
      return i;
    }
    if (f.kind === "range") {
      const mk = (k: "min" | "max") => { const i = h("input", { type: "number", step: "any", value: num(f[k]), style: { width: "88px" } }); i.addEventListener("change", () => { const v = Number(i.value); if (i.value !== "" && Number.isFinite(v)) { f[k] = v; f.user = true; } }); return i; };
      return h("span", { class: "row", style: { gap: "4px", flexWrap: "nowrap" } }, mk("min"), "…", mk("max"));
    }
    return h("span", { class: "muted" }, KIND_HELP[f.kind]);
  }
  function setKind(f: AnchorField, i: number, k: FieldKind) {
    const now = checks.get(i)?.now ?? null;
    f.kind = k;
    f.user = true;
    if (k !== "eq") f.key = false;
    if (k === "ptr") f.type = "u32";
    if (k === "float" && f.type !== "f32" && f.type !== "f64") f.type = "f32";
    if (k === "eq" && f.value === undefined) { try { f.value = now !== null ? enc(parseVal(f.type, now)) : 0; } catch { f.value = 0; } }
    if (k === "range" && f.min === undefined) { const v = Number(now); if (Number.isFinite(v)) { f.min = v - Math.abs(v) * 0.5 - 1; f.max = v + Math.abs(v) * 0.5 + 1; } else { f.min = 0; f.max = 100; } }
  }
  async function retype(f: AnchorField, i: number, t: ValType) {
    f.type = t; f.user = true;
    if (f.kind === "eq" && real() >= 0) { try { const r = await rpc<any[]>("readValues", { items: [{ addr: real() + f.off, type: t }] }); if (r[0] !== null && r[0] !== undefined) f.value = r[0]; } catch { /* keep */ } }
    checks.delete(i); renderFields();
  }
  function renderFields() {
    table.setRows((draft?.fields ?? []).map((f, i) => ({ f, i })));
    summary.textContent = draft ? `${anchorSummary(draft)} · captured ${draft.samples}×` : "No anchor on this row yet.";
  }
  const applyInputs = () => {
    if (!draft) return;
    try { draft.slide = Math.max(0, Math.min(0x400, parseNum(slideIn.value))); } catch { /* keep */ }
    draft.minScore = Math.max(0.05, Math.min(1, (Number(minIn.value) || 60) / 100));
    draft.auto = autoChk.checked;
  };

  // ---- capture / refine / check -----------------------------------------------------------------
  async function capture(merge: boolean) {
    const addr = real();
    if (addr < 0) return toast("type the address of the value in this run first", "error");
    if (merge && !draft) return toast("capture once first, then refine in another run or state", "info");
    try {
      const keys = keysIn.value.trim() ? parseKeySpecs(keysIn.value, addr) : undefined;
      const r = await rpc<{ anchor: Anchor; warnings: string[] }>("anchor.capture", { addr, type, before: parseNum(before.value), after: parseNum(after.value), ...(keys ? { keys } : {}), ...(merge && draft ? { merge: draft } : {}), slide: parseNum(slideIn.value), minScore: (Number(minIn.value) || 60) / 100 });
      draft = r.anchor;
      applyInputs();
      keysIn.value = keysToText(draft);
      warn.replaceChildren(...r.warnings.map((w) => h("div", { class: "banner" }, w)));
      checks.clear();
      renderFields();
      await check();
      toast(merge ? `Refined (${draft.samples} captures)` : "Captured — now change the value / refine in another run", "ok", 2200);
    } catch (e) { toast(errMsg(e), "error"); }
  }
  async function check(addr = real()) {
    if (!draft || addr < 0) return;
    try {
      const r = await rpc<{ score: number; d: number; fields: { idx: number; ok: boolean | null; now: string | null }[] }>("anchor.explain", { addr, anchor: draft });
      checks.clear();
      for (const f of r.fields) checks.set(f.idx, { ok: f.ok, now: f.now });
      table.setRows((draft.fields).map((f, i) => ({ f, i })));
      status.textContent = `at ${hex(addr)}: ${Math.round(r.score * 100)}% match${r.d ? ` (slide ${fmtOff(r.d)})` : ""}${r.score < 0 ? " — a key does not match here" : ""}`;
    } catch (e) { status.textContent = errMsg(e); }
  }
  async function addField() {
    if (!draft) return toast("capture first", "info");
    const addr = real();
    if (addr < 0) return toast("type the address of the value in this run first", "error");
    try {
      for (const k of parseKeySpecs(addIn.value, addr)) {
        const r = await rpc<any[]>("readValues", { items: [{ addr: addr + k.off, type: k.type }] });
        if (r[0] === null || r[0] === undefined) throw new Error(`${fmtOff(k.off)} is outside memory`);
        const size = TYPE_INFO[k.type].size;
        draft.fields = draft.fields.filter((f) => !(f.off < k.off + size && f.off + TYPE_INFO[f.kind === "ptr" ? "u32" : f.type].size > k.off));
        draft.fields.push({ off: k.off, type: k.type, kind: "eq", value: r[0], key: false, w: 1, on: true, user: true });
      }
      draft.fields.sort((a, c) => a.off - c.off);
      addIn.value = ""; checks.clear(); renderFields(); await check();
    } catch (e) { toast(errMsg(e), "error"); }
  }

  // ---- find ----------------------------------------------------------------------------------------
  const hitTable = dataTable<HitRow>([
    { title: "Address", width: "110px", render: (r) => link(hex(r.addr), () => ctx.openMemory(r.addr), "show in memory view") },
    { title: "Match", width: "130px", render: (r) => h("span", { class: r.score >= (draft?.minScore ?? 0.6) ? "ok" : "warn" }, `${Math.round(r.score * 100)}%${r.score >= (draft?.minScore ?? 0.6) ? "" : " (weak)"}`) },
    { title: "Slide", width: "70px", render: (r) => (r.d ? fmtOff(r.d) : "—") },
    { title: "Value now", render: (r) => h("span", { class: "mono" }, r.v === null || r.v === undefined ? "—" : fmtVal(type, dec(type, r.v))) },
    { title: "", width: "150px", render: (r) => h("span", { class: "row", style: { gap: "4px" } }, h("button", { onclick: () => { addrIn.value = hex(r.addr); best = r.addr; void check(r.addr); } }, "Inspect"), h("button", { class: "primary", onclick: () => use(r.addr) }, "Use")) },
  ], { empty: "No results yet — press “Find in memory”." });
  hitTable.el.style.maxHeight = "190px";

  function use(addr: number) {
    if (!draft) return;
    applyInputs();
    b.anchor = JSON.parse(JSON.stringify(draft)) as Anchor;
    b.anchorHint = addr;
    if (!b.ptr) b.addr = addr;       // a fixed-address row simply moved
    best = addr;
    void ctx.saveData(); env.changed();
    toast(`Row now follows ${hex(addr)}` + (b.ptr ? " (the old pointer path is kept — repair it below)" : ""), "ok", 3500);
  }

  async function find() {
    if (!draft) return toast("capture an anchor first", "info");
    applyInputs();
    findBtn.disabled = true; stopBtn.style.display = ""; hitTable.setRows([]);
    try {
      await rpc("anchor.start", { key: jobKey, anchor: draft });
      let s: any;
      for (;;) {
        s = await rpc("anchor.status", { key: jobKey });
        bar.value = s.progress;
        status.textContent = s.error ? `error: ${s.error}` : `${Math.round(s.progress * 100)}% · key found ${s.seedHits.toLocaleString()}× · ${s.hits} candidate(s)${s.truncated ? " · capped" : ""}`;
        if (!s.running || closed) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      if (closed) return;
      if (s.error) return;
      const r = await rpc<{ rows: HitRow[] }>("anchor.results", { key: jobKey, offset: 0, limit: 200, type });
      hitTable.setRows(r.rows);
      const v = s.verdict;
      if (r.rows[0]) { best = r.rows[0].addr; addrIn.value = hex(best); await check(best); }
      status.textContent = v?.ok ? `found ${hex(v.best.addr)} — ${Math.round(v.best.score * 100)}% match` : `${v?.reason ?? ""}`;
      if (v?.ok) note.replaceChildren(h("div", { class: "banner info" }, `Found ${hex(v.best.addr)} (${Math.round(v.best.score * 100)}% match${v.best.d ? `, slide ${fmtOff(v.best.d)}` : ""}). `, h("button", { class: "primary", onclick: () => use(v.best.addr) }, "Use this address")));
      else note.replaceChildren(h("div", { class: "banner" }, v?.reason ?? "nothing found"));
    } catch (e) { toast(errMsg(e), "error"); } finally { findBtn.disabled = false; stopBtn.style.display = "none"; }
  }
  findBtn.onclick = () => void find();
  stopBtn.onclick = () => void rpc("anchor.cancel", { key: jobKey });
  const note = h("div");

  // ---- path repair (rows that have / had a pointer path) ------------------------------------------
  const repairNote = h("div", { class: "muted" });
  const repairTable = dataTable<any>([
    { title: "Repaired path", render: (r) => h("span", { class: "mono" }, formatChain(r.chain)) },
    { title: "What changed", render: (r) => (r.changes.length ? r.changes.join("; ") : h("span", { class: "ok" }, "nothing — still valid")) },
    { title: "Value", width: "110px", render: (r) => h("span", { class: "mono" }, r.v === null || r.v === undefined ? "—" : fmtVal(type, dec(type, r.v))) },
    { title: "", width: "56px", render: (r) => h("button", { class: "primary", onclick: () => useChain(r.chain) }, "Use") },
  ], { empty: "Nothing yet." });
  repairTable.el.style.maxHeight = "160px";
  const oldChain = () => b.ptr ?? b.ptrCandidates?.[0] ?? null;
  function useChain(c: { base: number; offsets: number[]; global?: number }) {
    const old = b.ptr;
    b.ptr = { base: c.base, offsets: [...c.offsets], ...(c.global !== undefined ? { global: c.global } : {}) };
    if (old) b.ptrCandidates = [b.ptr, ...(b.ptrCandidates ?? []).filter((x) => JSON.stringify(x) !== JSON.stringify(b.ptr) && JSON.stringify(x) !== JSON.stringify(old))].slice(0, 5000);
    void ctx.saveData(); env.changed();
    toast("Pointer path repaired: " + formatChain(b.ptr), "ok", 4000);
  }
  async function repair() {
    const c = oldChain();
    const target = best >= 0 ? best : real();
    if (!c) return toast("this row has no pointer path to repair", "info");
    if (target < 0) return toast("find the value first (or type its address)", "error");
    try {
      const r = await rpc<{ rows: any[]; truncated: boolean; range: { lo: number; hi: number } }>("anchor.repair", { chain: c, target, type });
      repairTable.setRows(r.rows.slice(0, 200));
      repairNote.textContent = r.rows.length
        ? `${r.rows.length} way(s) to reach ${hex(target)} close to the old path (static range ${hex(r.range.hi, 4)} scanned)${r.truncated ? " · stopped at the step limit" : ""}. Cheapest first.`
        : `No close variation of the old path reaches ${hex(target)}. The structure changed more than an offset or a base — scan a new path from this address with ⛓ (the row follows the address in the meantime).`;
    } catch (e) { toast(errMsg(e), "error"); }
  }

  // ---- layout --------------------------------------------------------------------------------------
  const body = h("div", { class: "stack", style: { minWidth: "860px", gap: "8px" } });
  body.append(
    h("div", { class: "muted" }, "A pointer path dies on every update. An anchor remembers what the value sits next to — GUID / id fields (exact) plus a tolerant fingerprint (floats, pointers, constants) — and finds it again with one scan of memory. Capture it now; capture again in another game state or run (Refine) so changing words are learned as wildcards."),
    h("div", { class: "row" }, field("Value address (this run)", addrIn), field("Keys (GUID / id)", keysIn),
      h("button", { onclick: async () => { const a = real(); if (a < 0) return; try { const r = await rpc<any[]>("anchor.suggest", { addr: a }); suggest.replaceChildren(...(r.length ? [h("span", { class: "muted" }, "click to use as a key:"), ...r.map((s) => h("button", { title: String(s.value), onclick: () => { keysIn.value = (keysIn.value.trim() ? keysIn.value.trim() + ", " : "") + `${s.off < 0 ? "-" : ""}0x${Math.abs(s.off).toString(16)}:${s.type}`; } }, `${fmtOff(s.off)} ${s.type} = ${String(s.value).length > 14 ? String(s.value).slice(0, 12) + "…" : s.value}`))] : [h("span", { class: "muted" }, "no identifier-looking words nearby")])); } catch (e) { toast(errMsg(e), "error"); } } }, "Suggest keys")),
    suggest,
    h("div", { class: "row" }, field("Window before", before), field("after", after), field("Slide ±", slideIn, "how far the value may have moved relative to its keys (a field inserted between them in the new build)"), field("Min match %", minIn), h("label", { class: "chk", title: "when the stored path / address stops matching the anchor, the cheat table re-finds the value by itself (only if the best candidate is clear)" }, autoChk, "Auto re-find in the cheat table")),
    h("div", { class: "row" }, h("button", { class: "primary", onclick: () => void capture(false) }, "Capture"), h("button", { onclick: () => void capture(true), title: "learn from a second run / state: what stays equal stays exact, what changes becomes a wildcard" }, "Refine with this run"), h("button", { onclick: () => void check() }, "Check at address"), field("Add field", addIn), h("button", { onclick: () => void addField() }, "Add"), status),
    warn, summary, table.el,
    h("div", { class: "row", style: { borderTop: "1px solid var(--line)", paddingTop: "8px" } }, h("b", null, "After an update:"), findBtn, stopBtn, bar),
    note, hitTable.el,
    ...(oldChain() ? [h("div", { class: "row", style: { borderTop: "1px solid var(--line)", paddingTop: "8px" } }, h("b", null, "Pointer path:"), h("button", { onclick: () => void repair(), title: "tries a moved static cell and drifted offsets around the old path, targeting the re-found address" }, "Repair the old path for this address"), h("span", { class: "muted" }, formatChain(oldChain()!))), repairNote, repairTable.el] : []),
  );
  renderFields();
  if (start >= 0 && draft) void check(start);

  const close = modal(`Anchor for ${b.desc || hex(b.anchorHint ?? b.addr)}`, body, [
    ...(b.anchor ? [{ label: "Remove anchor", onClick: () => { delete b.anchor; delete b.anchorHint; void ctx.saveData(); env.changed(); closed = true; void rpc("anchor.cancel", { key: jobKey }).catch(() => {}); } }] : []),
    { label: "Save anchor", primary: true, onClick: () => { if (!draft) { toast("nothing to save — capture first", "info"); return false; } applyInputs(); b.anchor = JSON.parse(JSON.stringify(draft)) as Anchor; void ctx.saveData(); env.changed(); closed = true; void rpc("anchor.cancel", { key: jobKey }).catch(() => {}); toast("Anchor saved on this row", "ok", 1800); } },
    { label: "Close", onClick: () => { closed = true; void rpc("anchor.cancel", { key: jobKey }).catch(() => {}); } },
  ]);
  void close;
}
