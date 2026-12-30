/** Regression tests for the page <-> content bridge: AI Scan findings on content.ts and page/index.ts. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { contentChannel, pageChannel } from "../src/shared/channel";

const SECRET = "0123456789abcdef0123456789abcdef";
const fire = (t: EventTarget, type: string, detail?: unknown) => t.dispatchEvent(new CustomEvent(type, { detail }));

describe("private channel (CWE-306)", () => {
  for (const first of ["page", "content"] as const) {
    it(`pairs when the ${first} script runs first and carries traffic`, () => {
      const win = new EventTarget();
      const got: string[] = [];
      let page!: ReturnType<typeof pageChannel>, content!: ReturnType<typeof contentChannel>;
      const mkPage = () => (page = pageChannel(win, { cfg: (d) => got.push("cfg " + d), req: (d) => got.push("req " + d) }));
      const mkContent = () => (content = contentChannel(win, SECRET, { hello: () => got.push("hello"), res: (d) => got.push("res " + d), evt: (d) => got.push("evt " + d) }));
      if (first === "page") { mkPage(); mkContent(); } else { mkContent(); mkPage(); }
      content.send("cfg", "1"); content.send("req", "2"); page.send("res", "3"); page.send("evt", "4");
      expect(got).toEqual(["hello", "cfg 1", "req 2", "res 3", "evt 4"]);

      // a page script arriving now
      let leaked = 0;
      win.addEventListener("cetus:offer", (e) => { if ((e as CustomEvent).detail === SECRET) leaked++; });
      fire(win, "cetus:ready");
      fire(win, "cetus:offer", "f".repeat(32));
      fire(win, "cetus:req", "forged"); fire(win, "cetus:cfg", "forged"); fire(win, "cetus:evt", "forged");
      expect(leaked).toBe(0);
      expect(got).toHaveLength(5);
    });
  }

  it("does not reveal the event names to browser functions replaced later", () => {
    const win = new EventTarget();
    let seen = "";
    const page = pageChannel(win, { cfg: () => {}, req: () => {} });
    const content = contentChannel(win, SECRET, { hello: () => {}, res: () => {}, evt: () => {} });
    const spy = (e: Event) => { seen += e.type; return true; };
    const original = win.dispatchEvent;
    win.dispatchEvent = spy;
    vi.stubGlobal("CustomEvent", class { constructor(n: string) { seen += n; } });
    try { page.send("evt", "x"); } finally { vi.unstubAllGlobals(); win.dispatchEvent = original; }
    expect(seen).toBe("");
    void content;
  });
});

describe("content script (CWE-345: forged events, synthetic keys, forged url)", () => {
  const win = Object.assign(new EventTarget(), { origin: "https://game.example" }) as EventTarget & { origin: string };
  const sent: any[] = [];
  const requests: any[] = [];
  let keydown!: (e: any) => void;
  let page: ReturnType<typeof pageChannel>;

  beforeAll(async () => {
    const add = win.addEventListener.bind(win);
    win.addEventListener = ((t: string, fn: any, o?: any) => { if (t === "keydown") keydown = fn; else add(t, fn, o); }) as any;
    const script = { id: "s1", name: "n", code: "secret source", enabled: true, scope: "*", hotkey: "F8" };
    vi.stubGlobal("window", win);
    vi.stubGlobal("location", { href: "https://game.example/play", host: "game.example", pathname: "/play" });
    vi.stubGlobal("chrome", {
      runtime: { id: "x", sendMessage: (m: any) => { sent.push(m); return Promise.resolve(); }, onMessage: { addListener: () => {} } },
      storage: {
        local: { get: (k: any, cb?: any) => { const v = { cetusScripts: { folders: [{ id: "f", name: "f", scripts: [script] }] } }; if (cb) cb({}); return Promise.resolve(k === "cetusScripts" ? v : {}); } },
        onChanged: { addListener: () => {} },
      },
    });
    vi.doMock("../src/shared/scriptstore", () => ({ SCRIPTS_KEY: "cetusScripts", normalizeStore: (x: any) => x, rowsForScript: () => [] }));
    vi.doMock("../src/shared/hotkey", () => ({ comboFromEvent: (e: any) => e.key }));
    page = pageChannel(win, { cfg: () => {}, req: (d) => requests.push(JSON.parse(d)) });
    await import("../src/content/content");
    await new Promise((r) => setTimeout(r, 0));
  });
  afterAll(() => vi.unstubAllGlobals());

  const press = (isTrusted: boolean) => keydown({ isTrusted, key: "F8", repeat: false, preventDefault() {}, stopImmediatePropagation() {} });
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it("ignores a forged instance event and therefore never puts script source on the bus", async () => {
    fire(win, "cetus:evt", JSON.stringify({ type: "instance", data: { id: 1, url: "bank.example/" } }));
    press(true); await tick();
    expect(sent).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });
  it("replaces the url reported by an instance with the frame's own", () => {
    page.send("evt", JSON.stringify({ type: "instance", data: { id: 1, url: "bank.example/" }, cetus: "req" }));
    expect(sent).toEqual([{ type: "instance", cetus: "event", data: { id: 1, url: "game.example/play" } }]);
  });
  it("ignores synthetic key events and obeys real ones", async () => {
    press(false); await tick();
    expect(requests).toHaveLength(0);
    press(true); await tick();
    expect(requests.map((r) => r.op)).toEqual(["script.run"]);
  });
});
