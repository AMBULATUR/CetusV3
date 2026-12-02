# Decompiler (Code view → **Decompile**)

Open a function in the **Code** view and press **Decompile**. Three synchronized views appear beside the disassembly:
**Pseudocode**, **IR** and **Symbols**. Click any instruction, line or expression in one view and the matching instruction /
line / expression is highlighted in the others (offsets such as `+001a` are the function-relative offsets of the disassembly).

## Architecture

```
wasm bytes ──► buildIR() ──► FuncIR (plain JSON) ──► renderPseudo()  ─┐
 (page)        src/decomp/build.ts   src/decomp/ir.ts    renderIR()   ├─► segments with {off, ref, conf}
                                                       Annotations ────┘     (src/decomp/render.ts)
                                                  (src/decomp/annotations.ts, project level)
```

* **IR** (`ir.ts`): variables (params / locals / temps / block results, each with its exact wasm type and *inferred* hints and
  the reason for each hint), a structured statement tree, basic blocks with typed edges (`fall true false br back case default`),
  call and argument relationships, memory accesses, strings found in memory, and the source offset of every node.
  It contains only JSON, so the same IR feeds every renderer and survives the page → app message.
* **Builder** (`build.ts`): simulates the operand stack. Expressions stay lazy until an effectful instruction would reorder them;
  then they are spilled to temporaries *in their original order*, so evaluation order is preserved (checked by tests).
  Reads of locals that are never assigned are never spilled. Wasm's structured control flow is mapped directly:
  `block`/`loop`/`if` → labelled `{}` / `while (true)` / `if`; `br`/`br_if`/`br_table` → `break L`/`continue`/`return`.
  Readability rewrites that are exact: a block whose only exit is its first `br_if` becomes `if (!c) {…}`; a loop ending in its only
  `br_if` becomes `do {…} while (c)`; blocks/loops nothing jumps to are flattened.
* **Renderers** share one segment model; `toText()` gives plain text for copying.
* **Annotations** (`annotations.ts`) are **project-level**, keyed by a hash of the module bytes: rename `func_1986` once and every function
  that calls it shows the new name; a string address has one shared label/comment. Stored in extension storage beside the module
  (`ann:<module id>`); the WASM binary is never modified; they survive restarts and page reloads while the module bytes are identical,
  and are never applied to a different module. Export / import as JSON (import refuses a different module).

## Confirmed vs inferred

| Shown as | Meaning |
|---|---|
| plain name | read from the binary (name section, export, import) — **confirmed** |
| name with a dashed underline, `?`, or "(inferred)" in copied text | a guess: entered by the user as *inferred*, or derived from usage (pointer / bool / signed / string) |
| `func_N` | unresolved: the module has no name for it |
| `/* … */`, `// …` in green | user comments |

When you name something you choose *inferred* or *confirmed*; the default is **inferred**. Copied pseudocode starts with a header listing the
names it uses and their confidence. Nothing is invented: declared types are the wasm types, a struct field name appears only if you set it,
unsupported instructions stop the decompilation with an explicit message instead of guessing.

## Annotating (double-click)

| Double-click | You can set |
|---|---|
| a function name | name, confidence, comment, return type and parameters (shown instead of the raw wasm types) |
| a number | a name for that value (shared by all uses) or for this instruction only |
| a string | one shared label + comment for the address (the original address and text stay visible in a comment) |
| a parameter / local | name and declared type (temporaries `t1`, `r1` are created by the decompiler and cannot be named) |
| the `+140` of `p + 140` | a field name shared by every access with that offset (use only if that is true) |
| **Comment…** button | a comment on the selected instruction (also shown in the disassembly) |

## Limits

* Stops (and says so) at exceptions (`try`/`catch`), GC and other unsupported proposals; SIMD, atomics, bulk memory and references are shown as named operations.
* `br_table` that carries values into block targets is shown without the value transfer (a warning is printed).
* Variable hints are heuristics. Struct reconstruction and a call graph are not part of this step; the IR and the annotation database are the foundation for them.
