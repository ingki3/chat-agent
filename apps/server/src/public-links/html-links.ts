import { html, InsertionMode, Parser, type ParserOptions, type Token, type TreeAdapter } from "parse5";

/**
 * The page of an HTML version as a browser's parser reads it (#362 C11, rounds 3–5; U6) — the served original runs its
 * scripts, so the parser's scripting flag is on. parse5 8.1.1 (the HTML standard's tokenizer and tree construction)
 * builds the whole tree, then one loop hands out each URL attribute's value and each text node (text, CDATA, a
 * comment's text) with the address of the link it is in — the browser's tree: what the parser repeats (the adoption
 * agency, the reconstruction of formatting elements) and moves (before a table) counted where it ends up.
 *
 * Where parse5 and Chromium differ, a subclass (`ChromiumParser`) does as Chromium does:
 * - CDATA: the tokenizer reads `<![CDATA[` as CDATA wherever the current node is not an HTML element (an SVG or MathML
 *   integration point too); the tree construction's own "foreign" test is left as it is.
 * - select: there is no "in select" mode any more (Chromium, the standard since customizable select) — what a select
 *   holds is read by the body's rules; a `select` with one open closes it, and `option`, `optgroup` and `hr` close
 *   what an open select's option implies, as Chromium's tree builder does.
 *
 * Its cost: a browser's own work grows faster than the document on some markup (the reconstruction of formatting
 * elements, the adoption agency moving the same nodes again and again). A deterministic meter counts that work — each
 * call into the tree (one; merging attributes, one per attribute) and each key parse5 makes of a formatting element's
 * attributes (by their length and the comparisons of sorting them) — and when it passes `limit` reading stops before
 * the next token: the tree is the one every token before had made (never one half-way through moving nodes). The
 * count is then the links before that point (`HtmlRead.capped`).
 */
export type HtmlSink = {
  /** A URL attribute's value, its references read. */
  attribute: (value: string) => void;
  /** Every attribute's value, its references read (#423); an HTML list of attributes the parser repeats, once. */
  value?: (value: string) => void;
  /**
   * A text node, with the `href` of the `a` it is in. `cut` (an SVG text a meter stopped in, #362 review round 8): the
   * node goes on past `t` on the page — an address reaching its end is not known to end there.
   */
  text: (t: string, link: string | undefined, cut?: boolean) => void;
  /** An HTML element's name and attributes, in the tree's order (#591), and the names it is in (`/html/body`). */
  element?: (name: string, attrs: readonly Attr[], up: string) => void;
};

/** How a page was read: whether the meter stopped it, the work counted, and its `a` elements made and reached. */
export type HtmlRead = {
  capped: boolean;
  work: number;
  /** The tokens whose handling ran (a stop comes before the next one's). */
  tokens: number;
  anchors: { made: number; reached: number };
};

/** The attributes a page's addresses are in (an element's link or the resource it loads). */
export const URL_ATTRIBUTES: ReadonlySet<string> = new Set([
  "href",
  "src",
  "action",
  "formaction",
  "poster",
  "data",
  "cite",
  "xlink:href",
]);

/**
 * The meter's limit (units of work, above). A version of 512 KiB of the worst markup measured stays within 1.5 s at
 * it; a page the renderer makes of 512 KiB of Markdown does far less (docs/decisions/isolation.md).
 */
export const HTML_WORK_LIMIT = 1_500_000;

const $ = html.TAG_ID;
const NS = html.NS;

type Attr = Token.Attribute;
type Holder = Doc | El;
type Item = El | Text | Comment | DocType;
type Links = { prev: Item | null; next: Item | null; up: Holder | null };
type Doc = {
  kind: "document" | "fragment";
  first: Item | null;
  last: Item | null;
  mode: html.DOCUMENT_MODE;
};
type El = Links & {
  kind: "element";
  tagName: string;
  namespaceURI: html.NS;
  attrs: Attr[];
  first: Item | null;
  last: Item | null;
  content?: Doc;
  names?: Set<string>;
};
type Text = Links & { kind: "text"; value: string };
type Comment = Links & { kind: "comment"; data: string };
type DocType = Links & { kind: "doctype"; name: string; publicId: string; systemId: string };
type Map5 = {
  node: Doc | Item;
  parentNode: Holder;
  childNode: Item;
  document: Doc;
  documentFragment: Doc;
  element: El;
  commentNode: Comment;
  textNode: Text;
  template: El;
  documentType: DocType;
};

/** The work counted, and the limit it may reach before reading stops. */
class Meter {
  work = 0;
  constructor(readonly limit: number) {}
  add(n: number) {
    this.work += n;
  }
  get over() {
    return this.work > this.limit;
  }
}

/** The nodes a node holds, in a doubly linked list: every change is one step, however many it holds. */
function detach(node: Item) {
  const holder = node.up;
  if (!holder) return;
  if (node.prev) node.prev.next = node.next;
  else holder.first = node.next;
  if (node.next) node.next.prev = node.prev;
  else holder.last = node.prev;
  node.up = node.prev = node.next = null;
}
function insert(holder: Holder, node: Item, before: Item | null) {
  detach(node);
  node.up = holder as El;
  node.next = before;
  node.prev = before ? before.prev : holder.last;
  if (node.prev) node.prev.next = node;
  else holder.first = node;
  if (before) before.prev = node;
  else holder.last = node;
}
const links = (): Links => ({ prev: null, next: null, up: null });

/** A tree adapter of light nodes, each change counted on `meter`. */
function adapter(meter: Meter, made: { anchors: number }): TreeAdapter<Map5> {
  return {
    createDocument: () => ({ kind: "document", first: null, last: null, mode: html.DOCUMENT_MODE.NO_QUIRKS }),
    createDocumentFragment: () => ({
      kind: "fragment",
      first: null,
      last: null,
      mode: html.DOCUMENT_MODE.NO_QUIRKS,
    }),
    createElement(tagName, namespaceURI, attrs) {
      meter.add(1);
      if (tagName === "a") made.anchors++;
      return { kind: "element", tagName, namespaceURI, attrs, first: null, last: null, ...links() };
    },
    createCommentNode(data) {
      meter.add(1);
      return { kind: "comment", data, ...links() };
    },
    createTextNode(value) {
      meter.add(1);
      return { kind: "text", value, ...links() };
    },
    appendChild(holder, node) {
      meter.add(1);
      insert(holder, node, null);
    },
    insertBefore(holder, node, before) {
      meter.add(1);
      insert(holder, node, before);
    },
    setTemplateContent(template, content) {
      template.content = content;
    },
    getTemplateContent: (template) => template.content!,
    setDocumentType(document, name, publicId, systemId) {
      meter.add(1);
      for (let n = document.first; n; n = n.next)
        if (n.kind === "doctype") {
          Object.assign(n, { name, publicId, systemId });
          return;
        }
      insert(document, { kind: "doctype", name, publicId, systemId, ...links() }, null);
    },
    setDocumentMode(document, mode) {
      document.mode = mode;
    },
    getDocumentMode: (document) => document.mode,
    detachNode(node) {
      meter.add(1);
      detach(node);
    },
    insertText(holder, text) {
      meter.add(1);
      const last = holder.last;
      if (last?.kind === "text") last.value += text;
      else insert(holder, { kind: "text", value: text, ...links() }, null);
    },
    insertTextBefore(holder, text, before) {
      meter.add(1);
      const prev = before.prev;
      if (prev?.kind === "text") prev.value += text;
      else insert(holder, { kind: "text", value: text, ...links() }, before);
    },
    adoptAttributes(recipient, attrs) {
      meter.add(1 + attrs.length);
      const names = (recipient.names ??= new Set(recipient.attrs.map((a) => a.name)));
      for (const a of attrs)
        if (!names.has(a.name)) {
          names.add(a.name);
          recipient.attrs.push(a);
        }
    },
    getFirstChild: (node) => node.first,
    getChildNodes(node) {
      const out: Item[] = [];
      for (let n = node.first; n; n = n.next) out.push(n);
      return out;
    },
    getParentNode: (node) => ("up" in node ? node.up : null),
    getAttrList: (element) => element.attrs,
    getTagName: (element) => element.tagName,
    getNamespaceURI: (element) => element.namespaceURI,
    getTextNodeContent: (node) => node.value,
    getCommentNodeContent: (node) => node.data,
    getDocumentTypeNodeName: (node) => node.name,
    getDocumentTypeNodePublicId: (node) => node.publicId,
    getDocumentTypeNodeSystemId: (node) => node.systemId,
    isTextNode: (node): node is Text => node.kind === "text",
    isCommentNode: (node): node is Comment => node.kind === "comment",
    isDocumentTypeNode: (node): node is DocType => node.kind === "doctype",
    isElementNode: (node): node is El => node.kind === "element",
    setNodeSourceCodeLocation() {},
    getNodeSourceCodeLocation: () => undefined,
    updateNodeSourceCodeLocation() {},
  };
}

/** Stops reading between two tokens (never inside one): thrown by the token handlers when the meter is over. */
const STOP = new Error("the meter is over");
/** The modes in which a start or end tag is read by the body's rules (in a table, by its "anything else"). */
const BODY_RULES: ReadonlySet<InsertionMode> = new Set([
  InsertionMode.IN_BODY,
  InsertionMode.IN_TABLE,
  InsertionMode.IN_CAPTION,
  InsertionMode.IN_TABLE_BODY,
  InsertionMode.IN_ROW,
  InsertionMode.IN_CELL,
]);

/** parse5 doing as Chromium does where they differ (above), metered. */
class ChromiumParser extends Parser<Map5> {
  /** Token handlers running: the meter is looked at only when none is (between two tokens). */
  private depth = 0;
  /** The tokens whose handling began. */
  tokens = 0;
  constructor(
    options: ParserOptions<Map5>,
    private readonly meter: Meter,
  ) {
    super(options);
    // CDATA where the current node is not HTML (the standard's "adjusted current node"), integration points too.
    const tokenizer = this.tokenizer as unknown as {
      inForeignNode: boolean;
      _stateMarkupDeclarationOpen: (cp: number) => void;
    };
    const markupDeclarationOpen = tokenizer._stateMarkupDeclarationOpen;
    tokenizer._stateMarkupDeclarationOpen = (cp: number) => {
      const foreign = tokenizer.inForeignNode;
      tokenizer.inForeignNode = this.currentNotInHTML;
      try {
        markupDeclarationOpen.call(tokenizer, cp);
      } finally {
        tokenizer.inForeignNode = foreign;
      }
    };
    // Each key of a formatting element's attributes parse5 makes: its pairs' characters and the comparisons sorting
    // them take (names are unique and NUL is replaced, so two pairs compare within the shorter name and 2 more).
    const list = this.activeFormattingElements as unknown as {
      _addToIndex: (index: unknown, entry: { token: Token.TagToken }) => unknown;
    };
    const addToIndex = list._addToIndex;
    list._addToIndex = (index, entry) => {
      const attrs = entry.token.attrs;
      const k = attrs.length;
      let chars = 0;
      let longest = 0;
      for (const a of attrs) {
        chars += a.name.length + a.value.length + 2;
        longest = Math.max(longest, a.name.length);
      }
      meter.add(
        1 +
          k +
          Math.ceil(chars / 64) +
          Math.ceil((k * Math.ceil(Math.log2(Math.max(k, 1))) * (longest + 2)) / 64),
      );
      return addToIndex.call(list, index, entry);
    };
  }

  /** Runs one token's handling; before a token the parser begins (not one it hands itself again), the meter. */
  private token(run: () => void) {
    if (this.depth === 0) {
      if (this.meter.over) throw STOP;
      this.tokens++;
    }
    this.depth++;
    try {
      run();
    } finally {
      this.depth--;
    }
  }

  /** Whether an open select is in scope (the body's rules for it, below). */
  private selectOpen() {
    return BODY_RULES.has(this.insertionMode) && this.openElements.hasInScope($.SELECT);
  }

  override onStartTag(token: Token.TagToken) {
    this.token(() => {
      if (token.tagID === $.SELECT && this.selectOpen()) {
        // A select in a select closes the open one (Chromium: as `</select>`), and is not kept.
        this.openElements.generateImpliedEndTags();
        this.openElements.popUntilTagNamePopped($.SELECT);
        return;
      }
      if (this.selectOpen() && (token.tagID === $.OPTION || token.tagID === $.OPTGROUP)) {
        if (token.tagID === $.OPTION) this.openElements.generateImpliedEndTagsWithExclusion($.OPTGROUP);
        else this.openElements.generateImpliedEndTags();
        this._reconstructActiveFormattingElements();
        this._insertElement(token, NS.HTML);
        return;
      }
      if (token.tagID === $.HR && this.selectOpen()) {
        if (this.openElements.hasInButtonScope($.P)) this._closePElement();
        this.openElements.generateImpliedEndTags();
        this._appendElement(token, NS.HTML);
        this.framesetOk = false;
        token.ackSelfClosing = true;
        return;
      }
      super.onStartTag(token);
      // No "in select" mode: what the select holds is read by the rules of the mode around it.
      if (
        this.insertionMode === InsertionMode.IN_SELECT ||
        this.insertionMode === InsertionMode.IN_SELECT_IN_TABLE
      )
        this._resetInsertionMode();
    });
  }

  override onEndTag(token: Token.TagToken) {
    this.token(() => {
      if (token.tagID === $.SELECT && BODY_RULES.has(this.insertionMode)) {
        // `</select>`: as the end tags of `address`… `ul` (Chromium) — what it closes when it is in scope.
        if (!this.openElements.hasInScope($.SELECT)) return;
        this.openElements.generateImpliedEndTags();
        this.openElements.popUntilTagNamePopped($.SELECT);
        return;
      }
      super.onEndTag(token);
    });
  }

  override _resetInsertionModeForSelect(selectIdx: number) {
    // The mode the elements below the select select (a select selects none).
    const ids = this.openElements.tagIDs;
    const id = ids[selectIdx]!;
    ids[selectIdx] = $.UNKNOWN;
    try {
      this._resetInsertionMode();
    } finally {
      ids[selectIdx] = id;
    }
  }

  override onCharacter(token: Token.CharacterToken) {
    this.token(() => super.onCharacter(token));
  }
  override onNullCharacter(token: Token.CharacterToken) {
    this.token(() => super.onNullCharacter(token));
  }
  override onWhitespaceCharacter(token: Token.CharacterToken) {
    this.token(() => super.onWhitespaceCharacter(token));
  }
  override onComment(token: Token.CommentToken) {
    this.token(() => super.onComment(token));
  }
  override onDoctype(token: Token.DoctypeToken) {
    this.token(() => super.onDoctype(token));
  }
  override onEof(token: Token.EOFToken) {
    this.token(() => super.onEof(token));
  }
}

/** An HTML page's links and text nodes (above), handed to `sink`; `limit`: the meter's (a test may set another). */
export function readHtml(markup: string, sink: HtmlSink, limit = HTML_WORK_LIMIT): HtmlRead {
  const meter = new Meter(limit);
  const made = { anchors: 0 };
  const parser = new ChromiumParser({ treeAdapter: adapter(meter, made), scriptingEnabled: true }, meter);
  let capped = false;
  try {
    parser.tokenizer.write(markup, true);
  } catch (e) {
    if (e !== STOP) throw e;
    capped = true;
  }
  return {
    capped,
    work: meter.work,
    tokens: parser.tokens,
    anchors: { made: made.anchors, reached: walk(parser.document, sink) },
  };
}

/** An element's URL attributes' values and its `href`, kept by its attribute list (the copies the parser makes share it). */
const judged = new WeakMap<Attr[], { urls: string[]; href: string | undefined }>();
function judge(attrs: Attr[]) {
  let j = judged.get(attrs);
  if (!j) {
    const urls: string[] = [];
    let href: string | undefined;
    for (const a of attrs) {
      const name = a.prefix ? `${a.prefix}:${a.name}` : a.name;
      if (URL_ATTRIBUTES.has(name)) urls.push(a.value);
      if (name === "href") href = a.value;
    }
    judged.set(attrs, (j = { urls, href }));
  }
  return j;
}

/**
 * The tree, in document order, without recursion: each element's URL attributes, each text and comment (a text with
 * the `href` of the nearest `a` around it — `undefined` when that `a` has none), a template's content as its own tree.
 * Answers how many `a` elements it reached.
 */
function walk(root: Doc, sink: HtmlSink): number {
  let reached = 0;
  const seen = new Set<Attr[]>();
  const pending: { node: Item | null; link: { href: string | undefined } | undefined; up: string }[] = [
    { node: root.first, link: undefined, up: "" },
  ];
  while (pending.length) {
    const top = pending.at(-1)!;
    const node = top.node;
    if (!node) {
      pending.pop();
      continue;
    }
    top.node = node.next;
    if (node.kind === "text") sink.text(node.value, top.link?.href);
    else if (node.kind === "comment") sink.text(node.data, undefined);
    else if (node.kind === "element") {
      if (node.namespaceURI === NS.HTML) sink.element?.(node.tagName, node.attrs, top.up);
      const j = judge(node.attrs);
      for (const v of j.urls) sink.attribute(v);
      if (sink.value && !seen.has(node.attrs)) {
        seen.add(node.attrs);
        for (const a of node.attrs) sink.value(a.value);
      }
      const isA = node.tagName === "a";
      if (isA) reached++;
      const up = `${top.up}/${node.tagName}`;
      if (node.content) pending.push({ node: node.content.first, link: undefined, up });
      pending.push({ node: node.first, link: isA ? { href: j.href } : top.link, up });
    }
  }
  return reached;
}
