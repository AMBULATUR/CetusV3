# Anchors — finding a value again after an app update

A pointer path (`[[base]+o1]+o2`) breaks on every update: the static base moves and/or a struct changes.
An **anchor** doesn't remember *how to get to* the value, but *what it sits next to*.

## What an anchor contains (all relative to the value)

| Part | Meaning |
|---|---|
| **Key fields** (`Key` ✓) | Exact identity data: GUIDs (u32 / u64), type ids, magic numbers. All must match (a gate). One scan of memory looks for the rarest one. |
| **Shape fields** | A fingerprint that tolerates change. `eq` exact · `float` any sane float · `range` [min,max] · `ptr` any pointer into memory · `any` ignored. |
| **Slide ±** | The value may sit this far from where the keys predict (a field was inserted between them). Every offset in range is tried. |
| **Min match %** | Weighted share of the shape fields that must match. A key alone never passes. |

## Workflow

1. Cheat table → **⚓** on the row. Put the GUID/id field(s) in *Keys* (`-0x1c:u64`, or `@0x4a10:u64` for an absolute address; **Suggest keys** lists candidates). **Capture**.
2. Change the value / move / restart, then **Refine with this run**. Words that stay equal stay exact; changing floats stay `float`; moving pointers stay `ptr`; changing junk becomes `any`. Two or three captures in different states give the best anchors.
3. **Save anchor**. Keep the window (*before/after*) inside the struct; neighbours from other objects only add noise.

After an update:

* With *Auto re-find* on, the cheat table notices that the stored path/address no longer matches the anchor, searches memory and follows the re-found address (`⚓ re-found`). It only applies a **clear** result: above the minimum and not tied with another candidate (a GUID that exists twice). Otherwise the row shows `⚓ lost` and the dialog lists the candidates. (The cheat view must be open for auto re-find and freezing to run.)
* Or open ⚓ and press **Find in memory**; each candidate shows its match %, slide and current value.
* **Repair the old path**: given the re-found address, tries the usual breakages of the old pointer path — moved static cell (same offsets) and one or two drifted offsets (also with a nearby cell) — and lists the working paths, cheapest first. If nothing close works, scan a new path with ⛓ from the (now known) address.

## No GUID near the value?

Use a **code anchor 🧬** instead (or as well): it finds the value through the instructions that read / write it. See [CODE_ANCHORS.md](CODE_ANCHORS.md). When a row has both, the data anchor's agreement counts as an extra vote.

## Limits

* Needs at least one exact, distinctive field (a GUID is ideal; 0/-1 are refused).
* Fields before and after an inserted field shift differently; keep the shape window on one side of such a change, or lower *Min match*.
* Only linear memory is searched; objects that are re-created with new GUIDs need new keys.
* Text rows can't be anchored.
