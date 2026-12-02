# Cetus scripting

Cetus scripts are small programs in a JavaScript-like language. **Cheat-table rows are variables**: reading a row reads the
game's memory, assigning to it writes memory. Scripts are *interpreted* (no `eval`, no `new Function`), so they work on pages whose
Content-Security-Policy forbids eval, and they can be stopped at any moment. Loops hand control back to the game every few
milliseconds, so a runaway script never freezes the page.

Open the **Scripts** view, create a script, pick a hotkey (or one of the four Chrome shortcut slots) and press **Run**.
Pressing the hotkey again stops a script that is still running.

## 1. Rows are variables

Give a cheat-table row a **description**: it becomes the variable name (`Max Health` → `Max_Health`).

```js
Health = 999            // write
Gold += 100             // read, add, write
log(Health)             // read
if (Health < 50) freeze(Health, 999)
```

| Row property | Meaning |
|---|---|
| `Health.addr` | current address (pointer paths are resolved live) |
| `Health.type` | row type (`i32`, `f32`, `str8`, …) |
| `Health.name` | script identifier of the row |
| `Health.value` | current value |
| `Health.frozen` | `true` while frozen |
| `Health.len` | maximum length of a text row |

Text rows (`str8`, `str16`): `Name = "Bob"` writes text; reading gives a string.

## 2. Language

* Numbers (`12`, `0x7d0`, `0b101`, `1_000`, `1.5e3`), strings (`"a"`, `'a'`, escapes `\n \t \x41 \u0041`), `true`, `false`, `null`, `undefined`.
* Operators: `+ - * / % **`, comparisons `< > <= >= == != === !==`, logic `&& || !`, ternary `a ? b : c`,
  assignment `= += -= *= /= %= **=`, `++` / `--`. There are **no bitwise operators**; use `floor`, `%`, `pow`.
* Statements: `let x = 1` (also `var`, `const`; block scoped), `if / else`, `while`, `for (;;)`, `break`, `continue`, `return`, `{ blocks }`.
* Comments: `// …`, `# …`, `/* … */`.
* Names are checked: an unknown name reports the closest row names.

## 3. Values: `let`, `temp.x`, `global.x`

| Kind | Syntax | Lives | Shared with |
|---|---|---|---|
| local | `let n = 3` | until the end of the `{ }` block | nothing |
| **temp** | `temp.n = 3` · `setTemp("n", 3)` · `getTemp("n")` | the whole **run** of this script, any block depth | nothing; gone when the script ends |
| **global** | `global.n = 3` · `setGlobal("n", 3)` · `getGlobal("n")` | until the **page reloads** | every script on the page, every run |

Use `getGlobal(name, default)` for "read it, or start at":

```js
global.runs = getGlobal("runs", 0) + 1
log("run #", global.runs)

if (!hasGlobal("startGold")) global.startGold = Gold
log("gained", Gold - global.startGold)
```

Rules

* `global.x` / `temp.x` hold **numbers, text, true/false or null**. Rows are read when stored (`global.hp = Health` stores the number).
* A name that was never assigned reads as `undefined`.
* `global.x += 1`, `global.x++` and the other compound operators work like on rows.
* At most 1000 values per kind. `delGlobal(name)`, `clearGlobals()` remove values.
* Globals are shared by all scripts of the page and are **not** saved: they disappear when the tab reloads.
  Keep numbers you need forever in a cheat-table row or in the script itself.
* The Scripts view has a **Values** button that lists, edits and deletes the current globals while the game runs.
* `global` and `temp` are reserved: a row described "global" becomes `global_`.

## 4. Functions

| Function | Does |
|---|---|
| `freeze(Row[, value])` · `unfreeze(Row)` · `toggle(Row)` · `frozen(Row)` | keep a row at a value |
| `read(addr, type)` · `write(addr, type, value)` | raw memory by address (`type` = `i8 u8 i16 u16 i32 u32 i64 u64 f32 f64`) |
| `str(Row\|addr[, enc, max])` · `setStr(Row\|addr, text[, enc, cap])` | text (`enc` = `"utf8"` or `"utf16"`) |
| `addr(Row)` · `row("Description")` | address of a row · the row object by description |
| `call("export", args…)` | call an exported wasm function of the game |
| `sleep(ms)` | wait; other scripts and the game keep running |
| `log(…)` · `toast(…)` · `notify(…)` | console / Scripts output / on-page toast |
| `stop()` | end this script |
| `hex(n[, width])` `int` `float` `number` `string` `len` | conversions |
| `floor ceil round abs sqrt pow min max rand now` | math (`rand()` 0..1, `rand(n)` 0..n, `rand(a, b)` a..b inclusive) |
| `setGlobal getGlobal hasGlobal delGlobal clearGlobals` | page-wide values (section 3) |
| `setTemp getTemp` | run-private values (section 3) |

## 5. Examples

```js
// godmode loop; press the hotkey again to stop
while (true) { Health = Max_Health; Mana = 100; sleep(250) }

// toggle with a global flag
global.god = !global.god
while (global.god) { Health = 999; sleep(200) }

// run until a condition, with a temp counter
temp.i = 0
while (Ammo < 30 && temp.i < 50) { Ammo = 30; temp.i++; sleep(100) }
log("tries", temp.i)

// copy a value between rows through a global
global.saved = Gold
Gold = global.saved * 2
```

## 6. Limits

* Interpreted, so slower than native JS; do not poll faster than every few milliseconds.
* No functions, arrays, objects or bitwise operators.
* Pointer-path rows that do not resolve (the game is not in the right state) raise an error that names the row.
