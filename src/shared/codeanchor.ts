/**
 * Code anchors: find a value again after an app update by remembering the CODE that touches it.
 *
 * A data anchor (anchor.ts) describes what a value sits next to. A code anchor describes who uses it: the
 * instruction that reads / writes it and the instructions around that. After an update the module is searched for
 * the same instruction pattern; the matched instruction tells where the value is now (its effective address at run
 * time, or the pointer path its address expression spells out), and which struct offset it has in the new build.
 *
 * Why not a raw byte AOB? WebAssembly immediates are LEB128: `call 55` → `call 300` changes the instruction's length,
 * so one shifted index breaks every byte pattern around it. A site is therefore a sequence of instruction TOKENS, each
 * with a mask saying how much its immediate matters:
 *
 *   x  exact   the immediate must be equal for full credit        (small constants, strings, imported calls …)
 *   s  soft    equal = full credit, different = partial credit    (local indices, struct offsets, addresses …)
 *   m  masked  any immediate is fine ("??")                       (global indices, br_table …)
 *
 * and the pattern is matched by sequence ALIGNMENT, so instructions the compiler inserted or dropped between two
 * tokens cost a little instead of breaking the match.
 *
 * This file is pure data + formatting (no WebAssembly parsing): the app, the page and the tests all import it.
 * The engine lives in ../wasm/codematch.ts.
 */

export type Mask = "x" | "s" | "m";
export const MASKS: Mask[] = ["x", "s", "m"];
export const MASK_HELP: Record<Mask, string> = {
  x: "exact — the immediate must match",
  s: "soft — a different immediate keeps partial credit",
  m: "masked (??) — any immediate",
};

export interface Tok {
  /** mnemonic, e.g. `i32.load` */
  op: string;
  /** canonical text of the immediate ("" = none); for display and editing */
  imm: string;
  /** the immediate as one comparable number (equal text ⇔ equal n for the same op) */
  n: number;
  m: Mask;
  /** weight in the match score */
  w: number;
  /** distinctive-token hash used to shortlist functions (0 = not a key) */
  k: number;
  /** display only: callee / string / struct hint */
  note?: string;
  /** edited by hand: re-capturing never rewrites it */
  user?: boolean;
}

/** function-level facts, used to break ties and to rank candidates (never required) */
export interface FnFeat {
  /** `(i32, f32) -> i32` */
  sig: string;
  /** body size in bytes */
  size: number;
  nIns: number;
  /** imported functions the function calls (`env.log`), sorted, at most 8 */
  imports: string[];
  /** hashes of the C strings its constants point at, sorted, at most 8 */
  strs: number[];
  /** export name, if the function is exported */
  exp: string;
}

export interface CodeSite {
  /** stable id (survives rebasing onto a new build) */
  id: string;
  /** where the instruction was when this site was captured (informational) */
  func: number;
  off: number;
  name: string;
  /** the memory instruction at the centre of the pattern */
  op: string;
  size: number;
  kind: "load" | "store";
  /** its static memarg offset when captured */
  memOff: number;
  /** index of the anchor instruction in `toks` */
  anchorIdx: number;
  toks: Tok[];
  fn: FnFeat;
  /** row address − effective address of this access (0 = the instruction touches the value itself) */
  delta: number;
  on: boolean;
  /** weight of this site's vote */
  w: number;
  /** how many updates this site has been carried across */
  gen: number;
}

export interface CodeAnchor {
  v: 1;
  /** identity of the module the sites were captured from; a different one means "the app was updated" */
  moduleId: string;
  sites: CodeSite[];
  /** weighted match 0..1 a candidate needs to be applied automatically */
  minScore: number;
  /** re-find automatically when the module changed */
  auto: boolean;
  /** bumps with every rebase */
  gen: number;
}

export const DEFAULT_MIN = 0.62;
export const MAX_SITES = 8;
export const MAX_TOKS = 160;

export const sitesOn = (a: CodeAnchor): CodeSite[] => a.sites.filter((s) => s.on).slice(0, MAX_SITES);

export const hx = (n: number): string => (n < 0 ? "-0x" + (-n).toString(16) : "0x" + n.toString(16));
export const fmtMemOff = (n: number): string => (n === 0 ? "" : "+" + hx(n));

/** validate an anchor that came from storage / messaging (never trust the shape) */
export function sanitizeAnchor(a: unknown): CodeAnchor | null {
  const x = a as Partial<CodeAnchor> | null;
  if (!x || x.v !== 1 || !Array.isArray(x.sites) || typeof x.moduleId !== "string") return null;
  const sites: CodeSite[] = [];
  for (const s of x.sites.slice(0, MAX_SITES * 2)) {
    if (!s || typeof s.id !== "string" || !Array.isArray(s.toks) || !Number.isInteger(s.anchorIdx) || s.anchorIdx < 0 || s.anchorIdx >= s.toks.length || s.toks.length > MAX_TOKS) continue;
    if (!s.toks.every((t) => t && typeof t.op === "string" && Number.isFinite(t.n) && (t.m === "x" || t.m === "s" || t.m === "m") && Number.isFinite(t.w) && t.w >= 0)) continue;
    sites.push(s as CodeSite);
  }
  return { v: 1, moduleId: x.moduleId, sites, minScore: Math.max(0.2, Math.min(1, Number(x.minScore) || DEFAULT_MIN)), auto: x.auto !== false, gen: Number(x.gen) || 0 };
}

/** one line per token, `*` for a masked immediate: what the user reads and edits */
export function tokLine(t: Tok): string {
  const imm = t.m === "m" ? (t.imm ? "*" : "") : t.imm;
  return imm ? `${t.op} ${imm}` : t.op;
}

/** the pattern as text (the AOB of this tool: instructions, `*` = wildcard) */
export function patternText(s: CodeSite): string {
  return s.toks.map((t, i) => (i === s.anchorIdx ? `» ${tokLine(t)} «` : tokLine(t))).join("\n");
}

/** compact one-line form, like a Cheat Engine AOB: `local.get * | i32.load +0x24 | f32.const 100` */
export function patternOneLine(s: CodeSite): string {
  return s.toks.map((t, i) => (i === s.anchorIdx ? `[${tokLine(t)}]` : tokLine(t))).join(" | ");
}

export interface SiteStrength { keys: number; weight: number; level: "weak" | "ok" | "strong"; note: string }
/** how distinctive the pattern is (a pattern of only local.get / i32.add would match half the module) */
export function siteStrength(s: CodeSite): SiteStrength {
  let keys = 0, weight = 0;
  for (const t of s.toks) { if (t.m !== "m" || t.imm === "") weight += t.w; if (t.k && t.m !== "m") keys++; }
  const level = keys >= 4 && weight >= 12 ? "strong" : keys >= 2 && weight >= 7 ? "ok" : "weak";
  const note = level === "weak"
    ? "few distinctive instructions (constants, offsets, imported calls, strings): widen the window or pin another accessor"
    : level === "ok" ? "usable; a second accessor makes it much safer" : "distinctive";
  return { keys, weight, level, note };
}

export function siteSummary(s: CodeSite): string {
  const st = siteStrength(s);
  return `${s.name} ${fmtMemOff(s.memOff) ? s.op + " " + fmtMemOff(s.memOff) : s.op} · ${s.toks.length} tokens · ${st.keys} key${st.keys === 1 ? "" : "s"} · ${st.level}`;
}

export function codeAnchorSummary(a: CodeAnchor): string {
  const on = sitesOn(a);
  return `${on.length} accessor${on.length === 1 ? "" : "s"} · ${Math.round(a.minScore * 100)}% min${a.gen ? ` · carried over ${a.gen} update${a.gen === 1 ? "" : "s"}` : ""}`;
}

// ---------------------------------------------------------------------------------------------
// voting: several accessors that agree on one address are much stronger than one
// ---------------------------------------------------------------------------------------------
export interface Vote { addr: number; siteId: string; weight: number; via: "run" | "static" | "data" }
export interface Ballot { addr: number; score: number; sites: string[]; via: ("run" | "static" | "data")[] }

/**
 * Merge per-site evidence into ranked addresses. Each distinct accessor counts once per address (a hot loop that
 * reports the same address 10 000 times is still one vote); independent accessors add up. `data` votes (the old
 * data anchor says "this address still looks like the object") count as one extra voter.
 */
export function tally(votes: Vote[]): Ballot[] {
  const by = new Map<number, { best: Map<string, number>; via: Set<"run" | "static" | "data"> }>();
  for (const v of votes) {
    let b = by.get(v.addr);
    if (!b) by.set(v.addr, (b = { best: new Map(), via: new Set() }));
    b.via.add(v.via);
    if (v.weight > (b.best.get(v.siteId) ?? -1)) b.best.set(v.siteId, v.weight);
  }
  const out: Ballot[] = [];
  for (const [addr, b] of by) {
    const ws = [...b.best.values()].sort((x, y) => y - x);
    // noisy-or: independent voters of strength w1, w2 … give 1 − Π(1 − wi)
    const score = 1 - ws.reduce((p, w) => p * (1 - Math.max(0, Math.min(0.97, w))), 1);
    out.push({ addr, score, sites: [...b.best.keys()], via: [...b.via] });
  }
  return out.sort((a, b) => b.score - a.score || b.sites.length - a.sites.length || a.addr - b.addr);
}

/** is the top ballot clear enough to apply without asking? */
export function verdictOf(b: Ballot[], min: number): { ok: boolean; best: Ballot | null; reason: string } {
  const top = b[0] ?? null;
  if (!top) return { ok: false, best: null, reason: "no accessor produced an address yet" };
  if (top.score < min) return { ok: false, best: top, reason: `best candidate ${Math.round(top.score * 100)}% is below the ${Math.round(min * 100)}% minimum` };
  const second = b[1];
  if (second && second.score >= min && second.score > top.score - 0.08) return { ok: false, best: top, reason: `${b.filter((x) => x.score >= min).length} addresses are about equally likely — pick one yourself` };
  return { ok: true, best: top, reason: "" };
}
