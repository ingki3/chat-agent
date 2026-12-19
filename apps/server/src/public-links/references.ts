/**
 * Character references as the HTML parser reads them (#362 C11, round 4) — for a page's markup (`pageMapLinks`) and a
 * Markdown version's destinations (`markdown-links.ts`): numeric ones, and the named ones an address can be spelled
 * with (`NAMED`, the HTML names of ASCII characters).
 */

/** Named character references an address can be spelled with: the HTML names of ASCII characters. */
export const NAMED: ReadonlyMap<string, string> = new Map(
  Object.entries({
    amp: "&",
    AMP: "&",
    lt: "<",
    LT: "<",
    gt: ">",
    GT: ">",
    quot: '"',
    QUOT: '"',
    apos: "'",
    nbsp: "\u00a0",
    Tab: "\t",
    NewLine: "\n",
    excl: "!",
    num: "#",
    dollar: "$",
    percnt: "%",
    lpar: "(",
    rpar: ")",
    ast: "*",
    midast: "*",
    plus: "+",
    comma: ",",
    period: ".",
    sol: "/",
    colon: ":",
    semi: ";",
    equals: "=",
    quest: "?",
    commat: "@",
    lsqb: "[",
    lbrack: "[",
    bsol: "\\",
    rsqb: "]",
    rbrack: "]",
    Hat: "^",
    lowbar: "_",
    UnderBar: "_",
    grave: "`",
    DiacriticalGrave: "`",
    lcub: "{",
    lbrace: "{",
    verbar: "|",
    vert: "|",
    VerticalLine: "|",
    rcub: "}",
    rbrace: "}",
  }),
);
/** Named references a page may write without their `;` (the HTML parser still reads them). */
const LEGACY: ReadonlySet<string> = new Set(["amp", "AMP", "lt", "LT", "gt", "GT", "quot", "QUOT", "nbsp"]);
const REFERENCE = /&(?:#(\d{1,10})|#[xX]([0-9a-fA-F]{1,8})|([A-Za-z][A-Za-z0-9]{0,31}))(;?)/g;

/**
 * A page's text or attribute value with its character references read as the HTML parser reads them: numeric ones,
 * and the named ones an address can be spelled with (`NAMED`). In an attribute a legacy one without `;` stays when a
 * letter, a digit or `=` follows it.
 */
export function decodeReferences(s: string, inAttribute: boolean): string {
  if (!s.includes("&")) return s;
  return s.replace(
    REFERENCE,
    (
      whole: string,
      dec: string | undefined,
      hex: string | undefined,
      name: string | undefined,
      semi: string,
      at: number,
    ) => {
      if (dec !== undefined || hex !== undefined) {
        const cp = dec !== undefined ? Number(dec) : parseInt(hex!, 16);
        return cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? "�" : String.fromCodePoint(cp);
      }
      const ch = NAMED.get(name!);
      if (ch === undefined) return whole;
      if (semi) return ch;
      if (!LEGACY.has(name!)) return whole;
      const next = s[at + whole.length];
      return inAttribute && next !== undefined && /[A-Za-z0-9=]/.test(next) ? whole : ch;
    },
  );
}
