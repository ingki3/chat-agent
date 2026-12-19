import { LEGACY_REFERENCES, LONGEST_REFERENCE, NAMED_REFERENCES } from "./entities.js";

/**
 * Character references (#362 C11, rounds 4–5), each as its reader reads it: an HTML page's parser (its character
 * reference state — every name of the table, the legacy ones without `;`, numbers of any length) and the server's
 * Markdown renderer (CommonMark: a name of the table with its `;`, at most 7 decimal or 6 hexadecimal digits).
 */

const isAlnum = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isDigit = (c: number) => c >= 48 && c <= 57;
const isHex = (c: number) => isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);

/** The HTML parser's numbers 0x80–0x9F (Windows-1252): what each one stands for. */
const C1: ReadonlyMap<number, number> = new Map([
  [0x80, 0x20ac],
  [0x82, 0x201a],
  [0x83, 0x0192],
  [0x84, 0x201e],
  [0x85, 0x2026],
  [0x86, 0x2020],
  [0x87, 0x2021],
  [0x88, 0x02c6],
  [0x89, 0x2030],
  [0x8a, 0x0160],
  [0x8b, 0x2039],
  [0x8c, 0x0152],
  [0x8e, 0x017d],
  [0x91, 0x2018],
  [0x92, 0x2019],
  [0x93, 0x201c],
  [0x94, 0x201d],
  [0x95, 0x2022],
  [0x96, 0x2013],
  [0x97, 0x2014],
  [0x98, 0x02dc],
  [0x99, 0x2122],
  [0x9a, 0x0161],
  [0x9b, 0x203a],
  [0x9c, 0x0153],
  [0x9e, 0x017e],
  [0x9f, 0x0178],
]);

/**
 * A page's text or attribute value with its character references read as the HTML parser's tokenizer reads them (the
 * character reference state): a name — the longest one of the table that the text starts with, with its `;` or one of
 * the legacy names without it (in an attribute such a legacy one stays as written when a letter, a digit or `=`
 * follows); a number of any length, `;` or not (0, a surrogate or past U+10FFFF: U+FFFD; 0x80–0x9F: Windows-1252).
 * Anything else stays as written. Linear: a name is looked for over at most the longest name's length.
 */
export function decodeReferences(s: string, inAttribute: boolean): string {
  if (!s.includes("&")) return s;
  let out = "";
  let from = 0;
  for (let i = s.indexOf("&"); i !== -1; i = s.indexOf("&", i)) {
    const c = s.charCodeAt(i + 1);
    if (c === 35 /* # */) {
      const hex = s[i + 2] === "x" || s[i + 2] === "X";
      let j = i + (hex ? 3 : 2);
      const start = j;
      let value = 0;
      while (j < s.length && (hex ? isHex(s.charCodeAt(j)) : isDigit(s.charCodeAt(j)))) {
        // Past U+10FFFF it stays there (the parser's "number too big"): no overflow, however many digits.
        if (value <= 0x10ffff) value = value * (hex ? 16 : 10) + parseInt(s[j]!, 16);
        j++;
      }
      if (j === start) {
        i += 1;
        continue;
      }
      if (s[j] === ";") j++;
      const cp =
        value === 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)
          ? 0xfffd
          : (C1.get(value) ?? value);
      out += s.slice(from, i) + String.fromCodePoint(cp);
      from = i = j;
      continue;
    }
    if (!isAlnum(c)) {
      i += 1;
      continue;
    }
    // The run of letters and digits after `&` (no name is longer than the longest).
    let run = i + 1;
    while (run < s.length && run - i - 1 <= LONGEST_REFERENCE && isAlnum(s.charCodeAt(run))) run++;
    let end = -1;
    let value: string | undefined;
    if (s[run] === ";" && (value = NAMED_REFERENCES.get(s.slice(i + 1, run))) !== undefined) end = run + 1;
    else
      for (let k = Math.min(run, i + 1 + 8); k > i + 1; k--) {
        const name = s.slice(i + 1, k);
        if (LEGACY_REFERENCES.has(name)) {
          const next = s.charCodeAt(k);
          if (inAttribute && (isAlnum(next) || next === 61) /* = */) break;
          value = NAMED_REFERENCES.get(name);
          end = k;
          break;
        }
      }
    if (end === -1 || value === undefined) {
      i += 1;
      continue;
    }
    out += s.slice(from, i) + value;
    from = i = end;
  }
  return out + s.slice(from);
}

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
