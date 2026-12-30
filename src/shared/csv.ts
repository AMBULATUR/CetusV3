/**
 * Spreadsheets run a cell as a formula when it starts with = + - @ (or a tab / CR, optionally after blanks).
 * Text taken from an inspected page must never do that, so such cells get a leading apostrophe. Plain numbers
 * (a real number cell, or text that is only a number) are left alone.
 */
export function neutralizeFormula(c: string | number): string {
  if (typeof c === "number") return String(c);
  if (/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(c)) return c;
  // A spreadsheet may split on another separator than we wrote (";" in many locales) or strip quotes, so a
  // formula must not start a cell after any of those either. ＝＋－＠ are full-width = + - @.
  const s = c.replace(/([,;\t\r\n]["\s]*)([=+\-@\uff1d\uff0b\uff0d\uff20])/g, "$1'$2");
  return /^["\s]*[=+\-@\uff1d\uff0b\uff0d\uff20]|^[\t\r\n]/.test(s) ? "'" + s : s;
}

export function rowsToCsv(rows: (string | number)[][]): string {
  return rows.map((r) => r.map((c) => { const s = neutralizeFormula(c); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(",")).join("\r\n");
}
