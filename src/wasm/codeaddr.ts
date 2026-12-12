/**
 * What does the address of a memory instruction look like, written in terms of things that exist before the code runs?
 *
 *   static  `i32.const 0x4a2220 ; i32.load`                 a plain global variable at a fixed address
 *   chain   `[[0x4a2220]+0x34]+0x24`                         rooted in a static cell: usable as a cheat-table pointer path
 *   global  `[$g3+0x10]+0x8`                                 rooted in a wasm global (stack frame, TLS …)
 *   param   `[[param0]+0x34]+0x24`                           relative to an argument ("this + 0x24"): the field offset is
 *                                                            known, the object has to be seen running (line breakpoint)
 *
 * Derived from the decompiler IR: single-assignment locals are substituted, `x + const` folds into the offset, an
 * `i32.load` is one dereference. Anything indexed or reassigned (`base + i*8`, loop variables) is "unknown": honest,
 * not guessed.
 */
import { ModuleModel } from "./module";
import { buildIR } from "../decomp/build";
import { Expr, FuncIR, Node, mapExpr, stmtExprs, walkNodes } from "../decomp/ir";

export type AddrForm =
  | { kind: "static"; addr: number }
  | { kind: "chain"; base: number; offsets: number[] }
  | { kind: "global"; global: number; offsets: number[] }
  | { kind: "param"; param: number; offsets: number[] }
  | { kind: "unknown"; why: string };

type Root = { t: "const"; v: number } | { t: "param"; i: number } | { t: "global"; i: number };
interface Sym { root: Root; offs: number[]; add: number }

const constOf = (e: Expr): number | null => (e.k === "const" && (e.ty === "i32") ? Number(BigInt.asIntN(32, BigInt(e.v))) : null);

export function addrFormOf(ir: FuncIR, off: number): AddrForm {
  // the instruction at `off`
  let addr: Expr | null = null, memOff = 0, found = false;
  walkNodes(ir.tree, (n: Node) => {
    if (found) return;
    if (n.k === "store" && n.off === off) { addr = n.addr; memOff = n.offset; found = true; return; }
    for (const e of stmtExprs(n)) mapExpr(e, (x) => { if (!found && x.k === "load" && x.off === off) { addr = x.addr; memOff = x.offset; found = true; } });
  });
  if (!found || !addr) return { kind: "unknown", why: "the instruction is not a plain load / store in the decompiled tree" };

  // single-assignment variables: id → defining expression
  const defs = new Map<string, Expr>();
  const multi = new Set<string>();
  walkNodes(ir.tree, (n) => { if (n.k === "assign") { if (defs.has(n.dst)) multi.add(n.dst); defs.set(n.dst, n.src); } else if (n.k === "assignm") for (const d of n.dsts) multi.add(d); });

  let steps = 0;
  const walk = (e: Expr, depth: number): Sym | string => {
    if (++steps > 400 || depth > 40) return "expression too deep";
    switch (e.k) {
      case "const": { const v = constOf(e); return v === null ? "non-i32 constant" : { root: { t: "const", v: v >>> 0 }, offs: [], add: 0 }; }
      case "global": return { root: { t: "global", i: e.idx }, offs: [], add: 0 };
      case "var": {
        const v = ir.vars.find((x) => x.id === e.id);
        if (!v) return "unknown variable";
        if (v.kind === "param") return defs.has(v.id) || multi.has(v.id) ? "the argument is reassigned" : { root: { t: "param", i: v.index ?? 0 }, offs: [], add: 0 };
        if (multi.has(v.id) || !defs.has(v.id)) return `${v.id} is assigned more than once (loop / branch)`;
        return walk(defs.get(v.id)!, depth + 1);
      }
      case "bin": {
        if (e.op !== "+" && e.op !== "-" && e.op !== "i32.add" && e.op !== "i32.sub") return `arithmetic (${e.op}) on the address`;
        const neg = e.op === "-" || e.op === "i32.sub";
        const cb = constOf(e.b), ca = constOf(e.a);
        if (cb !== null) { const r = walk(e.a, depth + 1); if (typeof r === "string") return r; return { ...r, add: r.add + (neg ? -cb : cb) }; }
        if (ca !== null && !neg) { const r = walk(e.b, depth + 1); if (typeof r === "string") return r; return { ...r, add: r.add + ca }; }
        return "indexed address (base + variable)";
      }
      case "load": {
        if (e.size !== 4 || e.ty !== "i32") return "dereference of a non-pointer load";
        const r = walk(e.addr, depth + 1);
        if (typeof r === "string") return r;
        return { root: r.root, offs: [...r.offs, r.add + e.offset], add: 0 };
      }
      default: return `${e.k} expression`;
    }
  };

  const r = walk(addr, 0);
  if (typeof r === "string") return { kind: "unknown", why: r };
  const tail = r.add + memOff;
  const o = r.offs;
  switch (r.root.t) {
    case "const":
      if (!o.length) return { kind: "static", addr: (r.root.v + tail) >>> 0 };
      return { kind: "chain", base: (r.root.v + o[0]!) >>> 0, offsets: [...o.slice(1), tail] };
    case "global": return { kind: "global", global: r.root.i, offsets: [...o, tail] };
    case "param": return { kind: "param", param: r.root.i, offsets: [...o, tail] };
  }
}

export function addrForm(m: ModuleModel, func: number, off: number): AddrForm {
  try { return addrFormOf(buildIR(m, func), off); } catch (e) { return { kind: "unknown", why: (e as Error).message }; }
}

export function formText(f: AddrForm): string {
  const h = (n: number) => (n < 0 ? "-0x" + (-n).toString(16) : "0x" + n.toString(16));
  const wrap = (root: string, offs: number[]) => offs.reduce((s, o, i) => (i === offs.length - 1 ? `${s}+${h(o)}` : `[${s}+${h(o)}]`), root);
  switch (f.kind) {
    case "static": return h(f.addr);
    case "chain": return wrap(`[${h(f.base)}]`, f.offsets).replace(/^\[\[/, "[[");
    case "global": return wrap(`$g${f.global}`, f.offsets);
    case "param": return wrap(`param${f.param}`, f.offsets);
    default: return `unknown: ${f.why}`;
  }
}
