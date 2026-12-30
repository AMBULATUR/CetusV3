/**
 * Engine adapters for games whose state is NOT raw data in WebAssembly linear memory
 * (JavaScript engines, and Ren'Py whose values are Python objects).
 *
 * Numbers and booleans are mirrored into a private WebAssembly.Memory, one 64-byte record each:
 *   +0  f64   value (booleans are 0 / 1)
 *   +8  utf-8 name, NUL terminated
 * so Scanner (type f64), Strings, Memory, cheat table, freeze and scripts work unchanged.
 * The WebAssembly instrumentation path is not touched.
 */
import { ModuleRec, PageConfig } from "./module-rec";
import { CetusInstance, Emit } from "./instance";
import { addInstance } from "./registry";

declare const $gameParty: unknown, $gameActors: unknown, $gameVariables: unknown, $gameSwitches: unknown;

export interface Root {
  name: string;
  get: () => unknown;
  /** called after Cetus changed a value, for engines where assigning the object is not enough */
  onSet?: (path: string[], value: number | boolean) => void;
}

export const RECORD = 64;
const reflectApply = Reflect.apply;
const PAGES = 16;
const CAPACITY = (PAGES * 65536) / RECORD;
const MAX_DEPTH = 6;

interface Entry { root: Root; path: string[]; addr: number; last: number }

export class Mirror {
  readonly memory = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES });
  private dv = new DataView(this.memory.buffer);
  private entries = new Map<string, Entry>();
  full = false;

  get size(): number { return this.entries.size; }

  /** find values that are not mirrored yet; existing records never move */
  discover(roots: Root[]): void {
    for (const root of roots) {
      const seen = new Set<object>();
      const walk = (obj: unknown, path: string[]) => {
        if (!obj || typeof obj !== "object" || seen.has(obj) || ArrayBuffer.isView(obj)) return;
        if (typeof Node !== "undefined" && obj instanceof Node) return;
        seen.add(obj);
        for (const key of Object.keys(obj)) {
          const d = Object.getOwnPropertyDescriptor(obj, key);
          if (!d || !("value" in d) || d.writable === false) continue; // never run getters
          const p = [...path, key];
          if (typeof d.value === "number" || typeof d.value === "boolean") this.add(root, p, Number(d.value));
          else if (p.length < MAX_DEPTH) walk(d.value, p);
        }
      };
      try { walk(root.get(), []); } catch { /* engine is mid-update: try again next time */ }
    }
  }

  private add(root: Root, path: string[], value: number): void {
    const name = [root.name, ...path].join(".");
    if (this.entries.has(name)) return;
    // address 0 is left empty so that it keeps meaning "null"
    const addr = (this.entries.size + 1) * RECORD;
    if (addr + RECORD > this.memory.buffer.byteLength) { this.full = true; return; }
    this.dv.setFloat64(addr, value, true);
    // keep the END of long names: it is the most specific part
    const bytes = new TextEncoder().encode(name).slice(-(RECORD - 9));
    new Uint8Array(this.memory.buffer).set(bytes, addr + 8);
    this.entries.set(name, { root, path, addr, last: value });
  }

  /** two-way: a record changed by Cetus is written to the game, otherwise the game's value is copied in */
  sync(): void {
    for (const e of this.entries.values()) {
      try {
        let obj: any = e.root.get();
        for (let i = 0; obj && i < e.path.length - 1; i++) obj = obj[e.path[i]!];
        const key = e.path[e.path.length - 1]!;
        const cur = obj?.[key];
        if (typeof cur !== "number" && typeof cur !== "boolean") continue;
        const mine = this.dv.getFloat64(e.addr, true);
        if (!Object.is(mine, e.last) && Number.isFinite(mine)) {
          const value = typeof cur === "boolean" ? mine !== 0 : mine;
          obj[key] = value;
          e.root.onSet?.(e.path, value);
          e.last = typeof cur === "boolean" ? Number(value) : mine;
        } else e.last = Number(cur);
        this.dv.setFloat64(e.addr, e.last, true);
      } catch { /* read-only or vanished value */ }
    }
  }
}

/** Ren'Py web: Python variables are reachable through the engine's own JavaScript bridge (renpy_exec / renpy_set). */
function renpyRoot(): Root {
  let cache: Record<string, unknown> = {};
  let busy = false;
  const query = "import store; result = dict((k, v) for k, v in vars(store).items() if not k.startswith('_') and type(v) in (int, float, bool))";
  return {
    name: "renpy",
    get: () => {
      const w = window as any;
      if (!busy) {
        busy = true;
        w.renpy_exec(query).then((r: Record<string, unknown>) => { cache = r ?? {}; }, () => {})
          .finally(() => setTimeout(() => { busy = false; }, 500));
      }
      return cache;
    },
    onSet: (path, value) => {
      const name = path[0]!;
      if (/^[A-Za-z_]\w*$/.test(name)) void (window as any).renpy_set(name, value)?.catch(() => {});
    },
  };
}

export function detectEngines(): Root[] {
  const roots: Root[] = [];
  const add = (name: string, get: () => unknown) => { roots.push({ name, get }); };
  // RPG Maker MV / MZ (referenced directly: they are not necessarily properties of window)
  if (typeof $gameParty !== "undefined" && $gameParty) {
    add("party", () => $gameParty);
    add("actors", () => $gameActors);
    add("variables", () => $gameVariables);
    add("switches", () => $gameSwitches);
  }
  // Twine / SugarCube
  const sc = (window as any).SugarCube;
  if (sc?.State?.variables) add("sugarcube", () => (window as any).SugarCube.State.variables);
  // Ren'Py web
  if (typeof (window as any).renpy_exec === "function") roots.push(renpyRoot());
  return roots;
}

export function installEngines(opts: { cfg: () => PageConfig; instances: CetusInstance[]; emit: Emit }): void {
  let mirror: Mirror | null = null;
  let roots: Root[] = [];
  let inst: CetusInstance | null = null;

  setInterval(() => {
    if (!opts.cfg().enabled) return;
    // keep the first root object per name: the Ren'Py one holds a cache
    for (const r of detectEngines()) if (!roots.some((x) => x.name === r.name)) roots.push(r);
    if (!roots.length) return;
    mirror ??= new Mirror();
    mirror.sync();
    mirror.discover(roots);
    if (inst || !mirror.size) return;

    const rec = new ModuleRec(new Uint8Array(0), { ...opts.cfg(), enabled: false });
    rec.error = null;
    rec.notes = [`engine values (${roots.map((r) => r.name).join(", ")}): scan with type f64, names are in Strings`];
    const m = mirror;
    const created = new CetusInstance(rec, opts.cfg(), opts.emit, location.host + location.pathname);
    created.attach(null, {});
    created.memory = m.memory;
    // sync around every request so reads are fresh and writes reach the game at once
    const handle = created.handle; // no .bind(): a replaced Function.prototype.bind would receive the instance
    created.handle = async (op, args) => {
      m.sync();
      try { return await reflectApply(handle, created, [op, args]); } finally { m.sync(); }
    };
    inst = created;
    addInstance(opts.instances, created);
    opts.emit("instance", created.info());
  }, 1000);

  // carries timer freezes and script writes to the game
  setInterval(() => mirror?.sync(), 100);
}
