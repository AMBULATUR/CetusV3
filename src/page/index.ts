/**
 * Main-world entry. Runs at document_start, before any page script, and wraps the
 * WebAssembly API so every module is analysed / instrumented / patched.
 *
 * Transport (to the isolated-world content script, which relays to the extension):
 * Event names carry a per-frame random suffix, see shared/channel.ts.
 *   cetus:cfg   content -> page   { ...PageConfig }
 *   cetus:hello page -> content   ask for config
 *   cetus:req   content -> page   { rid, inst, op, args }
 *   cetus:res   page -> content   { rid, ok, result | error }
 *   cetus:evt   page -> content   { type, data }
 */
import { DEFAULT_CONFIG, PageConfig } from "./module-rec";
import { installHooks, Registry } from "./hooks";
import { installEngines } from "./engines";
import { pageChannel } from "../shared/channel";
import { eachInstance, findInstance, largestInstance } from "./registry";

// Nothing is published on `window` for page scripts to find: the instance registry (and with it every
// WebAssembly.Memory) stays inside this closure. Double injection is detected through the native-function
// holder that installHooks() defines, which carries no analysis state.
if (!Object.prototype.hasOwnProperty.call(window, "__cetusNative")) {
  const cfg: PageConfig = { ...DEFAULT_CONFIG };
  let resolveReady: () => void;
  const readyP = new Promise<void>((r) => (resolveReady = r));
  const registry: Registry = { instances: [] };

  const stringify = JSON.stringify, parse = JSON.parse; // captured before any page script can replace them
  const json = (v: unknown) => stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
  const emit = (type: string, data: unknown) => channel.send("evt", json({ type, data }));
  const log = (msg: string) => {
    if (cfg.logLevel > 0) console.log("%c CETUS ", "background:#0e7490;color:#fff;border-radius:3px", msg);
  };

  const onConfig = (detail: string) => {
    try {
      Object.assign(cfg, parse(detail));
      resolveReady();
    } catch (err) {
      console.error("[cetus] bad config", err);
    }
  };

  const onRequest = async (detail: string) => {
    let rid = -1;
    try {
      const req = parse(detail);
      rid = req.rid;
      let result: unknown;
      if (req.inst === -1) {
        if (req.op === "list") {
          const out: unknown[] = [];
          eachInstance(registry.instances, (i) => { out[out.length] = i.info(); });
          result = out;
        }
        else if (req.op === "script.run" || req.op === "script.stop") {
          // hotkey path: no explicit instance — use the one with memory (largest wins)
          const asked = req.args?.inst !== undefined ? findInstance(registry.instances, req.args.inst) : null;
          const pick = asked?.memory ? asked : largestInstance(registry.instances);
          if (!pick) throw new Error("no WebAssembly instance in this frame");
          result = await pick.handle(req.op, req.args);
        }
        else if (req.op === "announce") { eachInstance(registry.instances, (i) => emit("instance", i.info())); result = true; }
        else throw new Error("unknown global op " + req.op);
      } else {
        const inst = findInstance(registry.instances, req.inst);
        if (!inst) throw new Error("instance no longer exists (page reloaded?)");
        result = await inst.handle(req.op, req.args);
      }
      channel.send("res", json({ rid, ok: true, result }));
    } catch (err) {
      channel.send("res", json({ rid, ok: false, error: String((err as Error)?.message ?? err) }));
    }
  };

  const channel = pageChannel(window, { cfg: onConfig, req: (d) => void onRequest(d) });

  window.addEventListener("pagehide", () => emit("quit", { all: true }));

  installHooks({ cfg: () => cfg, ready: () => readyP, registry, emit, log });
  installEngines({ cfg: () => cfg, instances: registry.instances, emit });
}
export {};
