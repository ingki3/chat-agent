/**
 * The public link check's map-link inputs (#362 C11, round 4): each row pinned to what really reads it — a Markdown
 * version to the server's own renderer (`markdownHtml`, the public page of a Markdown version), an HTML version to a
 * browser's HTML parser (apps/server/test/public-links-location-browser.test.ts). `countMapLinks` must give the same
 * number for each (apps/server/test/public-links-location.test.ts).
 */
export const G = "https://www.google.com/maps";

/** A Google map: `www.google.com` and the path's first segment `maps` (`/maps`, `/maps/…`) — relative to the page. */
export const isGoogleMap = (href: string) => {
  const u = new URL(href, "https://artifact.invalid/");
  return u.host === "www.google.com" && (u.pathname === "/maps" || u.pathname.startsWith("/maps/"));
};

/** Markdown versions and how many links to a Google map the server's renderer makes of each. */
export const MARKDOWN_LINKS: readonly (readonly [string, number])[] = [
  // Round 3: where an address ends.
  [`**${G}**`, 1], // bold: the closing ** is not the address's
  [`*${G}*`, 1],
  [`_${G}_`, 1],
  [`~~${G}~~`, 1],
  [`**${G}**, 다음`, 1],
  [`|a|b|\n|-|-|\n|${G}|x|`, 1], // a table's cell ends at |
  [`| a | b |\n|---|---|\n| ${G} | x |`, 1],
  [`a | b\n--|--\n${G}|x`, 1], // a table without the outer pipes
  [`(${G})`, 1], // an unmatched closing parenthesis is the sentence's
  [`(see ${G}).`, 1],
  [`"${G}"`, 1],
  [`"${G})"`, 1],
  [`${G}.`, 1],
  [`${G}!`, 1],
  [`${G};`, 1],
  [`${G}&amp;`, 1],
  [`${G}]`, 1],
  [`${G}](x)`, 1],
  [`[지도](${G})`, 1],
  [`[지도](${G})뒤`, 1],
  [`[지도](${G} "제목")`, 1],
  [`[지도](<${G}>)`, 1],
  [`<${G}>`, 1],
  [`${G}<b>`, 1],
  [`${G}/place/x`, 1],
  [`${G})foo`, 0],
  [`${G}).foo`, 0],
  [`${G}]bar`, 0],
  [`${G}*foo`, 0],
  [`${G}_old`, 0],
  [`${G}|x`, 0], // outside a table, | is the address's
  [`|a|\n|-|\n|${G}\\|x|`, 0], // an escaped pipe too
  [`**${G}**를 보세요`, 0], // a letter right after: the renderer keeps it all
  [`(${G})를`, 0],
  [`${G}.다음`, 0],
  [`${G}&amp;x`, 0],
  [`${G}"x`, 0],
  [`${G}>`, 0],
  [`${G}()`, 0],
  [`[지도](${G}*x)`, 0],
  [`<${G}*>`, 0],
  // Round 4: a link's destination where Markdown lets it start, and the blocks a table really has.
  [`[지도]( ${G})보기`, 1], // white space before the destination
  [`[지도](\n${G})`, 1], // a line ending before it
  [`[지도]( ${G}*)`, 0],
  [`[지도]( <${G}>)`, 1],
  [`![지도](${G})`, 1], // a picture: a link on the server's page
  [`[지도][r]\n\n[r]: ${G}`, 1], // a reference
  [`[지도][r]\n\n[r]: ${G}*`, 0],
  [`[지도][r]\n\n[r]: <${G}> "제목"`, 1],
  [`|a|b|\n|-|-|\n|x|y|\n# ${G}|x`, 0], // a heading ends the table: its | is the address's
  [`|a|b|\n|-|-|\n|x|y|\n> ${G}|x`, 0], // so does a quote
  [`> |a|b|\n> |-|-|\n> |${G}|x|`, 1], // a table inside a quote
  [`- |a|b|\n  |-|-|\n  |${G}|x|`, 1], // inside a list item
  [`|a|b|\n|-|\n|${G}|x|`, 0], // a delimiter row of another width: no table
  [`|a|b|\n|-|-|\n|${G}|x|\n\n${G}|x`, 1], // after a blank line, no longer the table
  [`|a|b|\n|-|-|\n|x|y|\n${G}|x`, 1], // a line right after the rows is still one
  ["```\n" + `${G}\n` + "```", 0], // code: no link (its text: MARKDOWN_TEXT)
  // A bare address is one link to its end: another address in it is its path, not a link of its own.
  [`https://example.com/?u=${G}`, 0],
  [`${G}*${G}`, 0],
  [`(${G}) ${G}`, 2],
  // A `www.` address is a link too (GFM: `http://www.…`).
  ["www.google.com/maps", 1],
  ["(www.google.com/maps)", 1],
  ["www.google.com/maps/place/x.", 1],
  ["www.google.com/maps*foo", 0],
  ["xwww.google.com/maps", 0],
  // Round 5: footnotes — a definition that is called is on the page with its links; one never called is not.
  [`위치[^1]\n\n[^1]: [지도](${G})`, 1],
  [`위치[^1]\n\n[^1]:\n    [지도](${G})`, 1],
  [`위치[^1] 또 [^1]\n\n[^1]: [지도](${G})`, 1],
  [`[^1]\n\n[^1]: [지도](${G})`, 1],
  [`[^1]: [지도](${G})`, 0],
  [`위치[^2]\n\n[^1]: [지도](${G})`, 0],
  // A destination as the renderer normalizes it: white space inside angle brackets is the destination's.
  [`[지도](< ${G}>)`, 0],
  [`[지도](<${G} >)`, 0],
  // A bare address runs on into what follows it — a link's `[` too (read from the left: the address first).
  [`${G}[참고](https://example.com)`, 0],
  [`${G}![a](b)`, 0],
  [`**${G}**[a](b)`, 0],
  ["www.google.com/maps[참고](https://example.com)", 0],
  [`[a](https://example.com)${G}`, 1],
  // A table of one column: its delimiter row has a `:` or a `|` (`---` alone underlines a heading).
  [`|위치|\n:---:\n|${G}|`, 1],
  [`|위치|\n:-\n|${G}|`, 1],
  [`위치\n:---:\n${G}|x`, 1],
  [`|위치|\n---\n|${G}|`, 0],
  // #362 round 5, found against the renderer: a line that only looks like a fence goes on in a footnote's text (a
  // footnote never called is not on the page).
  ["[^1]: 각주\n``` x`y\n" + `${G} `, 0],
  // #362 U7 (part 1's MARKDOWN_PENDING, row 11): a reference after a backslash in a destination is not read.
  ["[지도](https://www.google.com/ma\\&#112;s)", 0],
];

const S = `xmlns="http://www.w3.org/2000/svg"`;
const LONG = "x".repeat(2048);
/** #362 U5: rows read by Chromium's XML parser (xml-rs 1.4.0 — `xml_document_parser_rs.cc`): a text with the map. */
const T = `<text>${G}</text>`;
/** An entity `e{n}` whose replacement text reaches the map through `n` entities, one inside the other. */
const nestedEntities = (n: number) => {
  let dtd = `<!ENTITY e0 "${G}">`;
  for (let i = 1; i <= n; i++) dtd += `<!ENTITY e${i} "a&e${i - 1};">`;
  return `<!DOCTYPE svg [${dtd}]><svg ${S}>${T}<text>&e${n};</text>${T}</svg>`;
};
/** An entity of `n` references to another, in a text or in an attribute. */
const entityRefs = (n: number, where: "text" | "attribute") =>
  `<!DOCTYPE svg [<!ENTITY m "x"><!ENTITY f "${"&m;".repeat(n)}">]><svg ${S}>${
    where === "attribute" ? `<a href="&f;"/>` : "<text>&f;</text>"
  }${T}</svg>`;
/** An entity of 1,000 × `n` + `extra` characters (made of a parameter entity) after one reference. */
const longEntity = (n: number, extra: string) =>
  `<!DOCTYPE svg [<!ENTITY m "y"><!ENTITY % p "${"x".repeat(1000)}"><!ENTITY f "&m;${"%p;".repeat(n)}${extra}">]><svg ${S}>${T}<text>&f;</text>${T}</svg>`;

/**
 * #362 round 5: an SVG version is served as XML (`image/svg+xml`, artifacts/serve.ts) — read as an XML parser reads it:
 * an element may close itself anywhere (no title text after it), CDATA is text, the internal DTD's entities are
 * expanded, and nothing after the first error is on the page. Pinned to a browser's XML parser by the browser test.
 */
export const SVG_ROWS: readonly (readonly [string, number])[] = [
  [
    `<svg xmlns="http://www.w3.org/2000/svg"><title/><a href="&#104;ttps:&#47;&#47;&#119;ww.google.com/maps"/></svg>`,
    1,
  ],
  [`<svg xmlns="http://www.w3.org/2000/svg"><text><![CDATA[${G}]]></text></svg>`, 1],
  [`<!DOCTYPE svg [<!ENTITY m "${G}">]><svg xmlns="http://www.w3.org/2000/svg"><a href="&m;"/></svg>`, 1],
  [`<svg xmlns="http://www.w3.org/2000/svg"><a href="${G}"/><a href="x&nbsp;"/><a href="${G}"/></svg>`, 1],
  [`<svg xmlns="http://www.w3.org/2000/svg"><script>&lt;a href="${G}"&gt;</script></svg>`, 1],
  [`<svg xmlns="http://www.w3.org/2000/svg"><a href="${G}"><text>${G}</text></a></svg>`, 1],
  // #362 design v2–v4 rows 14, 16, 37 (U4): invalid references, entities that open or close markup, white space in an
  // attribute — directly, by a character reference, by an entity (Chromium's values).
  [`<svg xmlns="http://www.w3.org/2000/svg"><text>&#99999999;</text><a href="${G}"/></svg>`, 0],
  [`<svg xmlns="http://www.w3.org/2000/svg"><a href="${G}&#0;"/></svg>`, 0],
  [`<svg xmlns="http://www.w3.org/2000/svg"><a href="&#xD800;${G}"/></svg>`, 0],
  [`<!DOCTYPE svg [<!ENTITY q '"'>]><svg xmlns="http://www.w3.org/2000/svg"><a href="${G}&q;"/></svg>`, 0],
  [
    `<!DOCTYPE svg [<!ENTITY o "<text>"><!ENTITY c "</text>">]><svg xmlns="http://www.w3.org/2000/svg">&o;${G}&c;</svg>`,
    1,
  ],
  [`<!DOCTYPE svg SYSTEM "x.dtd"><svg xmlns="http://www.w3.org/2000/svg"><text>&u;${G}</text></svg>`, 0],
  [
    `<!DOCTYPE svg [<!ENTITY % p "<!ENTITY m '${G}'>"> %p;]><svg xmlns="http://www.w3.org/2000/svg"><text>&m;</text></svg>`,
    1,
  ],
  [`<!DOCTYPE svg [<!ENTITY o "<a href='${G}'>">]><svg xmlns="http://www.w3.org/2000/svg">&o;</a></svg>`, 1],
  [`<!DOCTYPE svg [<!ENTITY c "</text>">]><svg xmlns="http://www.w3.org/2000/svg"><text>${G}&c;</svg>`, 1],
  [
    `<!DOCTYPE svg [<!ENTITY t "&#9;">]><svg xmlns="http://www.w3.org/2000/svg"><a href="https://www.goo&t;gle.com/maps"/></svg>`,
    1,
  ],
  [`<svg xmlns="http://www.w3.org/2000/svg"><a href="https://www.goo&#9;gle.com/maps"/></svg>`, 1],
  [`<svg xmlns="http://www.w3.org/2000/svg"><a href="https://www.goo&#10;gle.com/maps"/></svg>`, 1],
  [
    `<!DOCTYPE svg [<!ENTITY t "&#38;#9;">]><svg xmlns="http://www.w3.org/2000/svg"><a href="https://www.goo&t;gle.com/maps"/></svg>`,
    0,
  ],
  [
    `<!DOCTYPE svg [<!ENTITY n "&#10;">]><svg xmlns="http://www.w3.org/2000/svg"><a href="https://www.goo&n;gle.com/maps"/></svg>`,
    1,
  ],
  [
    `<!DOCTYPE svg [<!ATTLIST a href NMTOKEN #IMPLIED>]><svg xmlns="http://www.w3.org/2000/svg"><a href="  ${G}  "/></svg>`,
    1,
  ],
  [
    `<!DOCTYPE svg [<!ATTLIST a href CDATA #IMPLIED>]><svg xmlns="http://www.w3.org/2000/svg"><a href="  ${G}  "/></svg>`,
    1,
  ],
  [`<svg xmlns="http://www.w3.org/2000/svg"><a href="https://www.goo gle.com/maps"/></svg>`, 0],
  [`<svg xmlns="http://www.w3.org/2000/svg"><a href=" ${G} "/></svg>`, 1],
  [`<svg xmlns="http://www.w3.org/2000/svg"><a href="&#9;${G}&#10;"/></svg>`, 1],
  // #362 U5 (design v3–v5 rows 14–16, 29, 37): Chromium reads an SVG with xml-rs 1.4.0 — an entity in a text is read
  // again as markup where it is (its replacement text in place of the reference), one in an attribute is put in as
  // it is; at most 10 entities read inside one another, and none while 1,000,000 characters wait to be read.
  [`<!DOCTYPE svg [<!ENTITY c "<!-- x">]><svg ${S}>${T}&c; ${G} -->${T}</svg>`, 3],
  [`<!DOCTYPE svg [<!ENTITY c "&lt;text>">]><svg ${S}>&c;${T}</svg>`, 1],
  [`<!DOCTYPE svg [<!ENTITY c "&#60;text>${G}&#60;/text>">]><svg ${S}>&c;</svg>`, 1],
  [`<!DOCTYPE svg [<!ENTITY m "${G}"><!ENTITY m "x">]><svg ${S}><text>&m;</text></svg>`, 1],
  [`<!DOCTYPE svg [<!ENTITY % p "<!ENTITY m '${G}'>"> %p; %p;]><svg ${S}><text>&m;</text></svg>`, 1],
  [entityRefs(9, "text"), 1],
  [entityRefs(11, "attribute"), 1],
  [longEntity(1000, ""), 2],
  [`<!DOCTYPE svg [<!ATTLIST a href CDATA "x"><!ATTLIST a href CDATA "${G}">]><svg ${S}><a/></svg>`, 0],
  [`<!DOCTYPE svg [<!ATTLIST a href CDATA "${G}">]><svg ${S}><a href="x"/></svg>`, 0],
  [`<!DOCTYPE svg [<!ATTLIST a href CDATA "${G}">]><svg ${S}><a>${G}</a></svg>`, 1],
  [`<!DOCTYPE svg [<!ATTLIST a href CDATA "https://www.goo\tgle.com/maps">]><svg ${S}><a/></svg>`, 0],
  [
    `<!DOCTYPE svg [<!ENTITY m "${G}">]><svg ${S}><text><![CDATA[&m;]]></text><!-- &m; --><?p &m; ?></svg>`,
    0,
  ],
  [`<!DOCTYPE svg [<!ENTITY q "'">]><svg ${S}><a href='${G}&q;'/></svg>`, 0],
  // Declarations it skips; an entity a default uses before it is declared (the reader's error).
  [
    `<!DOCTYPE svg [<!ATTLIST a href (x|y) #IMPLIED><!ELEMENT a ANY><!NOTATION n SYSTEM "x>y">]><svg ${S}>${T}</svg>`,
    1,
  ],
  [`<!DOCTYPE svg [<!ATTLIST a href CDATA "&m;"><!ENTITY m "${G}">]><svg ${S}><a/></svg>`, 0],
  // #362 U5: rows part 1 recorded before the fix (SVG_PENDING) — read now as the browser reads them.
  // 14: an invalid character reference in the DTD — no exception.
  [`<!DOCTYPE svg [<!ENTITY e "&#x110000;">]><svg ${S}><a href="${G}"/></svg>`, 0],
  // 15: an address two entities make; a processing instruction's text.
  [
    `<!DOCTYPE svg [<!ENTITY a "https://www.google.com/"><!ENTITY b "&a;maps">]><svg ${S}><text>&b;</text></svg>`,
    1,
  ],
  [`<svg ${S}><?test ${G} ?></svg>`, 1],
  // 16, 29: an ATTLIST default address — on every element that takes it, however long.
  [`<!DOCTYPE svg [<!ATTLIST a href CDATA "${G}">]><svg ${S}><a/></svg>`, 1],
  [`<!DOCTYPE svg [<!ATTLIST a href CDATA "${G}/${LONG}">]><svg ${S}>${"<a/>".repeat(20)}</svg>`, 20],
  // U5 (found against Chromium's xml-rs): an entity's markup read where it is used — a tag, CDATA or an attribute it
  // opens and the document closes, a reference it begins.
  [`<!DOCTYPE svg [<!ENTITY c "<te">]><svg ${S}>${T}&c;xt>${G}</text>${T}</svg>`, 3],
  [`<!DOCTYPE svg [<!ENTITY c "<![CDATA[x">]><svg ${S}>${T}&c;]]>${T}</svg>`, 2],
  [`<!DOCTYPE svg [<!ENTITY o "<text a='${G}'">]><svg ${S}>&o;/></svg>`, 0],
  [`<!DOCTYPE svg [<!ENTITY o "<text>${G}">]><svg ${S}>&o;</text>${T}</svg>`, 2],
  [`<!DOCTYPE svg [<!ENTITY a "&b"><!ENTITY bc "${G}">]><svg ${S}><text>&a;c;</text></svg>`, 1],
  [`<!DOCTYPE svg [<!ENTITY c "&m;"><!ENTITY m "${G}">]><svg ${S}><text>&c;</text></svg>`, 1],
  [`<!DOCTYPE svg [<!ENTITY u SYSTEM "x.dtd">]><svg ${S}><text>&u;${G}</text></svg>`, 1],
  // Characters a DTD may not hold; entities read inside one another past the limit (10) — the reader's error, the
  // text before it in the same node lost; 1,000,000 characters waiting; an entity that uses itself.
  [`<!DOCTYPE svg [<!ENTITY c "&#0;">]><svg ${S}>${T}</svg>`, 0],
  [`<!DOCTYPE svg [<!ENTITY c "&#xFFFE;">]><svg ${S}>${T}</svg>`, 0],
  [`<!DOCTYPE svg [<!ENTITY a "&b;"><!ENTITY b "&a;">]><svg ${S}>${T}<text>&a;</text>${T}</svg>`, 1],
  [nestedEntities(9), 3],
  [nestedEntities(10), 1],
  [entityRefs(10, "text"), 0],
  [
    `<!DOCTYPE svg [<!ENTITY m "x"><!ENTITY f "${"&m;".repeat(10)}">]><svg ${S}><text>${G} &f;</text></svg>`,
    0,
  ],
  [longEntity(1000, "x"), 1],
  [`<!DOCTYPE svg [<!ENTITY m "<a href='${G}'>&#38;m;</a>">]><svg ${S}>&m;</svg>`, 10],
  // Comments and processing instructions outside the root are not on the page.
  [`<!-- ${G} --><?p ${G} ?><svg ${S}>${T}</svg>`, 1],
  [`<svg ${S}>${T}</svg><!-- ${G} --><?p ${G} ?>`, 1],
  // ATTLIST defaults: the first for a name, #FIXED, a prefixed element, a namespace they declare, one whose prefix is
  // not declared (the reader's error), an entity in one (declared before it), several, on the root, a reference tab.
  [`<!DOCTYPE svg [<!ATTLIST a href CDATA "${G}"><!ATTLIST a href CDATA "x">]><svg ${S}><a/></svg>`, 1],
  [`<!DOCTYPE svg [<!ATTLIST a href CDATA #FIXED "${G}">]><svg ${S}><a/></svg>`, 1],
  [
    `<!DOCTYPE svg [<!ATTLIST x:a href CDATA "${G}">]><svg ${S} xmlns:x="http://www.w3.org/2000/svg"><x:a/></svg>`,
    1,
  ],
  [
    `<!DOCTYPE svg [<!ATTLIST svg xmlns:x CDATA "http://www.w3.org/2000/svg">]><svg ${S}><x:a href="${G}"/></svg>`,
    1,
  ],
  [
    `<!DOCTYPE svg [<!ATTLIST a xlink:href CDATA "${G}">]><svg ${S} xmlns:xlink="http://www.w3.org/1999/xlink"><a/></svg>`,
    1,
  ],
  [`<!DOCTYPE svg [<!ATTLIST a xlink:href CDATA "${G}">]><svg ${S}>${T}<a/>${T}</svg>`, 1],
  [`<!DOCTYPE svg [<!ENTITY m "${G}"><!ATTLIST a href CDATA "&m;">]><svg ${S}><a/></svg>`, 1],
  [`<!DOCTYPE svg [<!ATTLIST a href CDATA "${G}" src CDATA "${G}">]><svg ${S}><a/></svg>`, 2],
  [`<!DOCTYPE svg [<!ATTLIST svg href CDATA "${G}">]><svg ${S}></svg>`, 1],
  [`<!DOCTYPE svg [<!ATTLIST a href CDATA "https://www.goo&#9;gle.com/maps">]><svg ${S}><a/></svg>`, 1],
  // Markup in the DTD's comments and processing instructions.
  [
    `<!DOCTYPE svg [<!-- <!ENTITY m "x"> --><?p <!ENTITY m "x"> ?><!ENTITY m "${G}">]><svg ${S}><text>&m;</text></svg>`,
    1,
  ],
  // #362 U9 (a guard the final reversal did not catch): a text in an `a` without an address is no link's own.
  [`<svg ${S}><a href="${G}"><a><text>${G}</text></a></a></svg>`, 2],
];

/**
 * #362 design v2–v5 table (rows 8–31, 37 — part 1, U4): the rows the check counts as the page does already, put with
 * the tables below; and the rows it does not count so yet (`*_PENDING`: the page's count, pinned by the browser test
 * and the renderer here — the check gave another number before part 2's units). Part 2 moved each row into its table as the
 * unit that fixed it landed (U5: `SVG_ROWS`; U6: `HTML_LINKS`, `HTML_TEXT`; U7: `MARKDOWN_LINKS`, `MARKDOWN_TEXT`).
 */

/** Markdown versions whose map address the page shows as text, not a link: counted where it ends at `/maps`. */
export const MARKDOWN_TEXT: readonly (readonly [string, number])[] = [
  [`\`${G}\``, 1], // a code span
  [`[${G}]`, 1], // brackets with no link after them
  [`\`${G}*foo\``, 0],
  ["```\n" + `${G}\n` + "```", 1], // a code block
  ["```\n" + `${G}|x\n` + "```", 0],
  // #362 round 5, found against the renderer: a math block ends a quote's, a list's or a footnote's paragraph — its
  // text is on the page.
  [`> 인용\n$$\n[지도](<${G} >)`, 1],
  [`- 항목\n$$x\n[지도](<${G} >)`, 1],
  [`[^1]: 각주\n$$\n[지도](<${G} >)`, 1],
  // #362 design v2 row 13 (U4): math the renderer shows as other text — not the address.
  [`$\\href{${G}}{x}$`, 0],
  ["$\\text{https://www.google.com/ma}\\,\\text{ps}$", 0],
  ["$\\textbf{https://www.google.com/ma}\\text{ps}$", 0],
  ["$\\operatorname{https://www.google.com/ma}\\text{ps}$", 0],
  [`$$x\\tag{${G}}$$`, 0],
  [`$\\def\\m{${G}}\\m$`, 0],
  // #362 U7: math the renderer draws as text — a colour, a doubled placeholder, fonts, a ligature, a display block.
  [`$\\color{red}{\\text{${G}}}$`, 1],
  [`$\\def\\f#1{\\text{#1##}}\\f{${G}}$`, 0],
  [`$\\mathrm{${G}}$`, 0],
  [`$\\texttt{${G}}$`, 1],
  [`$\\text{--- ${G}}$`, 1],
  [`$$\n\\text{${G}}\n$$`, 1],
  [`$\\url{${G}}$`, 0],
  // #362 U7 (part 1's MARKDOWN_PENDING, rows 12–13 and more): math whose text on the page is the address — drawn
  // with the renderer's KaTeX.
  ["$\\text{https://www.google.com/ma}\\text{ps}$", 1],
  [`$\\verb|${G}|$`, 1],
  ["$\\def\\m{www.google.com/ma}\\text{\\m ps}$", 1],
  [`$\\def\\f#1{\\text{#1}}\\f{${G}}$`, 1],
  ["$\\def\\f#1#2{\\text{#2#1}}\\f{ps}{https://www.google.com/ma}$", 1],
  [`$\\let\\t\\text\\t{${G}}$`, 1],
  [`$\\newcommand{\\m}{${G}}\\text{\\m}$`, 1],
  [`$\\text{${G}&lt;}$`, 0],
];

/** The attributes a page's addresses are in (an element's link or its loaded resource). */
export const URL_ATTRIBUTES = ["href", "src", "action", "formaction", "poster", "data", "cite", "xlink:href"];

/** #362 U6: two links the adoption agency moves (in its furthest block). */
export const ADOPTED_LINKS = `<b><div><a href="${G}">1</a><a href="${G}/2">2</a></b>z</div>`;
/** #362 U6: two links, then `n` formatting elements reconstructed after each of `n` paragraphs, then one link. */
export const METERED_BEFORE = `<a href="${G}">a</a><a href="${G}/b">b</a>`;
export const METERED_HEAVY = (n: number, paragraphs = n) =>
  `<p>${Array.from({ length: n }, (_, i) => `<b id=${i}>`).join("")}</p>${"<p>x</p>".repeat(paragraphs)}`;
export const METERED_AFTER = `<a href="${G}/c">c</a>`;

/**
 * Row 43's worst families of HTML (#362, design v5 3.2), by their size: near 512 KiB for what is read of them, smaller
 * for the time it takes (#571).
 */
export const WORST_HTML = {
  title: (n: number) => `<b title="${"x".repeat(4096)}">${"<div>".repeat(n)}${"</b>".repeat(n)}`,
  attributes: (n: number) =>
    `<b ${Array.from({ length: 64 }, (_, i) => `data-${"p".repeat(64)}${i}="v"`).join(" ")}>${"<div>".repeat(n)}${"</b>".repeat(n)}`,
  distinct: METERED_HEAVY,
  four: (n: number) => "<b><i><u><s>x<p>".repeat(n),
};

/**
 * HTML versions and how many of their URL attributes a browser reads as a Google map — no map address in their text,
 * which is counted as text (`HTML_TEXT`).
 */
export const HTML_LINKS: readonly (readonly [string, number])[] = [
  // Round 3: an attribute's value is the whole address.
  [`<a href="${G})foo">지도</a>`, 0],
  [`<a href="${G}]bar">지도</a>`, 0],
  [`<a href="${G})">지도</a>`, 0],
  [`<a href="${G}*">지도</a>`, 0],
  [`<a href='${G}|x'>지도</a>`, 0],
  [`<a href = "${G}.json">지도</a>`, 0],
  [`<a href="${G}">지도</a>`, 1],
  [`<a href='${G}'>지도</a>`, 1],
  [`<a href = "${G}">지도</a>`, 1],
  [`<a href="${G}?q=1">지도</a>`, 1],
  [`<a href="${G}/place/x">지도</a>`, 1],
  [`<a href=${G}>지도</a>`, 1],
  [`<img src="//www.google.com/maps">`, 1],
  // Round 4: white space the address parser drops, an unquoted value to its end, character references.
  [`<a href=" ${G}">지도</a>`, 1],
  [`<a href="${G} ">지도</a>`, 1],
  [`<a href="\n\t${G}\n">지도</a>`, 1],
  [`<a href="${G} x">지도</a>`, 0], // white space inside: part of the address
  [`<a href=${G}*>지도</a>`, 0],
  [`<a href=${G})foo>지도</a>`, 0],
  [`<a href=${G}/>지도</a>`, 1],
  [`<A HREF="${G}">지도</A>`, 1],
  [`<a href="${G}&sol;place">지도</a>`, 1], // &sol; is "/"
  [`<a href="${G}&#41;">지도</a>`, 0], // &#41; is ")"
  [`<a href="&#104;ttps://www.google.com/maps">지도</a>`, 1],
  [`<a href="${G}?a=1&amp;b=2">지도</a>`, 1],
  [`<iframe src="${G}/embed?pb=x"></iframe>`, 1],
  [`<form action="${G}"></form>`, 1],
  [`<a title="${G}" href="https://example.com/">예시</a>`, 0], // a title is no address
  [`<a href="https://example.com/?u=${G}">예시</a>`, 0], // another site's address
  [`<svg><a xlink:href="${G}"><text>지도</text></a></svg>`, 1],
  [`<a href="${G}" href="https://example.com/">지도</a>`, 1], // the first of two: the parser keeps it
  // Round 5: a numeric reference of any length; in an SVG an element closes itself (no title text after it).
  [`<a href="&#00000000104;ttps://www.google.com/maps">서울</a>`, 1],
  [`<a href="&#x0000068;ttps://www.google.com/maps">서울</a>`, 1],
  [`<a href="&#1114112;${G}">서울</a>`, 0],
  [`<svg><title/><a href="&#104;ttps:&#47;&#47;&#119;ww.google.com/maps"><text>x</text></a></svg>`, 1],
  // Left out by the parser: a form in a form, a frame outside a frameset.
  [`<form><form action="${G}"></form></form>`, 0],
  [`<frame src="${G}">`, 0],
  [`<frameset><frame src="${G}"></frameset>`, 1],
  // #362 design v2–v4 rows 10, 20, 38, 43 (U4): look-alike letters in tag names, a select and where it is re-entered,
  // a long-attribute formatting element adopted, many attributes with a long common prefix (raw text: its markup is
  // the page's text).
  [`<scrİpt><a href="${G}">x</a></scrİpt>`, 1],
  [`<ſcript><a href="${G}">x</a></ſcript>`, 1],
  [`<textarea><a href="${G}">x</a></textarea>`, 1],
  [`<Kbd><a href="${G}">x</a></Kbd>`, 1],
  [`<title>x</tİtle><a href="${G}">y</a></title>`, 1],
  [`<select><a href="${G}">x</a></select>`, 1],
  [`<select><div><a href="${G}">x</a></div></select>`, 1],
  [`<table><select><a href="${G}">x</a></select></table>`, 1],
  [`<table><tr><td><select><a href="${G}">x</a></select></td></tr></table>`, 1],
  [`<template><select><a href="${G}">x</a></select></template>`, 1],
  [`<select><svg><a href="${G}"></a></svg></select>`, 1],
  [`<select><option><a href="${G}">x</a></option></select>`, 1],
  [`<select><optgroup><a href="${G}">x</a></optgroup></select>`, 1],
  [`<select><input><a href="${G}">x</a></select>`, 1],
  [`<select><textarea><a href="${G}">x</a></textarea></select>`, 1],
  [`<select><b><a href="${G}">x</b></a></select><a href="${G}">y</a>`, 2],
  // #362 U6: a select in a select, a select in a template and in a table in a select, the adoption agency with a
  // nested link, attributes the parser merges into html and body.
  [`<select><select><a href="${G}">x</a></select><a href="${G}">x</a>`, 2],
  [`<template><select><a href="${G}">x</a><option><a href="${G}">x</a></template><a href="${G}">x</a>`, 3],
  [`<select><table><a href="${G}">x</a><select><a href="${G}">x</a></table></select>`, 2],
  // Review round 14: what a select in a select, an option, an optgroup and an hr close in an open select. The `b`'s end
  // then finds nothing open that keeps it from ending the `a` too, which is opened again for the text after (2); with
  // that element left open the adoption agency drops the `a`, the fourth it passes (1).
  [`<select><b><a href="${G}"><i><u><s><select></b>x`, 2],
  [`<select><b><a href="${G}"><i><u><s><p><option></b>x`, 2],
  [`<select><b><a href="${G}"><i><u><s><p><optgroup></b>x`, 2],
  [`<select><b><a href="${G}"><i><u><s><li><hr></b>x`, 2],
  [`<a href="${G}"><b><a href="${G}">y</a>`, 2],
  [`<html foo="${G}"><body src="${G}"><html href="${G}"><body cite="${G}">`, 3],
  [`<b title="${"x".repeat(2048)}">${"<div>".repeat(8)}<a href="${G}">x</a>${"</b>".repeat(8)}`, 1],
  [
    `<b ${Array.from({ length: 16 }, (_, i) => `data-${"p".repeat(200)}${i}="v"`).join(" ")}><div><a href="${G}">x</b></div>`,
    1,
  ],
  // #362 U6 (part 1's HTML_PENDING, now read by parse5 as Chromium reads them): a title with U+0130 (İ) before the
  // link (its lowercase is longer); the parser's repairs of misnested markup — each copy of a link counted, as the
  // browser has it; a formatting element with a long attribute, reconstructed and adopted.
  [`<title>İstanbul</title><a href="https://www.google.com/tr/../maps">지도</a>`, 1],
  [`<p><a href="${G}">x</p>y`, 2],
  [`<a href="${G}"><div>x</a>y</div>`, 2],
  [`<b><a href="${G}">x</b>y`, 2],
  [`<p><b title="${LONG}"><a href="${G}">x</p><p>y</p><p>z</p>`, 3],
  [`<b title="${LONG}"><p><a href="${G}">x</b>y</p>`, 2],
  [`<a href="${G}" title="${LONG}">${"<div>x</a>".repeat(4)}`, 2],
  // #362 U6, the meter's rows (design rows 41, 44): links in the furthest block the adoption agency moves; links
  // before and after formatting elements reconstructed after each paragraph.
  [ADOPTED_LINKS, 2],
  [`${METERED_BEFORE}${METERED_HEAVY(40)}${METERED_AFTER}`, 3],
];

/** HTML versions whose map address is text on the page: counted where it ends at `/maps`, as in a Markdown text. */
export const HTML_TEXT: readonly (readonly [string, number])[] = [
  [`<p>${G}</p>`, 1],
  [`<p>${G}*foo</p>`, 0],
  [`<p>(${G})</p>`, 1],
  [`<p>${G}&#41;foo</p>`, 0],
  [`<a href="${G}">${G}</a>`, 1], // a link's own address as its text: one
  [`<a href="https://example.com/">${G}</a>`, 1], // a map address as another link's text
  [`<script>const u = "${G}";</script>`, 1], // the page's code: a string
  [`<!-- ${G} -->`, 1], // in the page's source
  // #362 round 5, found against a browser: an end tag `p` or `br` at an SVG or MathML integration point is read as
  // HTML there, an end tag does not reach past one, and a new `a` takes the open one out (what follows is not in it).
  [`<math><mtext></p>${G}</mtext></math>`, 1],
  [`<svg><foreignObject></br>${G}</foreignObject></svg>`, 1],
  ["<span><math><mtext></span>&amp;<![CDATA[www.google.com/maps]]>&amp;x</mtext></math></span>", 0],
  [`<a href="${G}"><a href="https://example.com/">x</a>${G}</a>`, 2],
  // #362 design v2 rows 10, 20 (U4): U+0130·U+017F·U+212A in tag names and raw text; CDATA at an integration point.
  [`<tİtle>${G}</tİtle><a href="${G}">y</a>`, 2],
  [`<math><mtext><![CDATA[${G}]]></mtext></math>`, 1],
  [`<svg><foreignObject><![CDATA[${G} x]]></foreignObject></svg>`, 1],
  // #362 U6: CDATA at each kind of integration point; an end tag select closes what it holds (Chromium), so the text
  // after it is another node.
  [`<svg><desc><![CDATA[${G}]]></desc></svg>`, 1],
  [`<math><annotation-xml encoding="text/html"><![CDATA[${G}]]></annotation-xml></math>`, 1],
  [`<math><mi><![CDATA[${G}]]></mi></math>`, 1],
  [`<p>${G}<!-- ${G} --><![CDATA[${G}]]>`, 3],
  ["<select><div>https://www.google.com/ma</select>ps", 0],
  // #362 U6 (part 1's HTML_PENDING): a link's own address after a title with U+0130; text the parser moves before a
  // table joins the text there.
  [`<title>İstanbul</title><a href="${G}">${G}</a>`, 1],
  ["<table>https://www.google.com/ma<tr><td>y</td></tr>ps</table>", 1],
  // #362 U9 (guards the final reversal did not catch): a text in an `a` without an address is no link's own, even
  // inside an `a` with one; a `noscript` is text (scripting on), so a link written in it is text there.
  [`<a href="${G}"><svg><a><text>${G}</text></a></svg></a>`, 2],
  [`<noscript><a href="${G}">${G}</a></noscript>`, 2],
];

/**
 * Pieces of Markdown documents as people write them (links of every form, references, tables in and out of quotes and
 * lists, code, headings, breaks, HTML, emphasis), joined by spaces, line breaks and blank lines into documents for
 * comparing the check with the renderer (`markdownDocuments`).
 */
const MARKDOWN_PIECES = [
  `[지도](${G})`,
  `[지도]( ${G})`,
  `[지도](${G} "제목")`,
  `[지도](<${G}>)`,
  `[지도](${G}*)`,
  `![그림](${G})`,
  `<${G}>`,
  G,
  `${G}.`,
  `${G},`,
  `**${G}**`,
  `(${G})`,
  `"${G}"`,
  `${G}/place/x`,
  `${G}*foo`,
  "www.google.com/maps",
  "[x][r]",
  "[r]",
  `[r]: ${G}`,
  `[r]: <${G}>`,
  `\`${G}\``,
  `<a href="${G}">x</a>`,
  `<!-- ${G} -->`,
  "|a|b|",
  "|-|-|",
  `|${G}|x|`,
  `| ${G} | y |`,
  "> 인용",
  `> |${G}|x|`,
  "- 항목",
  "1. 항목",
  "# 제목",
  "---",
  "```\n" + `코드 ${G}\n` + "```",
  "~~~\n" + `${G}*x\n` + "~~~",
  "    코드",
  "글자",
  "또 다른 글",
  "<div>",
  "</div>",
  "**굵게**",
  "_기울임_",
  `[a [b](${G}) c](https://example.com)`,
  // Round 5: the reviewer's reproductions and their neighbours — footnotes, destinations in angle brackets with white
  // space, bare addresses running into links, one-column tables, and the marks on their own.
  "[^1]",
  `[^1]: [지도](${G})`,
  "[^1]:",
  `    [지도](${G})`,
  `[^a]: ${G}`,
  "[^a]",
  `[지도](< ${G}>)`,
  `[지도](<${G} >)`,
  `${G}[참고](https://example.com)`,
  `${G}![a](b)`,
  `**${G}**[a](b)`,
  "www.google.com/maps[참고](https://example.com)",
  "|위치|",
  ":---:",
  ":-",
  "|위치",
  "[",
  "]",
  "(",
  ")",
  "![",
  "<",
  ">",
  "\\",
  "`",
  "*",
  "_",
  "~",
  "$",
  "&amp;",
  "&#41;",
  // An e-mail address (GFM links one too), spelled out in pieces.
  ["a", "b.co"].join("@"),
  "http://",
  "www.",
  `${G}&amp;`,
  "\t",
  // A link's text holding an address (its own or not), a picture's description, addresses the page writes encoded
  // (not their own text then), math, a footnote calling itself, items and fences inside items.
  `[${G}](https://example.com)`,
  `[**${G}**](${G})`,
  `![${G}](x)`,
  `[${G}](${G})`,
  `${G}/한글`,
  `<${G}/한글>`,
  `x${G}`,
  `1${G}`,
  "$" + G + "$",
  "[^1]:[^1]",
  "    - 항목",
  "  ```",
];

/** A small 32-bit generator (mulberry32): the same numbers for a seed, from 0 (inclusive) to 1. */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * `count` documents of the pieces above, the same ones for a seed: 2–13 pieces each, joined by nothing (pieces that
 * run into each other), a space, a line break or a blank line.
 */
export function markdownDocuments(count: number, seed: number): string[] {
  const next = random(seed);
  const out: string[] = [];
  for (let d = 0; d < count; d++) {
    let md = "";
    for (let k = 2 + Math.floor(next() * 12); k > 0; k--) {
      md += MARKDOWN_PIECES[Math.floor(next() * MARKDOWN_PIECES.length)];
      const gap = next();
      md += gap < 0.2 ? "" : gap < 0.55 ? " " : gap < 0.85 ? "\n" : "\n\n";
    }
    out.push(md);
  }
  return out;
}

// ---- round 5: generated markup for comparing the check with a browser's parser ----

/** Address values as an attribute may write them: plain, spaced, referenced (any length, named), cut, other sites. */
const URL_VALUES = [
  G,
  ` ${G} `,
  `${G}/place/x`,
  `${G}?q=1&amp;z=2`,
  `${G}*`,
  `${G})`,
  `${G}&#41;`,
  `${G}&sol;place`,
  "&#104;ttps://www.google.com/maps",
  "&#00000000104;ttps://www.google.com/maps",
  "&#x68;ttps://www.google.com/maps",
  "&#X0068ttps://www.google.com/maps",
  "htt&Tab;ps://www.google.com/maps",
  "https&colon;//www.google.com/maps",
  "//www.google.com/maps",
  "https://www.google.com/maps&period;json",
  "https://example.com/",
  `https://example.com/?u=${G}`,
  "maps",
];
/** Texts as a page writes them: addresses, cut ones, references, marks that look like markup. */
const TEXT_PIECES = [
  G,
  `(${G})`,
  `${G}.`,
  `${G}*foo`,
  `${G}&#41;`,
  `${G}&#41;foo`,
  `${G}&amp;x`,
  "www.google.com/maps",
  "글",
  "&amp;",
  "&lt;a href=&quot;x&quot;&gt;",
  " ",
  "\n",
];
const pick = <T>(next: () => number, xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
const quoted = (next: () => number, v: string) => {
  const q = pick(next, ['"', "'", ""]);
  // An unquoted value ends at white space or `>`: written so only where it has neither.
  return q === "" && /[\s"'=<>`]/.test(v) ? `"${v}"` : `${q}${v}${q}`;
};

/**
 * `count` HTML documents, the same ones for a seed: text, elements with address attributes (quoted every way, written
 * with references), elements whose content is raw text or escaped text, SVG and MathML (with their HTML integration
 * points and self-closed elements), CDATA, comments of every form, templates and noscript. Elements are opened and
 * closed in order (the parser's repairs of misnested markup are pinned as rows — `HTML_LINKS`).
 */
export function htmlDocuments(count: number, seed: number): string[] {
  const next = random(seed);
  const url = () => quoted(next, pick(next, URL_VALUES));
  const text = () => pick(next, TEXT_PIECES);
  const raw = () =>
    pick(next, [
      `<a href="${G}">x</a>`,
      G,
      `${G}*`,
      "</notit>",
      "<!--",
      "-->",
      "<script>",
      "</script >",
      "&amp;",
      `${G}&#41;`,
      "x",
    ]);
  const nodes = (depth: number, inA: boolean, foreign: boolean): string => {
    let out = "";
    for (let k = depth ? Math.floor(next() * 4) : 3 + Math.floor(next() * 8); k > 0; k--)
      out += node(depth, inA, foreign);
    return out;
  };
  const node = (depth: number, inA: boolean, foreign: boolean): string => {
    const r = next();
    if (r < 0.3 || depth > 3) return text();
    if (foreign) {
      if (r < 0.45)
        return `<a ${pick(next, ["href", "xlink:href"])}=${url()}>${nodes(depth + 1, true, true)}</a>`;
      if (r < 0.5) return pick(next, ["<title/>", "<desc/>", "<g/>"]);
      if (r < 0.6) {
        const tag = pick(next, ["title", "desc"]);
        return `<${tag}>${nodes(depth + 1, inA, false)}</${tag}>`;
      }
      if (r < 0.65) return `<foreignObject>${nodes(depth + 1, inA, false)}</foreignObject>`;
      if (r < 0.75) return `<![CDATA[${raw()}${text()}]]>`;
      // In SVG a style or a script holds markup (not raw text): only text here, so the elements stay as written.
      if (r < 0.85) {
        const tag = pick(next, ["style", "script"]);
        return `<${tag}>${text()}${text()}</${tag}>`;
      }
      return `<g>${nodes(depth + 1, inA, true)}</g>`;
    }
    if (r < 0.42 && !inA) return `<a href=${url()}>${nodes(depth + 1, true, false)}</a>`;
    if (r < 0.5) {
      const [tag, attr] = pick(next, [
        ["img", "src"],
        ["video", "poster"],
        ["object", "data"],
        ["blockquote", "cite"],
        ["q", "cite"],
        ["img", "alt"],
        ["span", "title"],
        ["embed", "src"],
        ["source", "src"],
        ["iframe", "src"],
      ] as const);
      // An iframe's content is raw text.
      if (tag === "iframe") return `<iframe src=${url()}>${raw()}</iframe>`;
      return tag === "img" || tag === "embed" || tag === "source"
        ? `<${tag} ${attr}=${url()}>`
        : `<${tag} ${attr}=${url()}>${nodes(depth + 1, inA, false)}</${tag}>`;
    }
    if (r < 0.55) return `<form action=${url()}><button formaction=${url()}>x</button></form>`;
    if (r < 0.65) {
      const tag = pick(next, [
        "title",
        "textarea",
        "style",
        "script",
        "noscript",
        "xmp",
        "noembed",
        "noframes",
      ]);
      return `<${tag}>${raw()}${raw()}${raw()}</${tag}>`;
    }
    if (r < 0.75)
      return pick(next, [
        `<!-- ${text()} -->`,
        "<!---->",
        "<!-->",
        "<!--->",
        `<!-- a --!> ${text()}`,
        `<!x ${text()}>`,
        `<?x ${text()}>`,
        `</ ${text()}>`,
        `<![CDATA[${text()}]]>`,
      ]);
    if (r < 0.85) return `<svg>${nodes(depth + 1, inA, true)}</svg>`;
    if (r < 0.9) return `<math><mtext>${nodes(depth + 1, inA, false)}</mtext><mi>${text()}</mi></math>`;
    if (r < 0.95) return `<template>${nodes(depth + 1, inA, false)}</template>`;
    return `<div>${nodes(depth + 1, inA, false)}</div>`;
  };
  const out: string[] = [];
  for (let d = 0; d < count; d++) out.push(nodes(0, false, false));
  return out;
}

/**
 * `count` SVG documents (well-formed XML, as an SVG version is served — `image/svg+xml`), the same ones for a seed:
 * links by `href` and `xlink:href` (written with XML's references), pictures, text, CDATA, comments, scripts, and
 * XHTML in a foreign object; some with an internal DTD whose entity holds the address.
 */
export function svgDocuments(count: number, seed: number): string[] {
  const next = random(seed);
  const value = () =>
    pick(next, [
      G,
      ` ${G} `,
      `${G}/place/x`,
      `${G}*`,
      "&#104;ttps://www.google.com/maps",
      "&#x68;ttps://www.google.com/maps",
      `${G}?a=1&amp;b=2`,
      "//www.google.com/maps",
      "https://example.com/",
      "&m;",
    ]);
  const text = () => pick(next, [G, `(${G})`, `${G}*foo`, "&lt;a href=&quot;x&quot;&gt;", "글", "&m;", " "]);
  const nodes = (depth: number): string => {
    let out = "";
    for (let k = depth ? Math.floor(next() * 3) : 2 + Math.floor(next() * 6); k > 0; k--) {
      const r = next();
      if (r < 0.25 || depth > 2) out += text();
      else if (r < 0.45)
        out += `<a ${pick(next, ["href", "xlink:href"])}="${value()}">${nodes(depth + 1)}</a>`;
      else if (r < 0.55) out += `<${pick(next, ["image", "use"])} href="${value()}"/>`;
      else if (r < 0.62) out += pick(next, ["<title/>", "<desc/>", `<title>${text()}</title>`]);
      else if (r < 0.7) out += `<text>${text()}</text>`;
      else if (r < 0.77) out += `<![CDATA[<a href="${G}">${G}]]>`;
      else if (r < 0.84) out += `<!-- ${text()} -->`;
      else if (r < 0.9) out += `<script>${text()}</script>`;
      else
        out += `<foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><a href="${value()}">${text()}</a></div></foreignObject>`;
    }
    return out;
  };
  const out: string[] = [];
  for (let d = 0; d < count; d++) {
    const dtd = next() < 0.2 ? `<!DOCTYPE svg [<!ENTITY m "${G}">]>` : `<!DOCTYPE svg [<!ENTITY m "글">]>`;
    out.push(
      `${dtd}<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${nodes(0)}</svg>`,
    );
  }
  return out;
}
