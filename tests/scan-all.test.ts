import { describe, expect, it } from "vitest";
import { CetusInstance } from "../src/page/instance";
import { DEFAULT_CONFIG, ModuleRec } from "../src/page/module-rec";

function make() {
  const inst = new CetusInstance(new ModuleRec(new Uint8Array(0), { ...DEFAULT_CONFIG, enabled: false }), DEFAULT_CONFIG, () => {}, "t");
  inst.memory = new WebAssembly.Memory({ initial: 1 });
  return { inst, dv: new DataView(inst.memory.buffer) };
}
const base = { align: true, lower: 0, upper: 0 };

describe("scanner", () => {
  it("returns rows for text searches, including non-ASCII", async () => {
    const { inst } = make();
    new Uint8Array(inst.memory!.buffer).set(new TextEncoder().encode("Ünit"), 64);
    const s: any = await inst.handle("scan.pattern", { kind: "ascii", text: "Ünit", lower: 0, upper: 0 });
    expect(s).toMatchObject({ count: 1, started: true, pattern: true });
    expect(((await inst.handle("scan.page", { offset: 0, limit: 10 })) as any).rows[0].addr).toBe(64);
  });

  it("finds a value whatever number type holds it, then narrows down", async () => {
    const { inst, dv } = make();
    dv.setInt32(16, 1234, true); dv.setFloat32(32, 1234, true); dv.setFloat64(48, 1234, true);
    await inst.handle("scan.first", { ...base, type: "all", cmp: "eq", value: "1234" });
    const rows = async () => ((await inst.handle("scan.page", { offset: 0, limit: 100 })) as any).rows.map((r: any) => `${r.type}@${r.addr}`);
    expect(await rows()).toEqual(expect.arrayContaining(["i32@16", "f32@32", "f64@48"]));
    dv.setFloat32(32, 1200, true);
    await inst.handle("scan.next", { ...base, type: "all", cmp: "eq", value: "1200" });
    expect(await rows()).toEqual(["f32@32"]);
  });
});
