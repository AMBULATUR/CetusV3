// A hostile page must not be able to read, forge or subvert the page <-> content bridge, or reach hidden memory.
const { chromium } = await import(process.env.PW_CORE || "playwright-core");
import wabtInit from "../../node_modules/wabt/index.js";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const dist = resolve(new URL("../../dist", import.meta.url).pathname);
const wabt = await wabtInit();
const wasm = [...wabt.parseWat("g.wat", `(module (memory 1) (func (export "f") (i32.store (i32.const 64) (i32.const 1234))))`, {}).toBinary({}).buffer];
const html = `<!doctype html><title>hostile</title><script>
  window.seen = [];
  const native = window.dispatchEvent;
  const spy = function (e) { seen.push(e.type); return native.call(this, e); };
  EventTarget.prototype.dispatchEvent = spy; window.dispatchEvent = spy;
  for (const t of ["cetus:offer", "cetus:cfg", "cetus:req", "cetus:res", "cetus:evt", "cetus:hello"]) window.addEventListener(t, () => seen.push("got " + t));
  native.call(window, new CustomEvent("cetus:ready"));
  native.call(window, new CustomEvent("cetus:req", { detail: JSON.stringify({ rid: 1, inst: -1, op: "list" }) }));
  native.call(window, new CustomEvent("cetus:evt", { detail: JSON.stringify({ type: "instance", data: { id: 99 } }) }));
  window.ready = WebAssembly.instantiate(new Uint8Array([${wasm}])).then(({ instance }) => {
    instance.exports.f();
    let reached = false;
    try { reached = Object.keys(Object.getOwnPropertyDescriptor(WebAssembly.Instance.prototype, "exports").get.call(instance)).length > 1; } catch {}
    return { keys: Object.keys(instance.exports), reached };
  });
</script>`;
const server = http.createServer((req, res) => { res.setHeader("content-type", "text/html"); res.end(html); }).listen(0);
const url = `http://127.0.0.1:${server.address().port}/`;
let failed = 0; const ok = (c, m) => { console.log((c ? "  PASS " : "  FAIL ") + m); if (!c) failed++; };
const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "cetus-sec-")), { executablePath: process.env.CHROME_PATH, headless: false, args: ["--headless=new", "--no-sandbox", `--disable-extensions-except=${dist}`, `--load-extension=${dist}`] });
const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker"));
const page = await ctx.newPage(); await page.goto(url); await page.waitForTimeout(800);
const result = await page.evaluate(() => window.ready);
const tabId = await sw.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url).id, url);
const list = await sw.evaluate((id) => chrome.tabs.sendMessage(id, { cetus: "req", inst: -1, op: "list" }, { frameId: 0 }), tabId);
ok(list.ok && list.result.length === 1, "the extension still reaches the page script");
ok(result.keys.join() === "f" && !result.reached, "hidden memory is not reachable through the native exports getter");
const seen = await page.evaluate(() => window.seen);
ok(!seen.some((s) => /^got cetus:(offer|cfg|res|hello)$|^cetus:\w+:/.test(s)), "no channel name or traffic visible to the page: " + JSON.stringify(seen));

// a frame the page creates and grabs synchronously, before anything else can happen in it
const stolen = await page.evaluate(async () => {
  const f = document.createElement("iframe"); const got = [];
  document.documentElement.appendChild(f);
  f.contentWindow.addEventListener("cetus:offer", (e) => got.push(e.detail));
  f.contentWindow.dispatchEvent(new f.contentWindow.CustomEvent("cetus:ready"));
  await new Promise((r) => setTimeout(r, 500));
  return got.length;
});
ok(stolen === 0, "a new about:blank frame does not hand its channel secret to its creator");
await ctx.close(); server.close();
console.log(failed ? "FAILED" : "security e2e passed"); process.exit(failed ? 1 : 0);
