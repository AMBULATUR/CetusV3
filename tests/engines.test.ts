import { afterEach, describe, expect, it, vi } from "vitest";
import { installEngines, RECORD } from "../src/page/engines";
import { DEFAULT_CONFIG } from "../src/page/module-rec";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function start() {
  const instances: any[] = [];
  installEngines({ cfg: () => ({ ...DEFAULT_CONFIG }), instances, emit: () => {} });
  vi.advanceTimersByTime(1100);
  return instances;
}
const find = (i: any, name: string) => {
  const u8 = new Uint8Array(i.memory.buffer);
  for (let a = RECORD; a < u8.length; a += RECORD)
    if (new TextDecoder().decode(u8.slice(a + 8, a + RECORD)).replace(/\0.*$/, "") === name) return a;
  throw new Error("not found " + name);
};

describe("engine mirror", () => {
  it("scans, writes and freezes SugarCube variables through the normal ops", async () => {
    vi.useFakeTimers();
    const variables = { gold: 150, flag: false, hero: { hp: 30 } };
    vi.stubGlobal("window", { SugarCube: { State: { variables } } });
    vi.stubGlobal("location", { host: "h", pathname: "/" });
    const [inst] = start();
    const gold = find(inst, "sugarcube.gold");

    await inst.handle("scan.first", { type: "f64", cmp: "eq", value: "150", align: true, lower: 0, upper: 0 });
    const page: any = await inst.handle("scan.page", { offset: 0, limit: 10 });
    expect(page.rows.map((r: any) => r.addr)).toEqual([gold]);

    await inst.handle("write", { addr: gold, type: "f64", value: "999" });
    expect(variables.gold).toBe(999);
    await inst.handle("write", { addr: find(inst, "sugarcube.flag"), type: "f64", value: "1" });
    expect(variables.flag).toBe(true);

    const r: any = await inst.handle("cheat.freeze", { addr: find(inst, "sugarcube.hero.hp"), type: "f64", mode: "hard", value: "30" });
    expect(r.mode).toBe("timer");
    variables.hero.hp = 1;
    vi.advanceTimersByTime(600);
    expect(variables.hero.hp).toBe(30);
  });

  it("writes Ren'Py variables through the bridge", async () => {
    vi.useFakeTimers();
    const store = { money: 10 };
    const renpy_set = vi.fn(async (k: string, v: number) => { (store as any)[k] = v; });
    vi.stubGlobal("window", { renpy_exec: async () => ({ ...store }), renpy_set });
    vi.stubGlobal("location", { host: "h", pathname: "/" });
    const instances = start();
    await vi.advanceTimersByTimeAsync(2000);
    const inst = instances[0];
    await inst.handle("write", { addr: find(inst, "renpy.money"), type: "f64", value: "500" });
    await vi.advanceTimersByTimeAsync(1500);
    expect(renpy_set).toHaveBeenCalledWith("money", 500);
    expect(store.money).toBe(500);
  });
});
