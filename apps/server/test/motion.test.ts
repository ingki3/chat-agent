import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { ARTIFACT_CREATE_TOOL, MOTION_GUIDE } from "@agentlee/mcp-tools/artifacts";
import { motionSeconds } from "../src/artifacts/motion.js";
import { MAX_SCRIPT_HASHES, motionOk, serveVersion } from "../src/artifacts/serve.js";
import { ArtifactError, ArtifactStore } from "../src/artifacts/store.js";
import { ConversationStore } from "../src/conversations/store.js";
import { createTestDb } from "../src/db/client.js";
import { users } from "../src/db/schema.js";

/** #758: which pages are moving pictures, which are refused before they are stored, and what the model is told. */
const MARK = '<meta name="motion" content="10">';
const DRAW = "<script>\nwindow.motion = (t) => {\n  document.title = t;\n};\n</script>";
const page = (head = "", body = DRAW) =>
  `<!doctype html>${MARK}<html><head>${head}</head><body>${body}</body></html>`;
const scripts = (n: number) => Array.from({ length: n }, (_, i) => `<script>var v${i}</script>`).join("");

const refused = (html: string) => !motionOk(html);

describe("the mark", () => {
  it("a second mark in the first 1,000 characters is refused, however it is written", () => {
    expect(refused(page())).toBe(false);
    for (const second of [
      MARK,
      '<meta name="motion" content="5">',
      "<META NAME='motion' content=5>",
      "<meta name=motion content=5>",
      '<meta content="5" name="motion">',
      '<meta content="5" name="motion"/>',
      `<!-- ${MARK} -->`,
      `<!-- it's <b title="--> ${MARK}`,
      '<meta data-label="A > B" name="motion" content="5">',
      `<div title="A > B">${MARK}</div>`,
    ])
      expect([second, refused(page(second))]).toEqual([second, true]);
    // Past those characters it is only text.
    expect(refused(page(" ".repeat(1000) + MARK))).toBe(false);
  });

  it("what is no meta named so is no mark: beside the first line, and in any other page", () => {
    for (const other of [
      '<meta name="motion-path" content="5">',
      '<meta name="description" content="motion">',
      '<meta name="description" content="예제 name=motion 설명">',
      `<meta name="description" content='예제 ${MARK} 설명'>`,
      `<p title='${MARK}'>값</p>`,
      `<script>const a = '${MARK}';</script>`,
      `<metadata name="motion"></metadata>`,
    ])
      expect([other, refused(page(other)), refused(`<!doctype html>${other}`)]).toEqual([
        other,
        false,
        false,
      ]);
  });

  it("not as the first line, other lengths, no drawing line or two: refused", () => {
    const at = (content: string) => page().replace("10", content);
    for (const [html, bad] of [
      [at("3"), false],
      [at("30"), false],
      [at("2"), true],
      [at("31"), true],
      [at("3.5"), true],
      [at("03"), true],
      [`<!doctype html><html><head>${MARK}</head><body>${DRAW}</body></html>`, true],
      [`<!doctype html><!-- ${MARK} --><body>${DRAW}</body>`, true],
      [page("", ""), true],
      [page("", DRAW + DRAW), true],
      ["<!doctype html><p>hi</p>", false],
    ] as const)
      expect([html, refused(html)]).toEqual([html, bad]);
    for (const n of [3, 30]) expect(motionSeconds(at(String(n)))).toBe(n);
    for (const n of ["2", "31", "3.5"]) expect(motionSeconds(at(n))).toBeUndefined();
  });

  it("the space before it may be long: it begins in the first 1,000 characters, or is only text", () => {
    const at = (begins: number) =>
      page().replace(MARK, " ".repeat(begins - "<!doctype html>".length - 2) + "\r\n" + MARK);
    expect(at(999).indexOf("<meta")).toBe(999);
    for (const begins of [180, 999])
      expect([begins, motionSeconds(at(begins)), refused(at(begins))]).toEqual([begins, 10, false]);
    expect([motionSeconds(at(1000)), refused(at(1000).replace(DRAW, ""))]).toEqual([undefined, false]);
  });
});

describe("the guide", () => {
  it("its own example is stored as it is", () => {
    const example = /```html\n([^]+?)```/.exec(MOTION_GUIDE)![1]!;
    expect([motionSeconds(example), motionOk(example)]).toEqual([6, true]);
  });

  it.each([
    ["the scenes first", "say the scenes in two to four short lines"],
    ["no question", "Do not ask first"],
    [
      "the numbers",
      "- Use only the numbers the user gave, in words or in a file they attached: none from a page you read, none of your own. Invent no names or facts; what is only an example is called an example on the picture.\n",
    ],
    ["one thing at a time", "One thing to read at a time"],
    ["the end", "The last picture stays still for more than 1 second"],
    [
      "what it suits",
      "For a scene like a photograph, or a story of people, a picture or video tool suits better",
    ],
    ["what it did not see", "화면은 직접 보지 못했으니 한번 봐 주세요"],
    ["from t alone", "Everything on the picture follows from t"],
    ["one script", "One <script>, last in the body"],
  ])("%s", (_what, text) => expect(MOTION_GUIDE).toContain(text));

  it("artifact_create names it, within what the Claude runtime passes on", () => {
    expect(ARTIFACT_CREATE_TOOL.description).toContain("call motion_guide first and follow it");
    expect(ARTIFACT_CREATE_TOOL.description.length).toBeLessThanOrEqual(4096);
  });
});

/** Whether the page as the app shows it allows the script that holds `text`. */
const allows = (html: string, text: string) => {
  const { body, csp } = serveVersion("html", "t", html, { escapeBridge: true })!;
  const own = [...(body as string).matchAll(/<script>([\s\S]*?)<\/script>/g)].find((m) =>
    m[1]!.includes(text),
  )!;
  return csp[0]!.includes(crypto.createHash("sha256").update(own[1]!).digest("base64"));
};

describe("its bar", () => {
  it("a page whose bar could not move is refused; any other page is not looked at", () => {
    const fits = page("", DRAW + scripts(MAX_SCRIPT_HASHES - 3));
    const over = page("", DRAW + scripts(MAX_SCRIPT_HASHES - 2));
    const full = page("", DRAW + scripts(MAX_SCRIPT_HASHES));
    expect([fits, over, full].map((h) => allows(h, "motion-bar"))).toEqual([true, true, false]);
    expect([fits, over, full].map((h) => allows(h, "Escape"))).toEqual([true, false, false]);
    expect([fits, over, full].map(motionOk)).toEqual([true, false, false]);
    expect(motionOk(page("", DRAW + "<script>same()</script>".repeat(400)))).toBe(true);
    expect(motionOk(page("", DRAW + "<script>open("))).toBe(false);
    expect(motionOk(page("", DRAW + "<!-- open"))).toBe(false);
    expect(motionOk(`<!doctype html>${scripts(400)}`)).toBe(true);
  });

  it("a page that would take the bar in is refused; markup left open that leaves it whole is not", () => {
    const end = (more: string) => motionOk(page("", DRAW + more));
    for (const open of [
      "<textarea>",
      "<title>",
      "<noscript>",
      "<iframe>",
      "<template>",
      "<template><div>",
      '<canvas id="c">',
      "<video>",
      "<select>",
      "<details>",
      "<meter>",
      "<div><button>",
      "<p><b>글</p>",
      '<div id="motion-bar"></div>',
      "<script>a = '<!--<script>';</script>",
    ])
      expect([open, end(open)]).toEqual([open, false]);
    for (const open of ["<div>", "<p>글", "<b>글", "<table><tr><td>", "<svg><g>", "<canvas></canvas>"])
      expect([open, end(open)]).toEqual([open, true]);
  });

  it("the store: refused on making and on changing, with nothing stored; any other page as it was", () => {
    const db = createTestDb();
    const userId = crypto.randomUUID();
    db.insert(users)
      .values({
        id: userId,
        email: "a@example.com",
        name: "a",
        passwordHash: "x",
        role: "member",
        createdAt: 1,
      } as never)
      .run();
    const c = new ConversationStore(db).create(userId);
    const store = new ArtifactStore(db);
    const scope = { userId, conversationId: c.id, runId: crypto.randomUUID() };
    const code = (fn: () => unknown) => {
      try {
        fn();
        return "stored";
      } catch (e) {
        return (e as ArtifactError).code;
      }
    };
    const make = (content: string) => () => store.create(scope, { kind: "html", title: "t", content });
    const { artifact } = make(page())();
    const count = () => db.$client.prepare("SELECT count(*) n FROM artifact_versions").get();
    for (const html of [
      page(MARK),
      page("", DRAW + scripts(MAX_SCRIPT_HASHES)),
      page("", DRAW + "<textarea>"),
    ]) {
      expect(code(make(html))).toBe("artifact_bad_motion");
      expect(code(() => store.update(scope, artifact.id, { content: html }))).toBe("artifact_bad_motion");
    }
    expect(count()).toEqual({ n: 1 });
    for (const plain of [
      `<!doctype html>${scripts(300)}`,
      '<!doctype html><meta name="description" content="예제 name=motion 설명">\r\n<p>글</p>\n',
    ]) {
      const other = make(plain)().artifact;
      expect(store.readFor(scope, other.id).version.content).toBe(plain);
      expect([store.motionOf(other.id, 1), store.versionInfos(other.id)[0]!.motion]).toEqual([{}, undefined]);
    }
    // Code that is the same text is no moving picture; a copy of an earlier version is one again.
    expect(
      store.motionOf(store.create(scope, { kind: "code", title: "t", content: page() }).artifact.id, 1),
    ).toEqual({});
    store.update(scope, artifact.id, { content: "<p>글</p>" });
    store.revert(artifact.id, 1);
    expect(store.versionInfos(artifact.id).map((v) => v.motion)).toEqual([10, undefined, 10]);
    expect(store.motionOf(artifact.id, 3)).toEqual({ motion: 10 });
    const spaced = make(page().replace(MARK, " ".repeat(900) + MARK))().artifact;
    expect(store.motionOf(spaced.id, 1)).toEqual({ motion: 10 });
  });
});
