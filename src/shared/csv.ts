/**
 * Spreadsheets run a cell as a formula when it starts with = + - @ (or a tab / CR, optionally after blanks).
 * Text taken from an inspected page must never do that, so such cells get a leading apostrophe. Plain numbers
 * (a real number cell, or text that is only a number) are left alone.
 */
export function neutralizeFormula(c: string | number): string {
  if (typeof c === "number") return String(c);
  if (/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(c)) return c;
  return /^[\t\r\n ]*[=+\-@]|^[\t\r]/.test(c) ? "'" + c : c;
}

export function rowsToCsv(rows: (string | number)[][]): string {
  return rows.map((r) => r.map((c) => { const s = neutralizeFormula(c); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(",")).join("\r\n");
}
