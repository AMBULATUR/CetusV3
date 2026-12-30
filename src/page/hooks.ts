import { ModuleRec, PageConfig } from "./module-rec";
import { CetusInstance, Emit } from "./instance";
import { addInstance } from "./registry";
import { exportsOf } from "./native";

export interface Registry {
  instances: CetusInstance[];
}

function toU8(src: BufferSource): Uint8Array {
  if (ArrayBuffer.isView(src)) return new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
  return new Uint8Array(src as ArrayBuffer);
}

export function installHooks(opts: {
  cfg: () => PageConfig;
  ready: () => Promise<void>;
  registry: Registry;
  emit: Emit;
  log: (msg: string) => void;
}): void {
  const W = WebAssembly as any;
  const N = {
    instantiate: W.instantiate.bind(W),
    compile: W.compile.bind(W),
    compileStreaming: W.compileStreaming?.bind(W),
    instantiateStreaming: W.instantiateStreaming?.bind(W),
    Module: W.Module as typeof WebAssembly.Module,
    Instance: W.Instance as typeof WebAssembly.Instance,
  };
  Object.defineProperty(window, "__cetusNative", { value: true, enumerable: false }); // double-injection marker only
  const modRecs = new WeakMap<object, ModuleRec>();

  const prepare = (src: BufferSource, imports?: unknown): ModuleRec => {
    const t0 = performance.now();
    let rec: ModuleRec;
    try {
      rec = new ModuleRec(toU8(src), opts.cfg(), imports);
    } catch (e) {
      console.error("[cetus] module processing crashed; loading original", e);
      rec = new ModuleRec(new Uint8Array(0), { ...opts.cfg(), enabled: false });
      rec.out = toU8(src);
      rec.orig = rec.out;
    }
    if (isInstrumented(rec) && rec.model!.memories.some((m) => m.limits.shared)) void ensurePlain(rec); // threaded module: workers will need it
    opts.log(`module ${rec.orig.length} bytes processed in ${(performance.now() - t0).toFixed(0)} ms` + (rec.error ? ` (${rec.error})` : ""));
    return rec;
  };

  const makeInstance = (rec: ModuleRec, importObject: any): CetusInstance => {
    const inst = new CetusInstance(rec, opts.cfg(), opts.emit, location.host + location.pathname);
    if (rec.rr && rec.rr.K) importObject.__cetus = inst.imports;
    return inst;
  };
  // Exports that only exist because Cetus added them (the memory, watch globals, ...) must not be visible to
  // the page: they would hand it memory the original module deliberately kept private. Shadowing `exports` on the
  // real instance is not enough - the native prototype getter (also the one of another frame) still reads it. So the
  // page gets a stand-in object with no internal slot, and never a reference to the real instance.
  // Index loops and character tests only: page scripts may have replaced array / string methods.
  const { keys, create, freeze, defineProperty, getPrototypeOf } = Object;
  const publicInstance = (inst: CetusInstance, instance: WebAssembly.Instance): WebAssembly.Instance => {
    const real = exportsOf(instance) as Record<string, unknown>;
    const original: Record<string, boolean> = create(null);
    const declared = inst.rec.model?.exports;
    if (declared) for (let i = 0; i < declared.length; i++) original[declared[i]!.name] = true;
    const names = keys(real);
    const pub: Record<string, unknown> = create(null);
    let hidden = false;
    for (let i = 0; i < names.length; i++) {
      const n = names[i]!;
      if (n[0] === "_" && n[1] === "_" && n[2] === "c" && n[3] === "_" && !original[n]) hidden = true;
      else pub[n] = real[n];
    }
    if (!hidden) return instance;
    const facade = create(getPrototypeOf(instance)) as WebAssembly.Instance;
    defineProperty(facade, "exports", { value: freeze(pub), enumerable: true });
    return facade;
  };
  // Cetus must never break the host page: bookkeeping is guarded. Returns what the page may see.
  const finish = (inst: CetusInstance, instance: WebAssembly.Instance, importObject: any): WebAssembly.Instance => {
    try {
      inst.attach(instance, importObject);
      addInstance(opts.registry.instances, inst);
      opts.emit("instance", inst.info());
      opts.log(`instance #${inst.id} ready` + (inst.memory ? `, memory ${(inst.memory.buffer.byteLength / 65536) | 0} pages` : ", NO MEMORY FOUND"));
    } catch (e) {
      console.error("[cetus] failed to register instance", e);
    }
    return publicInstance(inst, instance); // not guarded: failing is better than leaking
  };
  const withTimeout = async () => {
    await Promise.race([opts.ready(), new Promise((r) => setTimeout(r, 400))]);
  };

  // Modules built by Cetus import "__cetus". If one reaches an instantiate call through a path we
  // did not intercept (IndexedDB cache, another realm), satisfy the import with no-ops so the page never breaks.
  const noop = { hit() {}, fhit() {}, bp() {}, bpl() {} };
  const ensureNoopImports = (mod: WebAssembly.Module, imports: any) => {
    try {
      if (imports && typeof imports === "object" && !imports.__cetus && N.Module.imports(mod).some((i) => i.module === "__cetus")) imports.__cetus = noop;
    } catch { /* not a module */ }
  };

  // Web Workers (e.g. Emscripten pthreads) receive the compiled Module via postMessage and instantiate it
  // themselves. Content scripts do not run in workers, so they must get a plain build without Cetus imports.
  // NOTE: Chrome refuses synchronous `new WebAssembly.Module()` above 8 MB on the main thread, so the plain
  // build is compiled asynchronously and the postMessage is deferred (in order) until it is ready.
  const isInstrumented = (rec: ModuleRec | undefined): rec is ModuleRec => !!rec && !!rec.rr && rec.rr.K > 0 && !!rec.model;
  const ensurePlain = (rec: ModuleRec): Promise<WebAssembly.Module | null> => {
    if (rec.plain) return Promise.resolve(rec.plain);
    if (!rec.plainP) {
      rec.plainP = (async () => {
        const wb = rec.workerBytes();
        let bytes = wb.bytes;
        try {
          try {
            rec.plain = await N.compile(bytes as BufferSource);
            rec.plainKind = wb.instrumented ? "instrumented" : "plain";
          } catch (e) {
            if (!wb.instrumented) throw e;
            console.warn("[cetus] instrumented worker build did not compile; workers get the plain module", e);
            bytes = rec.orig;
            rec.plain = await N.compile(bytes as BufferSource);
            rec.plainKind = "plain";
          }
          opts.log(`worker module ready (${rec.plainKind}, ${bytes.length} bytes)` + (rec.plainKind === "instrumented" ? ` — watchpoints are shared via linear memory @0x${rec.sharedCtrl.toString(16)}` : ""));
        } catch (e) {
          console.error("[cetus] could not build the worker-safe module; workers would receive the instrumented one", e);
          rec.plain = null;
        }
        return rec.plain;
      })();
    }
    return rec.plainP;
  };
  const collect = (v: any, out: Set<ModuleRec>, depth = 0): void => {
    if (v instanceof N.Module) { const r = modRecs.get(v); if (isInstrumented(r)) out.add(r); return; }
    if (depth > 4 || v === null || typeof v !== "object") return;
    if (Array.isArray(v)) { for (const x of v) collect(x, out, depth + 1); return; }
    if (Object.getPrototypeOf(v) !== Object.prototype) return;
    for (const k of Object.keys(v)) collect(v[k], out, depth + 1);
  };
  const substitute = (v: any, depth = 0): any => {
    if (v instanceof N.Module) { const r = modRecs.get(v); return isInstrumented(r) && r.plain ? r.plain : v; }
    if (depth > 4 || v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) {
      let changed = false;
      const out = v.map((x) => { const y = substitute(x, depth + 1); if (y !== x) changed = true; return y; });
      return changed ? out : v;
    }
    if (Object.getPrototypeOf(v) !== Object.prototype) return v;
    let copy: any = null;
    for (const k of Object.keys(v)) {
      const y = substitute(v[k], depth + 1);
      if (y !== v[k]) { if (!copy) copy = { ...v }; copy[k] = y; }
    }
    return copy ?? v;
  };
  const queues = new WeakMap<object, Promise<void>>();
  for (const proto of [typeof Worker !== "undefined" ? Worker.prototype : null, typeof MessagePort !== "undefined" ? MessagePort.prototype : null]) {
    if (!proto) continue;
    const orig = proto.postMessage as (...a: unknown[]) => void;
    (proto as any).postMessage = function (this: object, msg: unknown, ...rest: unknown[]) {
      let need: Set<ModuleRec>;
      try { need = new Set(); collect(msg, need); } catch { need = new Set(); }
      const pendingQ = queues.get(this);
      const wait = [...need].filter((r) => !r.plain);
      if (!pendingQ && !wait.length) {
        let m = msg;
        try { m = substitute(msg); } catch { /* send as is */ }
        return orig.call(this, m, ...rest);
      }
      // defer, but keep message order for this target
      const p: Promise<void> = (pendingQ ?? Promise.resolve())
        .then(() => Promise.all(wait.map(ensurePlain)))
        .then(() => { let m = msg; try { m = substitute(msg); } catch { /* as is */ } orig.call(this, m, ...rest); })
        .catch((e) => { console.error("[cetus] deferred postMessage failed", e); try { orig.call(this, msg, ...rest); } catch { /* ignore */ } });
      queues.set(this, p);
      void p.finally(() => { if (queues.get(this) === p) queues.delete(this); });
    };
  }

  // ---- streaming ------------------------------------------------------------
  // Same gatekeeping as the native streaming API: a Response that is not a successful, non-opaque
  // `application/wasm` response must be rejected instead of being compiled as bytes.
  const streamBytes = async (src: Response | Promise<Response>): Promise<ArrayBuffer> => {
    const res = (await src) as Response;
    if (!res || typeof res.arrayBuffer !== "function" || !res.headers) throw new TypeError("WebAssembly streaming: argument must be a Response or a Promise<Response>");
    if (res.type === "opaque" || res.type === "opaqueredirect" || res.type === "error") throw new TypeError("WebAssembly streaming: response is not CORS-same-origin");
    if (!res.ok) throw new TypeError(`WebAssembly streaming: HTTP status code is not ok (${res.status})`);
    const essence = (res.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (essence !== "application/wasm") throw new TypeError("WebAssembly streaming: incorrect response MIME type. Expected 'application/wasm'.");
    if (res.bodyUsed) throw new TypeError("WebAssembly streaming: response body has already been consumed");
    return res.arrayBuffer();
  };

  // ---- compile --------------------------------------------------------------
  W.compile = async function (src: BufferSource) {
    await withTimeout();
    const rec = prepare(src);
    const mod = await N.compile(rec.out);
    modRecs.set(mod, rec);
    return mod;
  };
  if (N.compileStreaming) {
    W.compileStreaming = async function (src: Response | Promise<Response>) {
      const buf = await streamBytes(src);
      await withTimeout();
      const rec = prepare(buf);
      const mod = await N.compile(rec.out);
      modRecs.set(mod, rec);
      return mod;
    };
  }

  // ---- instantiate ----------------------------------------------------------
  W.instantiate = async function (src: any, imports?: any) {
    imports = imports ?? {};
    if (src instanceof N.Module) {
      let rec = modRecs.get(src);
      if (!rec) { rec = new ModuleRec(new Uint8Array(0), { ...opts.cfg(), enabled: false }); ensureNoopImports(src, imports); }
      const inst = makeInstance(rec, imports);
      const instance = await N.instantiate(src, imports);
      return finish(inst, instance, imports);
    }
    await withTimeout();
    const rec = prepare(src, imports);
    const inst = makeInstance(rec, imports);
    const res = await N.instantiate(rec.out, imports);
    modRecs.set(res.module, rec);
    res.instance = finish(inst, res.instance, imports);
    return res;
  };
  if (N.instantiateStreaming) {
    W.instantiateStreaming = async function (src: Response | Promise<Response>, imports?: any) {
      imports = imports ?? {};
      const buf = await streamBytes(src);
      await withTimeout();
      const rec = prepare(buf, imports);
      const inst = makeInstance(rec, imports);
      const out = await N.instantiate(rec.out, imports);
      modRecs.set(out.module, rec);
      out.instance = finish(inst, out.instance, imports);
      return out;
    };
  }

  // ---- constructors -----------------------------------------------------------
  W.Module = new Proxy(N.Module, {
    construct(target, args) {
      const rec = prepare(args[0]);
      const mod = new target(rec.out as BufferSource);
      modRecs.set(mod, rec);
      return mod;
    },
  });
  W.Instance = new Proxy(N.Instance, {
    construct(target, args) {
      const module = args[0];
      const imports = args[1] ?? {};
      args[1] = imports;
      let rec = modRecs.get(module);
      if (!rec) { rec = new ModuleRec(new Uint8Array(0), { ...opts.cfg(), enabled: false }); ensureNoopImports(module, imports); }
      const inst = makeInstance(rec, imports);
      return finish(inst, new target(module, imports), imports);
    },
  });
}
