# Code anchors 🧬 — finding a value again through the code that uses it

[Anchors](ANCHORS.md) look at what a value sits **next to** in memory. That needs something recognisable nearby (a GUID, a
fingerprint). A **code anchor** looks at who **uses** the value: the instructions that read / write it. Game code usually
survives an update far better than the heap layout does, and it needs no GUID.

```
before the update                          after the update
 damage()  f32.load  +0x24  ─┐              func_1986()  f32.load  +0x2c   ← found by alignment
           f32.sub           │ pattern                     f32.sub
           f32.store +0x24  ◄┘ (the access)                f32.store +0x2c   ← "health is now +0x2c"
```

## Why not a raw byte AOB?

WebAssembly immediates are LEB128: `call 55` → `call 300` makes the instruction one byte longer, so a single shifted
function index breaks every byte pattern around it. Function indices, global indices, static addresses and local indices
all move in a normal update. A site is therefore a list of **instruction tokens** with a mask each:

| Mask | Meaning | Default for |
|---|---|---|
| **exact** | the immediate must match for full credit | small constants, `f32.const`, strings (by *content*), imported calls (`env.log`), internal calls (by signature) |
| **soft** | equal = full credit, different = partial credit | struct offsets (`+0x24`), local indices, branch depths, static addresses |
| **`??`** | any immediate | global indices, `br_table` |

The pattern is matched by **sequence alignment**, so instructions the compiler inserted or dropped between two tokens cost a
little instead of breaking the match. The match also compares function-level facts (signature, size, imported functions it
calls, strings it references, export name) as a tie-break.

## Workflow

1. Cheat table → **🧬** on the row. Press **Watch reads + writes**, then make the game use the value (take damage, spend
   gold …) and press **Refresh accessors**. Every instruction that touched the value is listed.
2. **Pin** one or two (more is safer; the list shows *strength*: a pattern of only `local.get` / `i32.add` is "weak").
   Click an accessor to see and edit its pattern (mask, weight). **Save code anchor**.
3. Update the app, reload the page. Cetus notices the module changed (its identity differs from the one captured), searches the
   new code for the pinned patterns **while loading** (a few hundred ms for a 7 MB module), and compiles a line breakpoint into
   each matched instruction. The row shows `🧬 waiting…` until the game runs that code, then `🧬 re-found`:
   * the row follows the new address;
   * if the address expression of the matched instruction is a static pointer chain (`[[0x4a2220]+0x34]+0x24`), the row gets
     that **pointer path** directly (derived from the new code, verified against the found address);
   * otherwise the old path is **repaired** around the new address (same engine as ⚓ *Repair*), or the row keeps the plain
     address and the old path is kept as a candidate;
   * the signatures are re-captured at the matched instructions, so the **next** update starts from this build.
   The helper breakpoints are switched off again.
4. **Explain** shows token by token what matched (exact / soft / missing), how many instructions are new in between, and
   the **struct offset change** (`+0x24 → +0x2c`).

## What the evidence is

For every site candidate the address comes from up to two places, and independent accessors vote:

| Source | When |
|---|---|
| **static** | the matched instruction's address expression is rooted in a constant or a wasm global (`[[0x4a2220]+0x34]+0x24`): evaluated at once, before the game runs the code |
| **run time** | a line breakpoint at the matched instruction reports the effective address (needed for `this`-relative code: `param0+0x24`) |
| **data anchor** | if the row also has a ⚓ anchor, an address that matches its fingerprint counts as one more voter |

Votes combine as independent evidence (1 − Π(1 − wᵢ)); a hot loop reporting the same address 10 000 times is still one vote.
The result is applied only when the best address is above the minimum **and** clearly ahead of the second.

## Limits (read these)

* **Shared code.** `Player::takeDamage` and `Enemy::takeDamage` may be the same instructions. If the accessor runs for several
  objects the run-time evidence is several addresses → *ambiguous*, never guessed. Pin an accessor that only the player uses
  (e.g. HUD code), pin two, or combine with a ⚓ data anchor (its vote breaks the tie).
* **Duplicated / inlined code** produces several equally good matches → *ambiguous* (an export name only one copy has is
  used as evidence).
* **`this`-relative accessors need the code to run** after loading (the address is a run-time fact). The row says `waiting…`.
  Static-chain accessors resolve immediately.
* The accessor must exist in the new build in recognisable form. A rewritten function (different arithmetic, different
  constants) scores low and is reported as *lost* instead of being forced.
* Worker threads: hits from Web Workers arrive through the ring buffer as usual; pthread builds are supported by the existing
  line-breakpoint machinery.
* `delta`: the row address minus the address the instruction touches (0 when the instruction accesses the value itself;
  editable per accessor). A 64-bit access that covers a 32-bit value needs the right delta.
* The search at load time is limited to 8 s; if exceeded the dialog's **Find in this build** runs the same search in the background.
* Addresses ≥ 0x10000 inside the static data range are treated as "static address" (soft). Small modules whose data sits
  below 0x10000 keep those constants exact: mask them in the pattern editor if an update moves them.

## Implementation map

| File | Role |
|---|---|
| `src/shared/codeanchor.ts` | model (`Tok`, `CodeSite`, `CodeAnchor`), pattern text, strength, vote tally |
| `src/wasm/codematch.ts` | tokenizer, `captureSite`, `CodeMatcher` (one streaming pass → shortlist → alignment), `explainSite`, `rebaseSite` |
| `src/wasm/codeaddr.ts` | address expression → `static` / `chain` / `global` / `param` form, from the decompiler IR |
| `src/page/codeops.ts` | page RPC: accessors from watch hits, capture, background search, resolve (voting), rebase |
| `src/page/module-rec.ts` | at load: match saved sites in a changed module and arm line breakpoints |
| `src/app/views/codeanchor.ts` | the 🧬 dialog and `applyCodeResult` (re-link the row) |
| `tests/codematch.test.ts`, `codeaddr.test.ts`, `codeops.test.ts` | simulated updates (indices, LEB length, strings, struct field, locals, duplicates) |
