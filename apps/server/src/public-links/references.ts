import { NAMED_REFERENCES } from "./entities.js";

/**
 * Character references (#362 C11, rounds 4–5) as the server's Markdown renderer reads them (CommonMark: a name of the
 * table with its `;`, at most 7 decimal or 6 hexadecimal digits). An HTML page's are read by its parser (parse5, U6).
 */

/** A number in a Markdown reference as micromark reads it: controls, surrogates and noncharacters are U+FFFD. */
function markdownNumber(code: number): string {
  if (
    code < 9 ||
    code === 11 ||
    (code > 13 && code < 32) ||
    (code > 126 && code < 160) ||
    (code > 55_295 && code < 57_344) ||
    (code > 64_975 && code < 65_008) ||
    (code & 65_535) === 65_535 ||
    (code & 65_535) === 65_534 ||
    code > 1_114_111
  )
    return "�";
  return String.fromCodePoint(code);
}

/**
 * A Markdown text with its character references read as the server's renderer reads them (CommonMark): `&name;` with a
 * name of the table, `&#` and 1–7 digits `;`, `&#x` and 1–6 hexadecimal digits `;` — anything else stays as written.
 * Backslash escapes are the caller's (where they apply).
 */
export function decodeMarkdownReferences(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(
    /&(?:#([0-9]{1,7})|#[xX]([0-9A-Fa-f]{1,6})|([A-Za-z][A-Za-z0-9]{0,31}));/g,
    (whole, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
      if (dec !== undefined) return markdownNumber(parseInt(dec, 10));
      if (hex !== undefined) return markdownNumber(parseInt(hex, 16));
      return NAMED_REFERENCES.get(name!) ?? whole;
    },
  );
}
