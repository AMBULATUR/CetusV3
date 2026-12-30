/**
 * Isolated-world content script: relays between the page (main world) and the extension, and owns the
 * in-page script hotkeys (so they work while playing, with or without the workspace tab open).
 */
import { comboFromEvent } from "../shared/hotkey";
import { SCRIPTS_KEY, Script, normalizeStore, rowsForScript } from "../shared/scriptstore";
import { pageKeyFromUrl } from "../shared/pagekey";
import { contentChannel } from "../shared/channel";

const FLAG = "__cetusContentLoaded";
if (!(window as any)[FLAG]) {
  (window as any)[FLAG] = true;

  // includes the scheme (except for https), so http://x/p and https://x/p never share saved data
  const pageKey = () => pageKeyFromUrl(location.href, window.origin);
  /** an instance announced itself in this frame: only then are script sources handed to the page */
  let seenInstance = false;
  const EVT_TYPES = new Set(["instance", "hits", "quit"]);
  let cfgJson: string | null = null;

  const pushConfig = () => { if (cfgJson) channel.send("cfg", cfgJson); };
  const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Number(n) | 0));

  const loadConfig = () => {
    try {
      chrome.storage.local.get(["savedOptions", "savedPatches", "cetusPageData"], (r) => {
        const o = (r?.savedOptions ?? {}) as any;
        const key = pageKey(); // "" for frames without a usable origin: nothing per-page applies there
        const saved = key ? r?.cetusPageData?.[key] : undefined;
        const patches = ((r?.savedPatches ?? []) as any[]).filter((p) => p && p.enabled && key !== "" && p.url === key);
        cfgJson = JSON.stringify({
          enabled: o.enabled !== false,
          instrument: {
            slots: clamp(o.wpCount ?? 8, 0, 16),
            write: (o.enableWatchpoints ?? 7) & 6 ? true : false,
            read: (o.enableWatchpoints ?? 7) & 1 ? true : false,
            funcHooks: o.funcHooks !== false,
            funcSlots: clamp(o.funcSlots ?? 8, 0, 16),
          },
          patches, pauseOnHit: !!o.pauseOnHit, logLevel: o.logLevel ?? 0,
          // 0 = off. A block in linear memory is only used when the user reserved that address explicitly.
          sharedCtrl: o.sharedCtrlOptIn === true && Number.isInteger(o.sharedCtrl) && o.sharedCtrl >= 8 && (o.sharedCtrl & 7) === 0 ? o.sharedCtrl : 0,
          codeAnchors: ((saved?.bookmarks ?? []) as any[]).filter((b) => b?.code?.v === 1 && Array.isArray(b.code.sites)).slice(0, 16).map((b) => ({ bid: String(b.id), anchor: b.code })),
          lineBps: ((saved?.lineBps ?? []) as any[]).filter((b) => Number.isInteger(b?.func) && Number.isInteger(b?.off)).map((b) => ({ func: b.func, off: b.off, enabled: b.enabled !== false, cond: b.cond || "", pause: !!b.pause })),
        });
        pushConfig();
      });
    } catch { /* extension context invalidated */ }
  };

  // ---------------------------------------------------------------- page bridge
  let rid = 1;
  const pending = new Map<number, (r: any) => void>();
  function callPage(inst: number, op: string, args: unknown, timeoutMs = 60000): Promise<any> {
    return new Promise((resolve) => {
      const id = rid++;
      const timer = setTimeout(() => { pending.delete(id); resolve({ rid: id, ok: false, error: "page did not answer (is it busy?)" }); }, timeoutMs);
      pending.set(id, (r) => { clearTimeout(timer); pending.delete(id); resolve(r); });
      channel.send("req", JSON.stringify({ rid: id, inst, op, args }));
    });
  }
  function onResponse(detail: string) {
    let r: any;
    try { r = JSON.parse(detail); } catch { return; }
    pending.get(r?.rid)?.(r);
  }

  // Events arrive on the private channel, but their content still comes from a page's JavaScript realm: only known
  // types are relayed, the envelope is rebuilt (it cannot override `cetus`), and the url an instance reports is
  // replaced by the real location of this frame. The workspace derives its persistence key from the
  // browser-provided sender URL and origin, never from anything in the payload.
  function onEvent(detail: string) {
    try {
      if (!chrome.runtime?.id) return;
      const m = JSON.parse(detail);
      if (!m || typeof m !== "object" || typeof m.type !== "string" || !EVT_TYPES.has(m.type)) return;
      let data = m.data;
      if (m.type === "instance") {
        if (!data || typeof data !== "object") return;
        data = { ...data, url: location.host + location.pathname };
        seenInstance = true;
      }
      chrome.runtime.sendMessage({ type: m.type, data, cetus: "event" }).catch(() => {});
    } catch { /* no listener / context invalidated */ }
  }

  const secret = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  const channel = contentChannel(window, secret, { hello: pushConfig, res: onResponse, evt: onEvent });

  loadConfig();

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.cetus === "announce") { void callPage(-1, "announce", null, 5000); return false; }
    if (msg && msg.cetus === "runSlot") { void runBySlot(Number(msg.slot)); return false; }
    if (!msg || msg.cetus !== "req") return false;
    void callPage(msg.inst, msg.op, msg.args).then(sendResponse);
    return true;
  });
  chrome.storage.onChanged.addListener((ch) => {
    if (ch.savedOptions || ch.savedPatches || ch.cetusPageData) loadConfig();
    if (ch[SCRIPTS_KEY]) void loadScripts();
  });

  // ---------------------------------------------------------------- script hotkeys
  let scripts: Script[] = [];
  const mine = (s: Script) => s.enabled && (s.scope === "*" || (pageKey() !== "" && s.scope === pageKey()));
  async function loadScripts() {
    try {
      const r = await chrome.storage.local.get(SCRIPTS_KEY);
      scripts = normalizeStore(r[SCRIPTS_KEY]).folders.flatMap((f) => f.scripts).filter(mine);
    } catch { scripts = []; }
  }
  void loadScripts();

  async function runScript(s: Script) {
    if (!seenInstance) return; // no WebAssembly instance announced in this frame: do not put script source on the page's event bus
    let bms: any[] = [];
    try { bms = ((await chrome.storage.local.get("cetusPageData")).cetusPageData?.[pageKey()]?.bookmarks ?? []) as any[]; } catch { /* ignore */ }
    const r = await callPage(-1, "script.run", { id: s.id, name: s.name, code: s.code, rows: rowsForScript(bms), silent: s.silent }, 15000);
    // frames without a WebAssembly instance answer with an error; that is expected and silent
    if (!r.ok && !/no WebAssembly instance/.test(r.error ?? "")) console.warn("[cetus] script failed:", r.error);
  }
  async function runBySlot(slot: number) {
    if (!scripts.length) await loadScripts();
    const s = scripts.find((x) => x.slot === slot);
    if (s) void runScript(s);
  }

  window.addEventListener("keydown", (e) => {
    if (!e.isTrusted) return; // synthetic KeyboardEvents dispatched by the page are not a user pressing a hotkey
    if (!scripts.length || e.repeat) return;
    const combo = comboFromEvent(e);
    if (!combo) return;
    const s = scripts.find((x) => x.hotkey === combo);
    if (!s) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    void runScript(s);
  }, true);
}
export {};
