import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CSRF_HEADER,
  FileRefPart,
  Message,
  MessagePart as MessagePartSchema,
  refusesPictures,
  SharedView,
  WEB_IMAGE_LIMITS,
  type MessagePart,
  type Run,
} from "@agentlee/shared";
import {
  requestKey,
  SEARCH_GOOGLE_SKILL,
  SELFTEST_SKILL,
  WEB_IMAGE_MISSED,
  WEB_IMAGE_WHEN,
} from "@agentlee/mcp-tools/skills";
import { WEB_IMAGE_ATTACH_TOOL } from "@agentlee/mcp-tools/web";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime, releaseGate, typedText, type FakeStep } from "../src/runtime/fake.js";
import {
  CITATION_SCENARIOS,
  fixtureImages,
  fixtureWebWorker,
  IMAGE_PAGE,
  IMAGE_QUESTION,
  SHAPE_PAGES,
} from "../src/runtime/fake-citations.js";
import { FIXTURE_PICTURES } from "../src/runtime/fixture-pictures.js";
import { missingUnits } from "../src/citations/checker.js";
import { speechTools } from "../src/media/speech-audio.js";
import { KNOWN_PLACEHOLDER, knownSecrets, scrubKnown, scrubKnownDeep } from "../src/secrets/known.js";
import { WEB_CODES as LOGGABLE_WEB_CODES } from "../src/observability/policy.js";
import { WEB_CODES, WebService } from "../src/web/service.js";
import { SourceStore } from "../src/web/sources.js";
import {
  checkOutput,
  checkSource,
  decodeImageOptions,
  fixtureImageDecoder,
  isAnimated,
  noteRawImages,
  sandboxedImageDecoder,
  shapeImageResults,
  solidPng,
  WEB_IMAGE_CHECKS,
  type ImageDecoder,
} from "../src/web/images.js";
import { partNames } from "./helpers/answer-parts.js";
import { createFamily } from "./helpers/permission-matrix.js";
import { startWebFixture, type WebFixture } from "./helpers/web-fixture.js";
import {
  decodeAttribute,
  extractHtml,
  fetchImage,
  pageImage,
  pageImages,
  run as runWorker,
  wireRequest,
} from "../../../packages/mcp-tools/web/worker.mjs";

/**
 * 답변 안 출처 이미지 (#307): a page's representative picture (or an image search result) fetched by the server,
 * checked, re-encoded and stored as a file of the conversation; the answer places it with its own marker. Synthetic
 * pictures and pages only (the web fixture: a loopback "internet" behind the real egress proxy) — no network.
 */

const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "web-images-"));
  closers.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

/** A PNG chunk. */
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}
/** `png` with a chunk inserted right after IHDR. */
function withChunk(png: Buffer, type: string, data: Buffer): Buffer {
  const ihdrEnd = 8 + 12 + 13;
  return Buffer.concat([png.subarray(0, ihdrEnd), chunk(type, data), png.subarray(ihdrEnd)]);
}

/**
 * The rule table of docs/ops.md §17.4 (#328, replan RZ5): the 11 refusals, and the 17 sentences that refuse nothing —
 * the 14 that used to be the only requests (#307), two that used not to be (talking about pictures, no picture word)
 * and a question with no picture word.
 */
const REFUSALS = [
  "사진 없이 설명해 줘",
  "사진 첨부하지 마세요",
  "사진을 포함하지 말아 줘",
  "이미지 빼고 요약해 줘",
  "사진은 필요 없어",
  "그림 넣지 마",
  "사진은 안 넣어도 돼",
  "without images please",
  "no pictures",
  "don't show any photos",
  "do not include images",
];
const NOT_REFUSALS = [
  "사진 보여줘",
  "사진 2장 보여줘",
  "사진 두 장 보여줘",
  "사진 몇 장 찾아 줘",
  "제주 사진 3장만 보여줘",
  "에펠탑 사진 좀 보여줘",
  "사진도 같이 넣어 줘",
  "사진이 있으면 보여줘",
  "이미지 있어?",
  "그림으로 보여줘",
  "show me a photo",
  "find two images of Seoul",
  "pictures of Jeju please",
  "explain with images",
  "날씨 알려줘",
  "이미지 파일 형식의 차이만 설명해 줘",
  "에펠탑은 어떻게 생겼어?",
];

// ---------------------------------------------------------------------------------------------------- the worker

describe("worker: a page's representative picture (#307)", () => {
  const base = new URL("https://news.test/a/b.html");
  it("og:image:secure_url first, then og:image, then twitter:image; relative to the page; its description", () => {
    const html = (head: string) => `<html><head>${head}</head><body><p>본문</p></body></html>`;
    expect(
      pageImage(
        html(
          `<meta property="og:image" content="/x.png"><meta property="og:image:secure_url" content="https://cdn.test/s.png"><meta property="og:image:alt" content="산 &amp; 바다">`,
        ),
        base,
      ),
    ).toEqual({ url: "https://cdn.test/s.png", raw: "https://cdn.test/s.png" });
    expect(pageImage(html(`<meta property="og:image" content="../img/p.jpg">`), base)).toEqual({
      url: "https://news.test/img/p.jpg",
      raw: "../img/p.jpg",
    });
    expect(pageImage(html(`<meta name="twitter:image" content="https://t.test/t.webp">`), base)).toEqual({
      url: "https://t.test/t.webp",
      raw: "https://t.test/t.webp",
    });
    // Not http(s), with credentials, or nothing: none.
    expect(pageImage(html(`<meta property="og:image" content="javascript:alert(1)">`), base)).toBeUndefined();
    expect(
      pageImage(html(`<meta property="og:image" content="data:image/png;base64,AAAA">`), base),
    ).toBeUndefined();
    expect(
      pageImage(html(`<meta property="og:image" content="https://u:p@x.test/a.png">`), base),
    ).toBeUndefined();
    expect(
      pageImage(html(`<meta property="og:image" content="https://x.test/${"a".repeat(2100)}.png">`), base),
    ).toBeUndefined();
    expect(pageImage(html(""), base)).toBeUndefined();
    // extractHtml hands the candidates on, in order.
    expect(extractHtml(html(`<meta property="og:image" content="/x.png">`), base).images).toEqual([
      { url: "https://news.test/x.png", raw: "/x.png" },
    ]);
    // A page that repeats og:image with an unusable first one: the next usable one; then the Twitter fallback.
    expect(
      pageImages(
        html(
          `<meta property="og:image" content="javascript:x"><meta property="og:image" content="/second.png"><meta name="twitter:image" content="/tw.png"><meta property="og:image" content="/second.png">`,
        ),
        base,
      ).map((i) => i.url),
    ).toEqual(["https://news.test/second.png", "https://news.test/tw.png"]);
  });
});

describe("worker: fetching one picture (#307) through the real egress proxy", () => {
  let fx: WebFixture;
  afterEach(() => expect(fx.leaks).toEqual([]));
  const get = (url: string) =>
    runWorker({ op: "image", url, redirect: "manual" }, { proxy: fx.proxy.url }) as Promise<
      Record<string, unknown>
    >;

  it("a PNG by its type and signature; a mismatch, another type or too many bytes are refused", async () => {
    fx = await startWebFixture();
    closers.push(() => fx.close());
    const png = solidPng(120, 80, [1, 2, 3]);
    fx.routes.set("/p.png", { headers: { "content-type": "image/png" }, body: png });
    fx.routes.set("/octet", { headers: { "content-type": "application/octet-stream" }, body: png });
    fx.routes.set("/liar.jpg", { headers: { "content-type": "image/jpeg" }, body: png });
    fx.routes.set("/svg", { headers: { "content-type": "image/svg+xml" }, body: "<svg/>" });
    fx.routes.set("/html", { headers: { "content-type": "text/html" }, body: "<p>x</p>" });
    fx.routes.set("/huge.png", {
      headers: { "content-type": "image/png" },
      body: Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024)]),
    });
    const ok = await get("http://public.test/p.png");
    expect(ok).toMatchObject({ ok: true, kind: "png", finalUrl: "http://public.test/p.png" });
    expect(Buffer.from(String(ok.image), "base64").equals(png)).toBe(true);
    expect(fx.seen.get("/p.png")?.accept).toMatch(/^image\/png/);
    expect(await get("http://public.test/octet")).toMatchObject({ ok: true, kind: "png" });
    expect(await get("http://public.test/liar.jpg")).toEqual({ ok: false, code: "web_bad_content" });
    expect(await get("http://public.test/svg")).toEqual({ ok: false, code: "web_unsupported_type" });
    expect(await get("http://public.test/html")).toEqual({ ok: false, code: "web_unsupported_type" });
    expect(await get("http://public.test/huge.png")).toEqual({ ok: false, code: "web_too_large" });
    // A redirect is handed back (the server checks the next hop), never followed here.
    fx.redirects.set("/moved.png", "http://private.test/secret.png");
    expect(await get("http://public.test/moved.png")).toEqual({
      ok: true,
      redirect: "http://private.test/secret.png",
      // As the site wrote it: the server checks it with the resolved target.
      rawRedirect: "http://private.test/secret.png",
    });
    // A private name: the proxy refuses it.
    expect(
      await fetchImage("http://private.test/x.png", { proxy: fx.proxy.url, manual: true }).catch(
        (e) => e.code,
      ),
    ).toBe("web_blocked");
  });
});

// ---------------------------------------------------------------------------------------------------- the checks

describe("checks of a fetched picture (#307)", () => {
  it("sound, still, a size we show; metadata dropped", () => {
    const png = solidPng(200, 100, [10, 20, 30]);
    const tagged = withChunk(png, "tEXt", Buffer.from("Comment\0SECRET-METADATA-307"));
    const ok = checkSource(tagged, "png");
    expect(ok).toMatchObject({ ok: true, kind: "png", width: 200, height: 100 });
    expect(ok.ok && ok.bytes.includes("SECRET-METADATA-307")).toBe(false);
    // Animated (APNG), too small, too long, not what the worker said, truncated.
    expect(isAnimated(withChunk(png, "acTL", Buffer.alloc(8)), "png")).toBe(true);
    expect(checkSource(withChunk(png, "acTL", Buffer.alloc(8)), "png")).toEqual({
      ok: false,
      code: "web_unsupported_type",
    });
    expect(checkSource(solidPng(1, 1, [0, 0, 0]), "png")).toEqual({ ok: false, code: "web_bad_content" });
    expect(checkSource(solidPng(900, 100, [0, 0, 0]), "png")).toEqual({ ok: false, code: "web_bad_content" });
    expect(checkSource(png, "jpg")).toEqual({ ok: false, code: "web_bad_content" });
    expect(checkSource(png.subarray(0, png.length - 20), "png")).toEqual({
      ok: false,
      code: "web_bad_content",
    });
    expect(checkSource(Buffer.alloc(WEB_IMAGE_CHECKS.maxBytes + 1), "png")).toEqual({
      ok: false,
      code: "web_too_large",
    });
    // A header claiming a huge canvas (a decompression bomb): refused before any decode.
    const bomb = Buffer.from(png);
    bomb.writeUInt32BE(8000, 16);
    bomb.writeUInt32BE(8000, 20);
    expect(checkSource(bomb, "png")).toEqual({ ok: false, code: "web_bad_content" });
    // The decoder's output: at most 1600 px a side.
    expect(checkOutput(solidPng(1700, 900, [0, 0, 0]), "png")).toEqual({
      ok: false,
      code: "web_bad_content",
    });
    expect(checkOutput(solidPng(1600, 900, [0, 0, 0]), "png")).toMatchObject({ ok: true });
  });

  it("#332: the readiness check's PNG keeps its bytes (paintedPng); the e2e's coloured pictures are sound stored sizes", () => {
    const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
    // Pinned before `solidPng` became `paintedPng` with one colour: the decoder's readiness input is unchanged.
    expect(sha(solidPng(64, 48, [40, 120, 200]))).toBe(
      "7d35df7e568a7e9d984ea79e34802900915427bebb7baaefcb924070d8efb030",
    );
    expect(sha(solidPng(320, 200, [70, 140, 90]))).toBe(
      "f82bdfe5d55d15e271ab02eef29d94957e336aa5a8051d124a3313718925122f",
    );
    expect(sha(solidPng(3, 2, [1, 2, 3]))).toBe(
      "af69f659d6aff8fc321109f3652203c69f91bedf2561e0d10f26bb665554c224",
    );
    // The FakeRuntime's pictures (e2e): what the server would store, at their sizes, each page its own.
    const pictured = [
      [IMAGE_PAGE, FIXTURE_PICTURES.seongsan],
      [SHAPE_PAGES[0]!, FIXTURE_PICTURES.tall],
      [SHAPE_PAGES[1]!, FIXTURE_PICTURES.narrow],
      [SHAPE_PAGES[2]!, FIXTURE_PICTURES.wide],
    ] as const;
    expect(fixtureImages().size).toBe(pictured.length);
    for (const [page, p] of pictured) {
      const png = fixtureImages().get(page.image!.url)!;
      expect(checkOutput(png, "png"), page.url).toMatchObject({ ok: true, width: p.width, height: p.height });
    }
  });

  it("the decode runs sandboxed: no network, its own folders only, time, memory and output limits", () => {
    const o = decodeImageOptions(
      { exe: "/opt/x/ffmpeg", trusted: ["/opt/x"] },
      { input: "/d/w/in/in.png", output: "/d/w/out/out.png", out: "png" },
    );
    expect(o.network).toBe("none");
    expect(o.read).toEqual(["/d/w/in"]);
    expect(o.write).toEqual(["/d/w/out"]);
    expect(o.timeoutMs).toBe(WEB_IMAGE_CHECKS.decodeTimeoutMs);
    expect(o.maxRssBytes).toBe(WEB_IMAGE_CHECKS.decodeRssBytes);
    expect(o.args).toEqual(expect.arrayContaining(["-xerror", "-frames:v", "1", "-fs", "-map_metadata"]));
    expect(o.args.join(" ")).toContain("min(1600,iw)");
  });

  it("search-google image results: an allow-list of fields, handles only, no link that is the picture itself", () => {
    const output = {
      images: [
        {
          title: "산 <b>사진</b>",
          imageUrl: "https://img.test/a.jpg",
          thumbnailUrl: "https://encrypted-tbn0.gstatic.com/x",
          link: "https://page.test/a",
          source: "page.test",
          googleUrl: "https://www.google.com/imgres?x",
          extra: "https://img.test/other.jpg",
        },
        // The link is the picture itself (or its thumbnail): not a page — never a source, never shown.
        { title: "같은 주소", imageUrl: "https://img.test/b.jpg", link: "https://img.test/b.jpg" },
        {
          title: "썸네일",
          imageUrl: "https://img.test/c.jpg",
          thumbnailUrl: "https://t.test/c",
          link: "https://t.test/c",
        },
        { title: "주소 없음", link: "https://page.test/d" },
        // No title: never a source, so no handle either.
        { imageUrl: "https://img.test/e.jpg", link: "https://page.test/e" },
      ],
    };
    // Image results are never registered by the skill's own hits: the server judges and registers them itself.
    expect(SEARCH_GOOGLE_SKILL.searchHits!(output)).toEqual([]);
    const hits = SEARCH_GOOGLE_SKILL.imageHits!(output);
    expect(hits.map((h) => h.imageUrl)).toEqual(["https://img.test/a.jpg", "https://img.test/e.jpg"]);
    const shaped = shapeImageResults(hits, (h) =>
      h.imageUrl.endsWith("a.jpg") ? { handle: "w1", domain: "page.test" } : undefined,
    );
    // Only what the server decided: the handle, the position, the page's host, the size. Nothing the provider wrote.
    expect(shaped).toEqual([{ imageHandle: "w1", domain: "page.test" }]);
    const text = JSON.stringify(shaped);
    for (const gone of ["img.test", "gstatic", "t.test", "google.com", "other.jpg", "산", "page.test/a"])
      expect(text).not.toContain(gone);
    expect(z.safeParse(SEARCH_GOOGLE_SKILL.input.type!, "images").success).toBe(true);
    expect(SEARCH_GOOGLE_SKILL.args({ query: "q", type: "images" })).toContain("--type=images");
  });

  // The rule table of docs/ops.md §17.4 (#328, replan RZ5): every example here must hold.
  it("refusing pictures: the rule table — 11 refusals; asking, talking about pictures or no picture word refuse nothing", () => {
    for (const t of REFUSALS) expect(refusesPictures(t), t).toBe(true);
    for (const t of NOT_REFUSALS) expect(refusesPictures(t), t).toBe(false);
    expect(REFUSALS).toHaveLength(11);
    expect(NOT_REFUSALS).toHaveLength(17);
    // The FakeRuntime's question (e2e, C6) has no picture word and refuses nothing.
    expect(IMAGE_QUESTION).not.toMatch(/사진|이미지|그림|짤|image|picture|photo|pic/i);
    expect(refusesPictures(IMAGE_QUESTION)).toBe(false);
  });

  it("log codes: the web tools' codes are the loggable ones", () => {
    expect([...WEB_CODES].sort()).toEqual([...LOGGABLE_WEB_CODES].sort());
  });
});

// ---------------------------------------------------------------------------------------------------- the app

const LOCAL = { host: "localhost:3000" };
const WRITE = { ...LOCAL, origin: "http://localhost:3000", [CSRF_HEADER]: "1" };

/** Turns registered by name (`/named <key>`): the user's message is only that (no picture words in it). */
const NAMED = new Map<string, FakeStep[]>();
/**
 * Turns registered by the user's exact text (#328, `said`): the message is the sentence itself — no command, no
 * script text — so the server's turn rule judges exactly that sentence.
 */
const SAID = new Map<string, FakeStep[]>();
const said = (text: string, steps: FakeStep[]) => {
  SAID.set(text, steps);
  closers.push(() => SAID.delete(text));
};

/** `/steps <json>`: a turn of real tool calls and texts, as written. */
const script = (input: { text: string }): FakeStep[] => {
  const t = typedText(input.text).trim();
  const exact = SAID.get(t);
  if (exact) return exact;
  if (t.startsWith("/named ")) return NAMED.get(t.slice(7)) ?? [{ text: "없음" }];
  if (t.startsWith("/steps ")) return JSON.parse(t.slice(7).split("\n")[0]!) as FakeStep[];
  if (t.startsWith("/cite image")) {
    const sc = CITATION_SCENARIOS.image;
    return [...sc.calls.map((c) => ({ call: c.tool, input: c.input })), { text: sc.answer }];
  }
  return [{ text: `답: ${t}` }];
};

async function start(
  o: {
    decoder?: () => ImageDecoder | undefined;
    fixture?: WebFixture;
    /** search-google (#307 image search): a stand-in for the skill's process (its Serper JSON), recording calls. */
    serper?: (input: Record<string, unknown>) => unknown;
    /** The picture decoder's clock (#328 review r2: its cached lookup expiring). Default `Date.now`. */
    clock?: () => number;
  } = {},
) {
  const db = createTestDb();
  const runtimes = new RuntimeRegistry();
  runtimes.register(new FakeRuntime({ script, runTools: true }));
  const stub = {
    endpoint: async () => ({ port: 9, url: "http://127.0.0.1:9", close: async () => {} }),
    close: async () => {},
  };
  const fx = o.fixture;
  const app = await buildApp(
    loadConfig({
      NODE_ENV: "test",
      DATA_DIR: path.join(tmp(), "data"),
      MASTER_KEY_PATH: path.join(tmp(), "k"),
    }),
    {
      db,
      logger: false,
      runtimes,
      runs: { flushMs: 0 },
      web: fx
        ? {
            // Pages from the fixture list or the fake internet; pictures from the fake internet (the fixture
            // worker answers only its own registered pictures).
            worker: (job, p) =>
              job.op === "image" ? fx.worker(job, p) : fixtureWebWorker(fx.worker)(job, p),
            fetchProxy: { endpoint: async () => fx.proxy, close: async () => {} } as never,
            providers: ["duckduckgo"],
          }
        : { worker: fixtureWebWorker(), fetchProxy: stub as never, providers: ["duckduckgo"] },
      mcp: o.serper
        ? {
            skills: [
              SELFTEST_SKILL,
              { ...SEARCH_GOOGLE_SKILL, dir: "/nonexistent", entry: "/nonexistent/serper_search.py" },
            ],
            python: { exe: "/opt/py/bin/python3.12", root: "/opt/py" },
            secrets: { SERPER_API_KEY: "synthetic-serper-key-307-000000" },
            // As the executor finishes a skill's output: masked, the image results judged on the raw text.
            runSkill: async (_s, input) => {
              const stdout = JSON.stringify(o.serper!(input));
              const output = scrubKnownDeep(JSON.parse(stdout) as object);
              noteRawImages(output, stdout, []);
              return { ok: true, output };
            },
            egress: () => stub,
          }
        : { skills: [SELFTEST_SKILL], egress: () => stub },
      webImageDecoder: o.decoder ?? (() => fixtureImageDecoder()),
      ...(o.clock ? { webImagesNow: o.clock } : {}),
    },
  );
  closers.push(() => app.close());
  /**
   * Tokens issued for runs the run manager never ends (#330 review r2) — a tool list's, a deep-research step's: each is
   * a known secret of this process until revoked, so they are revoked at the end (and a test can check that).
   */
  const virtual: { runId: string; token: string }[] = [];
  const issueVirtual = (scope: {
    userId: string;
    conversationId: string;
    runId: string;
    skills?: readonly string[];
  }) => {
    const token = app.runs!.mcpTokens.issue(scope);
    virtual.push({ runId: scope.runId, token });
    return token;
  };
  /** Revokes them; how many are left afterwards — still valid, or still masked as a known secret. */
  const revokeVirtual = () => {
    for (const v of virtual) app.runs!.mcpTokens.revokeRun(v.runId);
    const left = virtual.filter(
      (v) =>
        app.runs!.mcpTokens.verify(v.token) !== undefined ||
        app.runs!.mcpTokens.hasRun(v.runId) ||
        scrubKnown(v.token) !== v.token,
    ).length;
    virtual.length = 0;
    return left;
  };
  closers.push(() => void revokeVirtual());
  // The decoder's check first: the tool is offered once it succeeded.
  await app.mcp!.webImages?.warm();
  const f = await createFamily(app);
  const api = (cookie: string, method: "POST" | "GET", url: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      headers: {
        ...(method === "GET" ? LOCAL : WRITE),
        cookie,
        ...(payload === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const post = async (conversationId: string, text: string, cookie = f.cookies.owner) => {
    const res = await api(cookie, "POST", `/api/conversations/${conversationId}/messages`, { text });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { run: Run }).run.id;
  };
  const send = async (conversationId: string, text: string, cookie = f.cookies.owner) =>
    wait(await post(conversationId, text, cookie));
  const wait = async (id: string) => {
    for (let i = 0; i < 1000; i++) {
      const r = app.runs!.get(id)!;
      if (r.endedAt !== null) {
        const parts = app.conversations!.messageById(r.assistantMessageId)!.parts as MessagePart[];
        const outputs = parts.flatMap((p) =>
          p.type === "tool_result" ? [p.output as Record<string, unknown>] : [],
        );
        return { run: r, parts, outputs };
      }
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error("run did not end");
  };
  /**
   * A turn of these steps; `ask`: its message also asks for pictures, on a line of its own (#307 확정 2 needed it;
   * since #328 only a refusal matters — kept so these tests hold for a turn that asks, too).
   */
  const steps = (s: FakeStep[], ask = true) => `/steps ${JSON.stringify(s)}${ask ? "\n사진 보여줘" : ""}`;
  /**
   * One tool call to our MCP server with a fresh token of this scope (a run's, or narrower: `skills`, as a scheduled
   * run's token carries): the exact text the model would get.
   */
  const raw = async (
    scope: { userId: string; conversationId: string; runId: string; skills?: readonly string[] },
    name: string,
    args: unknown,
  ) => {
    const { url } = await app.mcp!.endpoint();
    const token = app.runs!.mcpTokens.issue(scope);
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const j = (await res.json()) as { result?: { content?: { text?: string }[] } };
    return j.result?.content?.[0]?.text ?? JSON.stringify(j);
  };
  /**
   * The tools our MCP server registers for a fresh token of this scope (a virtual run's: revoked at the end): name →
   * the description the model is shown.
   */
  const listed = async (scope: {
    userId: string;
    conversationId: string;
    runId: string;
    skills?: readonly string[];
  }) => {
    const { url } = await app.mcp!.endpoint();
    const token = issueVirtual(scope);
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const j = (await res.json()) as { result?: { tools?: { name: string; description?: string }[] } };
    return new Map((j.result?.tools ?? []).map((x) => [x.name, x.description ?? ""]));
  };
  return { app, db, f, api, send, post, wait, steps, raw, listed, issueVirtual, revokeVirtual };
}

const figuresOf = (parts: MessagePart[]) =>
  parts.flatMap((p) => (p.type === "file_ref" && p.figure ? [p] : []));

describe("web_image_attach in a run (#307)", () => {
  it("a page's picture: handle only, stored as a re-encoded file with its mark, placed by its marker", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(c.id, "/cite image 사진 보여줘");
    expect(r.run.status).toBe("done");
    const [fetched, attached] = r.outputs as [Record<string, unknown>, Record<string, unknown>];
    // The model got a handle, never the picture's address; the description is inside the external block.
    expect(fetched.imageHandle).toBe("w1");
    expect(JSON.stringify(fetched)).not.toContain("/img/seongsan.png");
    // Only the handle: no description of the picture (the page's words could spell its address).
    expect(String(fetched.content)).not.toContain("바다 위로 솟은 성산일출봉");
    expect(String(fetched.content)).not.toContain("image w1");
    expect(attached).toMatchObject({ figure: 1, marker: "[그림 1]", width: 320, height: 200 });
    // The answer's file_ref carries the figure (from the server's record), the marker is not "uncited".
    const [ref] = figuresOf(r.parts);
    expect(FileRefPart.parse(ref)).toEqual(ref);
    expect(ref!.figure).toEqual({
      n: 1,
      caption: "성산일출봉 전경",
      site: "fixture.agentlee.test",
      pageUrl: IMAGE_PAGE.url,
      width: 320,
      height: 200,
    });
    const note = r.parts.find((p) => p.type === "citation_note");
    const text = r.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
    expect(
      note && note.type === "citation_note" && note.missing.map((m) => text.slice(m.start, m.end)),
    ).toEqual(["사진처럼 바다 쪽으로 솟아 있어요."]);
    // The stored copy: the owner gets it inline, same origin, as an image; its row has the web mark.
    const row = t.db.$client.prepare("SELECT * FROM web_images WHERE file_id = ?").get(ref!.fileId) as Record<
      string,
      unknown
    >;
    expect(row).toMatchObject({ figure: 1, page_url: IMAGE_PAGE.url, site: "fixture.agentlee.test" });
    const img = await t.api(t.f.cookies.owner, "GET", `/api/files/${ref!.fileId}/content?inline=1`);
    expect(img.statusCode).toBe(200);
    expect(img.headers["content-type"]).toBe("image/png");
    expect(String(img.headers["content-disposition"])).toMatch(/^inline/);
    // A stranger: refused.
    expect(
      (await t.api(t.f.cookies.stranger, "GET", `/api/files/${ref!.fileId}/content?inline=1`)).statusCode,
    ).toBe(403);
  });

  it("limits: the same handle twice is one picture; 3 per answer; unknown handles; not offered to youth", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const fetch = { call: "web_fetch", input: { url: IMAGE_PAGE.url } };
    const attach = (image: string, caption = "그림") => ({
      call: "web_image_attach",
      input: { image, caption },
    });
    const r = await t.send(
      c.id,
      t.steps([
        fetch,
        attach("$0.imageHandle"),
        attach("$0.imageHandle"),
        attach("w9"),
        { text: "[그림 1]" },
      ]),
    );
    expect(r.outputs[1]).toMatchObject({ figure: 1 });
    expect(r.outputs[2]).toMatchObject({ figure: 1 });
    expect(r.outputs[3]).toMatchObject({ error: "web_image_none" });
    expect(figuresOf(r.parts)).toHaveLength(1);
    // A run's handles are its own: a later run cannot use w1 without reading the page again.
    const later = await t.send(c.id, t.steps([attach("w1"), { text: "끝" }]));
    expect(later.outputs[0]).toMatchObject({ error: "web_image_none" });
    // Offered only to an active adult account, never with a skill scope.
    expect(t.app.mcp!.toolNamesFor(t.f.users.owner.id)).toContain(WEB_IMAGE_ATTACH_TOOL.name);
    expect(t.app.mcp!.toolNamesFor(t.f.users.owner.id, ["search-google"])).not.toContain(
      WEB_IMAGE_ATTACH_TOOL.name,
    );
    t.app.users!.setYouth(t.f.users.owner.id, true);
    expect(t.app.mcp!.toolNamesFor(t.f.users.owner.id)).not.toContain(WEB_IMAGE_ATTACH_TOOL.name);
    // A youth account's page reads keep no candidates either.
    const y = await t.send(c.id, t.steps([fetch, { text: "끝" }]));
    expect(y.outputs[0]).not.toHaveProperty("imageHandle");
  });

  it("without a decoder the tool is not offered and no handle is given", async () => {
    const t = await start({ decoder: () => undefined });
    expect(t.app.mcp!.toolNamesFor(t.f.users.owner.id)).not.toContain(WEB_IMAGE_ATTACH_TOOL.name);
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(
      c.id,
      t.steps([{ call: "web_fetch", input: { url: IMAGE_PAGE.url } }, { text: "끝" }]),
    );
    expect(r.outputs[0]).not.toHaveProperty("imageHandle");
    expect(t.db.$client.prepare("SELECT count(*) AS n FROM web_images").get()).toEqual({ n: 0 });
  });

  it("a decoder that fails its check: the tool is withdrawn, the answer goes on, nothing is stored", async () => {
    const broken: ImageDecoder = {
      reencode: async () => ({ ok: false, code: "web_image_unavailable" }),
      ready: async () => false,
    };
    const t = await start({ decoder: () => broken });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(
      c.id,
      t.steps([
        { call: "web_fetch", input: { url: IMAGE_PAGE.url } },
        { call: "web_image_attach", input: { image: "$0.imageHandle", caption: "x" } },
        { text: "글만 있어요." },
      ]),
    );
    expect(r.run.status).toBe("done");
    // Withdrawn from the tool list as soon as its check failed (or refused at the call if it was still listed).
    expect(String(r.outputs[1]!.error)).toMatch(/web_image_unavailable|web_image_attach not found/);
    expect(figuresOf(r.parts)).toHaveLength(0);
    expect(t.app.mcp!.toolNamesFor(t.f.users.owner.id)).not.toContain(WEB_IMAGE_ATTACH_TOOL.name);
  });
});

describe("web pictures through the real egress proxy (#307): every refusal before a request", () => {
  const PAGE = (img: string) =>
    `<!doctype html><html><head><meta charset="utf-8"><title>사진 있는 글</title><meta property="og:image" content="${img}"></head><body><article><p>${"산은 높고 물은 깊다. ".repeat(20)}</p></article></body></html>`;

  async function withFixture() {
    const fx = await startWebFixture();
    closers.push(() => fx.close());
    const t = await start({ fixture: fx });
    const page = (p: string, img: string) =>
      fx.routes.set(p, { headers: { "content-type": "text/html; charset=utf-8" }, body: PAGE(img) });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const tryPage = (p: string) =>
      t.send(
        c.id,
        t.steps([
          { call: "web_fetch", input: { url: `http://public.test${p}` } },
          { call: "web_image_attach", input: { image: "$0.imageHandle", caption: "그림" } },
          { text: "[그림 1]" },
        ]),
      );
    return { fx, t, page, tryPage };
  }

  it("a public picture is fetched, re-encoded and stored; the browser-facing copy is ours", async () => {
    const { fx, page, tryPage } = await withFixture();
    page("/ok.html", "/pic.png");
    fx.routes.set("/pic.png", {
      headers: { "content-type": "image/png" },
      body: solidPng(300, 200, [9, 9, 9]),
    });
    const r = await tryPage("/ok.html");
    expect(r.outputs[1]).toMatchObject({ figure: 1, site: "public.test" });
    expect(figuresOf(r.parts)[0]!.figure).toMatchObject({
      pageUrl: "http://public.test/ok.html",
      site: "public.test",
    });
    expect(fx.leaks).toEqual([]);
  });

  it("an address literal of this machine is never kept; a private name and a redirect to one are refused", async () => {
    const { fx, page, tryPage } = await withFixture();
    page("/literal.html", "http://127.0.0.1:3000/api/conversations");
    const a = await tryPage("/literal.html");
    expect(a.outputs[0]).not.toHaveProperty("imageHandle");
    page("/private.html", "http://private.test/x.png");
    const b = await tryPage("/private.html");
    expect(b.outputs[1]).toMatchObject({ error: "web_blocked" });
    page("/redirect.html", "/moved.png");
    fx.redirects.set("/moved.png", "http://10.0.0.5/admin.png");
    const c = await tryPage("/redirect.html");
    expect(c.outputs[1]).toMatchObject({ error: "web_blocked" });
    // DNS rebinding: the name's next answer is loopback — the proxy refuses the picture's request.
    page("/rebind.html", "http://rebind.test/pic.png");
    fx.lookups.set("rebind.test", 1);
    const d = await tryPage("/rebind.html");
    expect(d.outputs[0]).toHaveProperty("imageHandle", "w1");
    expect(d.outputs[1]).toMatchObject({ error: "web_blocked" });
    expect(fx.leaks).toEqual([]);
    expect(fx.seen.has("/admin.png")).toBe(false);
  });

  it("a picture address carrying a known secret is never requested (also when the secret is registered later)", async () => {
    const { fx, page, tryPage, t } = await withFixture();
    const secret = "sk-SYNTHETIC0000webimage0000secret307";
    knownSecrets.add(secret, { fresh: true });
    page("/sec.html", `/pic.png?k=${secret}`);
    fx.routes.set("/pic.png", {
      headers: { "content-type": "image/png" },
      body: solidPng(100, 100, [1, 1, 1]),
    });
    const r = await tryPage("/sec.html");
    expect(r.outputs[0]).not.toHaveProperty("imageHandle");
    expect(fx.seen.has("/pic.png")).toBe(false);
    // Registered after the candidate was taken (the run waits between its read and its attach): refused at the
    // attach — shown as web_blocked — and nothing requested.
    const later = "Zq81LaterRegistered307xv";
    page("/later.html", `/later.png?k=${later}`);
    fx.routes.set("/later.png", {
      headers: { "content-type": "image/png" },
      body: solidPng(100, 100, [1, 1, 1]),
    });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const id = await t.post(
      c.id,
      t.steps([
        { call: "web_fetch", input: { url: "http://public.test/later.html" } },
        { gate: "web-images-later" },
        { call: "web_image_attach", input: { image: "$0.imageHandle", caption: "그림" } },
        { text: "끝" },
      ]),
    );
    for (let i = 0; i < 500 && !fx.seen.has("/later.html"); i++)
      await new Promise((res) => setTimeout(res, 10));
    await new Promise((res) => setTimeout(res, 50));
    knownSecrets.add(later, { fresh: true });
    releaseGate("web-images-later");
    const r2 = await t.wait(id);
    expect(r2.outputs[0]).toHaveProperty("imageHandle", "w1");
    expect(r2.outputs[1]).toMatchObject({ error: "web_blocked" });
    expect(fx.seen.has("/later.png")).toBe(false);
    expect(fx.leaks).toEqual([]);
  });

  it("not a picture, or a broken one: refused, nothing stored", async () => {
    const { fx, page, tryPage, t } = await withFixture();
    page("/html.html", "/not-image");
    fx.routes.set("/not-image", { headers: { "content-type": "text/html" }, body: "<p>x</p>" });
    expect((await tryPage("/html.html")).outputs[1]).toMatchObject({ error: "web_unsupported_type" });
    page("/tiny.html", "/tiny.png");
    fx.routes.set("/tiny.png", { headers: { "content-type": "image/png" }, body: solidPng(2, 2, [0, 0, 0]) });
    expect((await tryPage("/tiny.html")).outputs[1]).toMatchObject({ error: "web_bad_content" });
    expect(t.db.$client.prepare("SELECT count(*) AS n FROM web_images").get()).toEqual({ n: 0 });
  });
});

// ---------------------------------------------------------------------------------------------------- sharing

describe("shared answers with web pictures (#307 확정 3·4)", () => {
  it("an adult viewer sees the picture; a youth viewer gets caption and link only; forks keep or drop the mark", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(c.id, "/cite image 사진 보여줘");
    const ref = figuresOf(r.parts)[0]!;
    t.app.sharing!.store.create({
      ownerId: t.f.users.owner.id,
      itemKind: "conversation",
      itemId: c.id,
      conversationId: c.id,
      target: { audience: "family" },
      mode: "live",
      boundaryMessageId: null,
      snapshot: [],
    });
    const share = t.app.sharing!.store.activeInConversation(c.id)[0]!;
    const content = (who: "shared" | "admin") =>
      t.api(t.f.cookies[who], "GET", `/api/files/${ref.fileId}/content?inline=1`);
    expect((await content("shared")).statusCode).toBe(200);
    // The viewer becomes a youth account: no picture, no download; the answer keeps its caption and link.
    t.app.users!.setYouth(t.f.users.shared.id, true);
    expect((await content("shared")).statusCode).toBe(403);
    expect((await t.api(t.f.cookies.shared, "GET", `/api/files/${ref.fileId}/content`)).statusCode).toBe(403);
    const view = await t.api(t.f.cookies.shared, "GET", `/api/shares/${share.id}/view`);
    expect(view.statusCode).toBe(200);
    const shown = view.json() as { messages: { parts: MessagePart[] }[]; files: { id: string }[] };
    const shownRef = shown.messages.flatMap((m) => figuresOf(m.parts))[0]!;
    expect(shownRef.figure).toMatchObject({ n: 1, withheld: true, pageUrl: IMAGE_PAGE.url });
    expect(shown.files.map((f) => f.id)).not.toContain(ref.fileId);
    // A youth fork copies no web picture.
    const yf = await t.api(t.f.cookies.shared, "POST", `/api/shares/${share.id}/fork`, {});
    expect(yf.statusCode, yf.body).toBe(201);
    const yConv = (yf.json() as { conversation: { id: string } }).conversation.id;
    expect(
      t.db.$client
        .prepare(
          "SELECT count(*) AS n FROM web_images w JOIN files f ON f.id = w.file_id WHERE f.conversation_id = ?",
        )
        .get(yConv),
    ).toEqual({ n: 0 });
    // An adult's fork keeps the mark (확정 4): the copy is a web picture too, with the same figure and source.
    const af = await t.api(t.f.cookies.admin, "POST", `/api/shares/${share.id}/fork`, {});
    expect(af.statusCode, af.body).toBe(201);
    const aConv = (af.json() as { conversation: { id: string } }).conversation.id;
    const copied = t.db.$client
      .prepare(
        "SELECT w.figure, w.page_url AS pageUrl, f.id AS fileId FROM web_images w JOIN files f ON f.id = w.file_id WHERE f.conversation_id = ?",
      )
      .get(aConv) as { figure: number; pageUrl: string; fileId: string };
    expect(copied).toMatchObject({ figure: 1, pageUrl: IMAGE_PAGE.url });
    expect(copied.fileId).not.toBe(ref.fileId);
    const forkParts = t.app
      .conversations!.messages(aConv, { limit: 100 })
      .flatMap((m) => figuresOf(m.parts as MessagePart[]));
    expect(forkParts.map((p) => [p.fileId, p.figure!.n])).toEqual([[copied.fileId, 1]]);
  });
});

// ---------------------------------------------------------------------------------------------------- citations

describe("a figure marker is not an uncited paragraph (#307)", () => {
  it("only the answer's own figure numbers; other bracket text is still checked", () => {
    const text = "주장이에요.\n\n\\[그림 1\\]\n\n[그림 2]";
    const parts: MessagePart[] = [
      { type: "text", text },
      { type: "file_ref", fileId: "f", figure: { n: 1, caption: "c", site: "s", pageUrl: "https://s/" } },
    ];
    expect(missingUnits(text, parts).map((m) => text.slice(m.start, m.end))).toEqual([
      "주장이에요.",
      "[그림 2]",
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------- review #314 r1

describe("review round 1 (#307): what the model gets, who may, and when", () => {
  const html = (head: string, body: string) =>
    `<!doctype html><html><head><meta charset="utf-8"><title>글</title>${head}</head><body><article><p>${body}</p></article></body></html>`;
  const page = (fx: WebFixture, p: string, head: string, body = "산은 높고 물은 깊다. ".repeat(20)) =>
    fx.routes.set(p, { headers: { "content-type": "text/html; charset=utf-8" }, body: html(head, body) });

  // #328 replaced "only when the user asked": a turn without a picture request is not refused.
  it("a turn with no picture word at all (#328): a handle, and the attach stores the picture", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    NAMED.set("plain-attach", [
      { call: "web_fetch", input: { url: IMAGE_PAGE.url } },
      { call: "web_image_attach", input: { image: "w1", caption: "x" } },
      { text: "[그림 1]" },
    ]);
    const r = await t.send(c.id, "/named plain-attach");
    expect(r.outputs[0]).toMatchObject({ imageHandle: "w1" });
    expect(r.outputs[1]).toMatchObject({ figure: 1, marker: "[그림 1]" });
    expect(figuresOf(r.parts)).toHaveLength(1);
  });

  it("the model's own text: page text and picture description masked before they are cut (raw MCP answer)", async () => {
    const fx = await startWebFixture();
    closers.push(() => fx.close());
    const t = await start({ fixture: fx });
    const secret = "Qx7AltSecret307value";
    knownSecrets.add(secret, { fresh: true });
    page(
      fx,
      "/alt.html",
      `<meta property="og:image" content="/pic.png"><meta property="og:image:alt" content="${"가".repeat(197)}${secret} 뒤">`,
      `${"본문이에요. ".repeat(40)} 키는 ${secret} 이에요.`,
    );
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const id = await t.post(
      c.id,
      t.steps([{ text: "사진을 찾을게요." }, { gate: "r1-raw" }, { text: "끝" }]),
    );
    for (let i = 0; i < 200 && !t.app.runs!.get(id); i++) await new Promise((r) => setTimeout(r, 10));
    const scope = { userId: t.f.users.owner.id, conversationId: c.id, runId: id };
    const text = await t.raw(scope, "web_fetch", { url: "http://public.test/alt.html" });
    releaseGate("r1-raw");
    await t.wait(id);
    expect(text).toContain('"imageHandle":"w1"');
    expect(text).not.toContain(secret);
    expect(text).not.toContain(secret.slice(0, 5));
    // The page's description of the picture never reaches the model.
    expect(text).not.toContain("가가가가");
    expect(fx.leaks).toEqual([]);
  });

  it("an account made a youth one while its picture is being made: nothing is stored", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const decoding = new Promise<void>((r) => (entered = r));
    const inner = fixtureImageDecoder();
    const slow: ImageDecoder = {
      ready: () => inner.ready(),
      reencode: async (input) => {
        entered();
        await held;
        return inner.reencode(input);
      },
    };
    const t = await start({ decoder: () => slow });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const id = await t.post(c.id, "/cite image 사진 보여줘");
    await decoding;
    t.app.users!.setYouth(t.f.users.owner.id, true);
    release();
    const r = await t.wait(id);
    expect(r.outputs[1]).toMatchObject({ error: "web_not_allowed" });
    expect(t.db.$client.prepare("SELECT count(*) AS n FROM web_images").get()).toEqual({ n: 0 });
    expect(figuresOf(r.parts)).toHaveLength(0);
  });

  it("the same picture again is masked again: a secret registered after the first answer never returns", async () => {
    const fx = await startWebFixture();
    closers.push(() => fx.close());
    const t = await start({ fixture: fx });
    page(fx, "/again.html", `<meta property="og:image" content="/pic.png">`);
    fx.routes.set("/pic.png", {
      headers: { "content-type": "image/png" },
      body: solidPng(120, 90, [5, 5, 5]),
    });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const id = await t.post(c.id, t.steps([{ text: "사진이에요." }, { gate: "r1-again" }, { text: "끝" }]));
    for (let i = 0; i < 200 && !t.app.runs!.get(id); i++) await new Promise((r) => setTimeout(r, 10));
    const scope = { userId: t.f.users.owner.id, conversationId: c.id, runId: id };
    await t.raw(scope, "web_fetch", { url: "http://public.test/again.html" });
    const first = await t.raw(scope, "web_image_attach", { image: "w1", caption: "그림" });
    expect(first).toContain('"site":"public.test"');
    knownSecrets.add("public.test", { fresh: true });
    closers.push(() => knownSecrets.remove("public.test"));
    const again = await t.raw(scope, "web_image_attach", { image: "w1", caption: "그림" });
    releaseGate("r1-again");
    await t.wait(id);
    expect(again).toContain('"figure":1');
    expect(again).not.toContain("public.test");
  });

  it("the decoder's runtime failure withdraws the tool until its check succeeds again", async () => {
    let broken = false;
    const inner = fixtureImageDecoder();
    const flaky: ImageDecoder = {
      ready: async () => !broken && (await inner.ready()),
      reencode: async (input) =>
        broken ? { ok: false, code: "web_image_unavailable" } : inner.reencode(input),
    };
    const t = await start({ decoder: () => flaky });
    expect(t.app.mcp!.toolNamesFor(t.f.users.owner.id)).toContain(WEB_IMAGE_ATTACH_TOOL.name);
    broken = true;
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(c.id, "/cite image 사진 보여줘");
    expect(r.outputs[1]).toMatchObject({ error: "web_image_unavailable" });
    await t.app.mcp!.webImages!.warm();
    expect(t.app.mcp!.toolNamesFor(t.f.users.owner.id)).not.toContain(WEB_IMAGE_ATTACH_TOOL.name);
  });

  // A turn that refuses pictures, or one that does not ask: the #328 tests below (C1, C2).
  it("image search: refused for a youth account — before the skill runs; a web search is unchanged", async () => {
    const calls: Record<string, unknown>[] = [];
    const t = await start({
      serper: (input) => {
        calls.push(input);
        return {
          images: [
            {
              title: "산",
              imageUrl: "https://img.test/a.jpg",
              link: "https://page.test/a",
              source: "page.test",
            },
            { title: "같음", imageUrl: "https://img.test/b.jpg", link: "https://img.test/b.jpg" },
          ],
        };
      },
    });
    const search = { call: "skill_search-google", input: { query: "산", type: "images" } };
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const asked = await t.send(c.id, t.steps([search, { text: "사진이에요." }]));
    expect(calls).toHaveLength(1);
    const out = JSON.stringify(asked.outputs[0]);
    expect(out).not.toContain("img.test");
    expect(asked.outputs[0]).toMatchObject({ images: [{ imageHandle: "w1", domain: "page.test" }] });
    t.app.users!.setYouth(t.f.users.owner.id, true);
    const youth = await t.send(c.id, t.steps([search, { text: "사진이에요." }]));
    expect(youth.outputs[0]).toMatchObject({ error: "skill_not_allowed" });
    expect(calls).toHaveLength(1);
    // A web search (not images) is unchanged.
    await t.send(c.id, t.steps([{ call: "skill_search-google", input: { query: "산" } }, { text: "끝" }]));
    expect(calls).toHaveLength(2);
  });

  it("a page address that is the picture itself, or a picture address that was masked, is never a candidate", async () => {
    const fx = await startWebFixture();
    closers.push(() => fx.close());
    const t = await start({ fixture: fx });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const id = await t.post(c.id, t.steps([{ text: "사진이에요." }, { gate: "r1-cand" }, { text: "끝" }]));
    for (let i = 0; i < 200 && !t.app.runs!.get(id); i++) await new Promise((r) => setTimeout(r, 10));
    const scope = { userId: t.f.users.owner.id, conversationId: c.id, runId: id };
    t.app.runs!.mcpTokens.issue(scope);
    const images = t.app.mcp!.webImages!;
    expect(
      images.candidate(scope, {
        url: "https://img.test/a.png",
        rawUrl: "https://img.test/a.png",
        pageUrl: "https://img.test/a.png",
      }),
    ).toBeUndefined();
    expect(
      images.candidate(scope, {
        url: "https://img.test/x[숨김].png",
        rawUrl: "https://img.test/x[숨김].png",
        pageUrl: "https://page.test/a",
      }),
    ).toBeUndefined();
    expect(
      images.candidate(scope, {
        url: "https://img.test/%5Bredacted%5D.png",
        rawUrl: "https://img.test/%5Bredacted%5D.png",
        pageUrl: "https://page.test/a",
      }),
    ).toBeUndefined();
    expect(
      images.candidate(scope, {
        url: "https://img.test/a.png",
        rawUrl: "https://img.test/a.png",
        pageUrl: `https://page.test/${"가".repeat(700)}`,
      }),
    ).toBeUndefined();
    // No address as written to judge: no candidate (fail closed, replan RZ3).
    expect(
      images.candidate(scope, {
        url: "https://img.test/z.png",
        rawUrl: undefined,
        pageUrl: "https://page.test/z",
      }),
    ).toBeUndefined();
    // The same picture on two pages: two candidates (each with its own source).
    const a = images.candidate(scope, {
      url: "https://img.test/a.png",
      rawUrl: "https://img.test/a.png",
      pageUrl: "https://page.test/a",
    });
    const b = images.candidate(scope, {
      url: "https://img.test/a.png",
      rawUrl: "https://img.test/a.png",
      pageUrl: "https://page.test/b",
    });
    expect([a, b]).toEqual(["w1", "w2"]);
    releaseGate("r1-cand");
    await t.wait(id);
  });
});

// ---------------------------------------------------------------------------------------------------- review #314 r2

describe("review round 2 (#307)", () => {
  it("image search: a link that is the picture up to a fragment, fields naming it, a raw address with a secret", async () => {
    const secret = "Zr2RawSecretSegment307";
    knownSecrets.add(secret, { fresh: true });
    closers.push(() => knownSecrets.remove(secret));
    const t = await start({
      serper: () => ({
        images: [
          // The page is the picture itself, but for a fragment.
          { title: "같은 그림", imageUrl: "https://img.test/a.jpg", link: "https://img.test/a.jpg#top" },
          // A field whose value is the picture's address.
          {
            title: "https://img.test/b.jpg",
            imageUrl: "https://img.test/b.jpg",
            link: "https://page.test/b",
            source: "https://img.test/b.jpg",
            domain: "page.test",
            sourceId: "provider-made-id",
          },
          // The raw address carried a secret in a segment that normalizing removes: refused by the executor.
          { title: "비밀", imageUrl: `https://img.test/x/${secret}/../c.jpg`, link: "https://page.test/c" },
          // A viewer page whose own address holds the picture's (as written or encoded): not a page of its own.
          {
            title: "뷰어",
            imageUrl: "https://img.test/d.jpg",
            link: "https://view.test/v?u=https://img.test/d.jpg",
          },
          {
            title: "뷰어2",
            imageUrl: "https://img.test/e.jpg",
            link: `https://view.test/v?u=${encodeURIComponent("https://img.test/e.jpg")}`,
          },
        ],
        // Anything else the provider sends at the top never reaches the model (review r4).
        searchParameters: { q: "https://img.test/b.jpg" },
        organic: [{ title: "t", link: "https://img.test/b.jpg" }],
        credits: 1,
      }),
    });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(
      c.id,
      t.steps([{ call: "skill_search-google", input: { query: "산", type: "images" } }, { text: "끝" }]),
    );
    const out = r.outputs[0] as { images: Record<string, unknown>[] };
    expect(Object.keys(out)).toEqual(["images"]);
    const text = JSON.stringify(out);
    expect(text).not.toContain("view.test");
    expect(text).not.toContain("img.test");
    expect(text).not.toContain("provider-made-id");
    // Only the eligible, accepted result — with the server's facts only.
    expect(out.images).toEqual([{ imageHandle: "w1", domain: "page.test" }]);
    // Its page is the one source, registered from the server's own values (never the provider's title or source).
    const rows = t.db.$client
      .prepare("SELECT url, title, site FROM sources WHERE conversation_id = ?")
      .all(c.id) as { url: string; title: string; site: string }[];
    expect(rows).toEqual([{ url: "https://page.test/b", title: "page.test", site: "page.test" }]);
    // What sources_list hands the model later: no picture address either.
    const listed = await t.send(c.id, t.steps([{ call: "sources_list", input: {} }, { text: "끝" }]));
    expect(JSON.stringify(listed.outputs[0])).not.toContain("img.test");
  });

  it("a page whose first representative picture is refused by the server: the next one is offered", async () => {
    const fx = await startWebFixture();
    closers.push(() => fx.close());
    const t = await start({ fixture: fx });
    fx.routes.set("/two.html", {
      headers: { "content-type": "text/html; charset=utf-8" },
      body: `<!doctype html><html><head><title>두 그림</title><meta property="og:image" content="http://127.0.0.1:3000/x.png"><meta property="og:image" content="/ok.png"></head><body><article><p>${"글이에요. ".repeat(40)}</p></article></body></html>`,
    });
    fx.routes.set("/ok.png", {
      headers: { "content-type": "image/png" },
      body: solidPng(100, 80, [3, 3, 3]),
    });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(
      c.id,
      t.steps([
        { call: "web_fetch", input: { url: "http://public.test/two.html" } },
        { call: "web_image_attach", input: { image: "$0.imageHandle", caption: "그림" } },
        { text: "[그림 1]" },
      ]),
    );
    expect(r.outputs[0]).toHaveProperty("imageHandle", "w1");
    expect(r.outputs[1]).toMatchObject({ figure: 1, width: 100, height: 80 });
    expect(fx.leaks).toEqual([]);
  });

  it("a fork made as an adult: once the account is a youth one, its web pictures are withheld and not served", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(c.id, "/cite image 사진 보여줘");
    const ref = figuresOf(r.parts)[0]!;
    const share = t.app.sharing!.store.create({
      ownerId: t.f.users.owner.id,
      itemKind: "conversation",
      itemId: c.id,
      conversationId: c.id,
      target: { audience: "family" },
      mode: "live",
      boundaryMessageId: null,
      snapshot: [],
    });
    const fork = await t.api(t.f.cookies.shared, "POST", `/api/shares/${share.id}/fork`, {});
    expect(fork.statusCode, fork.body).toBe(201);
    const mine = (fork.json() as { conversation: { id: string } }).conversation.id;
    const copy = t.db.$client
      .prepare("SELECT f.id FROM files f JOIN web_images w ON w.file_id = f.id WHERE f.conversation_id = ?")
      .get(mine) as { id: string };
    const get = (url: string) => t.api(t.f.cookies.shared, "GET", url);
    expect((await get(`/api/files/${copy.id}/content?inline=1`)).statusCode).toBe(200);
    t.app.users!.setYouth(t.f.users.shared.id, true);
    for (const url of [
      `/api/files/${copy.id}/content?inline=1`,
      `/api/files/${copy.id}/content`,
      `/api/files/${copy.id}`,
    ])
      expect((await get(url)).statusCode, url).toBe(403);
    const list = (await get(`/api/conversations/${mine}/files`)).json() as { items: { id: string }[] };
    expect(list.items.map((f) => f.id)).not.toContain(copy.id);
    const msgs = (await get(`/api/conversations/${mine}/messages`)).json() as {
      items: { parts: MessagePart[] }[];
    };
    const shown = msgs.items.flatMap((m) => figuresOf(m.parts));
    expect(shown.map((p) => p.figure)).toEqual([
      expect.objectContaining({ withheld: true, pageUrl: IMAGE_PAGE.url }),
    ]);
    void ref;
  });
});

// ---------------------------------------------------------------------------------------------------- replan #314 r3

describe("replan RZ3·RZ4 (#307): redirects as written, and every response a youth account gets", () => {
  it("a redirect whose target, as the site wrote it, carries a secret is never followed", async () => {
    const fx = await startWebFixture();
    closers.push(() => fx.close());
    const t = await start({ fixture: fx });
    const secret = "Rz3RedirectSecret307ab";
    knownSecrets.add(secret, { fresh: true });
    closers.push(() => knownSecrets.remove(secret));
    // Resolving drops the segment: the resolved target alone carries nothing.
    fx.redirects.set("/hop", `/x/${secret}/../article.html`);
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(
      c.id,
      t.steps([{ call: "web_fetch", input: { url: "http://public.test/hop" } }, { text: "끝" }]),
    );
    expect(r.outputs[0]).toMatchObject({ error: "web_blocked" });
    expect(fx.seen.has("/article.html")).toBe(false);
    expect(fx.leaks).toEqual([]);
  });

  it("each response site of docs/ops.md §17.4: a youth account gets the caption and link, never the picture", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const key = `idem-${Date.now()}-307`;
    const first = await t.app.inject({
      method: "POST",
      url: `/api/conversations/${c.id}/messages`,
      headers: {
        ...WRITE,
        cookie: t.f.cookies.owner,
        "content-type": "application/json",
        "idempotency-key": key,
      },
      payload: { text: "/cite image 사진 보여줘" },
    });
    expect(first.statusCode).toBe(201);
    const runId = (first.json() as { run: Run }).run.id;
    const done = await t.wait(runId);
    const ref = figuresOf(done.parts)[0]!;
    const share = t.app.sharing!.store.create({
      ownerId: t.f.users.owner.id,
      itemKind: "conversation",
      itemId: c.id,
      conversationId: c.id,
      target: { audience: "family" },
      mode: "live",
      boundaryMessageId: null,
      snapshot: [],
    });
    t.app.users!.setYouth(t.f.users.owner.id, true);
    t.app.users!.setYouth(t.f.users.shared.id, true);
    const get = (who: "owner" | "shared", url: string) => t.api(t.f.cookies[who], "GET", url);
    const withheld = (parts: MessagePart[]) => figuresOf(parts).map((p) => p.figure!.withheld === true);
    const toolOutputs = (parts: MessagePart[]) =>
      parts.flatMap((p) => (p.type === "tool_result" ? [p.output !== null] : []));
    // Owner: messages and versions — the figure withheld, every other part as it was (tool results kept).
    const msgs = (await get("owner", `/api/conversations/${c.id}/messages`)).json() as {
      items: { id: string; parts: MessagePart[] }[];
    };
    const answer = msgs.items.find((m) => figuresOf(m.parts).length)!;
    expect(withheld(answer.parts)).toEqual([true]);
    expect(toolOutputs(answer.parts)).toEqual([true, true, true]);
    const versions = (
      await get("owner", `/api/conversations/${c.id}/messages/${answer.id}/versions`)
    ).json() as {
      items: { parts: MessagePart[] }[];
    };
    expect(versions.items.flatMap((m) => withheld(m.parts))).toEqual([true]);
    // Owner: the run's event stream (replayed) — the figure's part withheld.
    const sse = await get("owner", `/api/runs/${runId}/events`);
    expect(sse.body).toContain('"withheld":true');
    // Owner: the same request repeated with its key — the finished answer, its figure withheld.
    const again = await t.app.inject({
      method: "POST",
      url: `/api/conversations/${c.id}/messages`,
      headers: {
        ...WRITE,
        cookie: t.f.cookies.owner,
        "content-type": "application/json",
        "idempotency-key": key,
      },
      payload: { text: "/cite image 사진 보여줘" },
    });
    expect(again.statusCode).toBe(200);
    expect(withheld((again.json() as { assistant: { parts: MessagePart[] } }).assistant.parts)).toEqual([
      true,
    ]);
    // Owner: the share's own preview — no web picture's file, the figure withheld.
    const preview = (await get("owner", `/api/shares/${share.id}/view`)).json() as {
      messages: { parts: MessagePart[] }[];
      files: { id: string }[];
    };
    expect(preview.messages.flatMap((m) => withheld(m.parts))).toEqual([true]);
    expect(preview.files.map((f) => f.id)).not.toContain(ref.fileId);
    // Owner: the file routes and the file list.
    for (const url of [`/api/files/${ref.fileId}`, `/api/files/${ref.fileId}/content?inline=1`])
      expect((await get("owner", url)).statusCode, url).toBe(403);
    const list = (await get("owner", `/api/conversations/${c.id}/files`)).json() as {
      items: { id: string }[];
    };
    expect(list.items.map((f) => f.id)).not.toContain(ref.fileId);
    // Viewer: the messages through the share, the share view, its run stream.
    const vMsgs = (await get("shared", `/api/conversations/${c.id}/messages`)).json() as {
      items: { parts: MessagePart[] }[];
    };
    expect(vMsgs.items.flatMap((m) => withheld(m.parts))).toEqual([true]);
    const vView = (await get("shared", `/api/shares/${share.id}/view`)).json() as {
      messages: { parts: MessagePart[] }[];
    };
    expect(vView.messages.flatMap((m) => withheld(m.parts))).toEqual([true]);
    expect((await get("shared", `/api/runs/${runId}/events`)).body).toContain('"withheld":true');
    // An adult again: everything back (the age is read at every request).
    t.app.users!.setYouth(t.f.users.owner.id, false);
    expect((await get("owner", `/api/files/${ref.fileId}/content?inline=1`)).statusCode).toBe(200);
  });

  it("a web picture is no text source: never extracted, not in the file tools, for any account", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(c.id, "/cite image 사진 보여줘");
    const ref = figuresOf(r.parts)[0]!;
    t.app.files!.get(ref.fileId);
    const listed = await t.send(
      c.id,
      t.steps([
        { call: "file_list", input: {} },
        { call: "file_read", input: { fileId: ref.fileId } },
        { text: "끝" },
      ]),
    );
    expect(JSON.stringify(listed.outputs[0])).not.toContain(ref.fileId);
    expect(listed.outputs[1]).toMatchObject({ error: expect.stringMatching(/^file_/) });
    expect(
      t.db.$client.prepare("SELECT count(*) AS n FROM file_extracts WHERE file_id = ?").get(ref.fileId),
    ).toEqual({
      n: 0,
    });
  });
});

// ---------------------------------------------------------------------------------------------------- review r4

describe("review r4 (#307)", () => {
  it("a page whose title or site name spells its picture's address: the page's host instead (fetch and sources_list)", async () => {
    const fx = await startWebFixture();
    closers.push(() => fx.close());
    const t = await start({ fixture: fx });
    fx.routes.set("/named.html", {
      headers: { "content-type": "text/html; charset=utf-8" },
      body: `<!doctype html><html><head><meta property="og:title" content="http://public.test/pics/secret-shot.png"><meta property="og:site_name" content="public.test/pics/secret-shot.png"><meta property="og:image" content="/pics/secret-shot.png"></head><body><article><p>${"글이에요. ".repeat(40)}</p></article></body></html>`,
    });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(
      c.id,
      t.steps([
        { call: "web_fetch", input: { url: "http://public.test/named.html" } },
        { call: "sources_list", input: {} },
        { text: "끝" },
      ]),
    );
    for (const o of r.outputs) expect(JSON.stringify(o)).not.toContain("secret-shot");
    expect(r.outputs[0]).toMatchObject({ site: "public.test" });
  });

  it("regenerate: the turn is read from the message the runtime answers (no picture word: allowed; refused)", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    // #328: the question has no picture word; the runtime adds the page's picture on its own judgment.
    const sc = CITATION_SCENARIOS.image;
    said(IMAGE_QUESTION, [...sc.calls.map((x) => ({ call: x.tool, input: x.input })), { text: sc.answer }]);
    const regen = async (messageId: string) => {
      const res = await t.api(
        t.f.cookies.owner,
        "POST",
        `/api/conversations/${c.id}/messages/${messageId}/regenerate`,
        {},
      );
      expect(res.statusCode, res.body).toBe(200);
      return t.wait((res.json() as { run: Run }).run.id);
    };
    const asked = await t.send(c.id, IMAGE_QUESTION);
    expect(figuresOf(asked.parts)).toHaveLength(1);
    const again = await regen(asked.run.assistantMessageId);
    expect(again.outputs[1]).toMatchObject({ figure: 1 });
    expect(figuresOf(again.parts)).toHaveLength(1);
    const c2 = t.app.conversations!.create(t.f.users.owner.id);
    const refusedSteps = `${t.steps(
      [
        { call: "web_fetch", input: { url: IMAGE_PAGE.url } },
        { call: "web_image_attach", input: { image: "w1", caption: "x" } },
        { text: "끝" },
      ],
      false,
    )}\n사진 첨부하지 마세요`;
    const res = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${c2.id}/messages`, {
      text: refusedSteps,
    });
    const refused = await t.wait((res.json() as { run: Run }).run.id);
    expect(refused.outputs[1]).toMatchObject({ error: "web_image_refused" });
    const res2 = await t.api(
      t.f.cookies.owner,
      "POST",
      `/api/conversations/${c2.id}/messages/${refused.run.assistantMessageId}/regenerate`,
      {},
    );
    const refusedAgain = await t.wait((res2.json() as { run: Run }).run.id);
    expect(refusedAgain.outputs[0]).not.toHaveProperty("imageHandle");
    expect(refusedAgain.outputs[1]).toMatchObject({ error: "web_image_refused" });
  });

  it("a fresh session's file list, a research card's files and the text viewer leave web pictures out", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(c.id, "/cite image 사진 보여줘");
    const ref = figuresOf(r.parts)[0]!;
    const ctxFiles = (
      t.app.runs as unknown as { opts: { contextFiles: (id: string) => { id: string }[] } }
    ).opts.contextFiles(c.id);
    expect(ctxFiles.map((f) => f.id)).not.toContain(ref.fileId);
    // The viewer and the extraction API: a final "not extracted" state, never pending.
    for (const url of [`/api/files/${ref.fileId}/extract`, `/api/files/${ref.fileId}/view`]) {
      const v = (await t.api(t.f.cookies.owner, "GET", url)).json() as {
        extract: { status: string; code: string };
      };
      expect([url, v.extract.status, v.extract.code]).toEqual([url, "failed", "extract_web_image"]);
    }
    // A research job stored with the picture among its files (an old row): none of them is an input — the same rule
    // as the file tools (`fileFor`), so the card's count, the approval and the steps agree.
    expect(t.app.research).toBeDefined();
    const old = { conversationId: c.id, ownerId: t.f.users.owner.id, fileIds: JSON.stringify([ref.fileId]) };
    expect(t.app.research!.eligibleFileIds(old as never)).toEqual([]);
  });

  it("an image search of a page an earlier web search found: the image source keeps the server's own values", async () => {
    const t = await start({
      serper: (input) =>
        input.type === "images"
          ? { images: [{ title: "그림", imageUrl: "https://img.test/a.jpg", link: "https://page.test/a" }] }
          : { organic: [{ title: "https://img.test/a.jpg", link: "https://page.test/a", snippet: "s" }] },
    });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    await t.send(c.id, t.steps([{ call: "skill_search-google", input: { query: "산" } }, { text: "끝" }]));
    const r = await t.send(
      c.id,
      t.steps([
        { call: "skill_search-google", input: { query: "산", type: "images" } },
        { call: "sources_list", input: {} },
        { text: "끝" },
      ]),
    );
    expect(r.outputs[0]).toMatchObject({ images: [{ imageHandle: "w1", domain: "page.test" }] });
    const rows = t.db.$client
      .prepare(
        "SELECT title, site, provider FROM sources WHERE conversation_id = ? AND url = ? ORDER BY fetched_at",
      )
      .all(c.id, "https://page.test/a") as { title: string; site: string }[];
    // The web search's row stays as it was (citations may point at it); the image source is a row of its own.
    expect(rows.map((x) => [x.title, x.site])).toEqual([
      ["https://img.test/a.jpg", "page.test"],
      ["page.test", "page.test"],
    ]);
  });

  it("a redirect without its target as written stops; a fetch whose address as written carries a secret is refused", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const scope = { userId: t.f.users.owner.id, conversationId: c.id, runId: "r4-redirect" };
    const jobs: string[] = [];
    const web = new WebService({
      sources: new SourceStore(t.db),
      // A worker (an older one) that hands back a redirect without the target as the site wrote it.
      worker: async (job) => {
        jobs.push((job as { url: string }).url);
        return { ok: true, redirect: "https://next.example.org/b.html" };
      },
      fetchProxy: {
        endpoint: async () => ({ url: "http://127.0.0.1:9", port: 9 }) as never,
        close: async () => {},
      },
    });
    closers.push(() => web.close());
    expect(await web.fetch({ url: "https://start.example.org/a.html" }, scope)).toEqual({
      ok: false,
      code: "web_failed",
    });
    expect(jobs).toEqual(["https://start.example.org/a.html"]);
    // The address as the model wrote it: a secret in a part that parsing drops is still seen.
    const secret = "Rz4InputSecret307abcd";
    knownSecrets.add(secret, { fresh: true });
    closers.push(() => knownSecrets.remove(secret));
    expect(await web.fetch({ url: `https://start.example.org/x/${secret}/../a.html` }, scope)).toEqual({
      ok: false,
      code: "web_blocked",
    });
    expect(jobs).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------- review r5

describe("review r5 (#307)", () => {
  const pages = (from: number, n: number) => ({
    images: Array.from({ length: n }, (_, i) => ({
      title: `그림 ${from + i}`,
      imageUrl: `https://img.test/p${from + i}.jpg`,
      link: `https://page${from + i}.test/a`,
    })),
  });

  it("the candidates' cap: a result that would get no handle leaves no source", async () => {
    let call = 0;
    const t = await start({ serper: () => (call++ < 2 ? pages(call * 30 - 30, 30) : pages(60, 1)) });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const search = { call: "skill_search-google", input: { query: "산", type: "images" } };
    const r = await t.send(c.id, t.steps([search, search, search, { text: "끝" }]));
    const counts = r.outputs.map((o) => (o as { images: unknown[] }).images.length);
    expect(counts).toEqual([30, 30, 0]);
    expect(
      t.db.$client.prepare("SELECT count(*) AS n FROM sources WHERE conversation_id = ?").get(c.id),
    ).toEqual({
      n: 60,
    });
  });

  it("an image search, then a web search of the same page: the web search's source is its own result", async () => {
    const t = await start({
      serper: (input) =>
        input.type === "images"
          ? { images: [{ title: "그림", imageUrl: "https://img.test/a.jpg", link: "https://page.test/a" }] }
          : { organic: [{ title: "기사 제목", link: "https://page.test/a", snippet: "기사 요약" }] },
    });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    await t.send(
      c.id,
      t.steps([{ call: "skill_search-google", input: { query: "산", type: "images" } }, { text: "끝" }]),
    );
    const web = await t.send(
      c.id,
      t.steps([{ call: "skill_search-google", input: { query: "산" } }, { text: "끝" }]),
    );
    const id = (web.outputs[0] as { organic: { sourceId: string }[] }).organic[0]!.sourceId;
    expect(t.db.$client.prepare("SELECT title, snippet FROM sources WHERE id = ?").get(id)).toEqual({
      title: "기사 제목",
      snippet: "기사 요약",
    });
  });

  it("a redirect answer with either field must carry both, non-empty; mixed or empty ones stop", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const scope = { userId: t.f.users.owner.id, conversationId: c.id, runId: "r5-redirect" };
    for (const answer of [
      {
        ok: true,
        rawRedirect: "https://next.example.org/b",
        text: "본문",
        finalUrl: "https://start.example.org/a",
      },
      { ok: true, redirect: "https://next.example.org/b", rawRedirect: "" },
      { ok: true, redirect: "", rawRedirect: "/b" },
    ]) {
      const web = new WebService({
        sources: new SourceStore(t.db),
        worker: async () => answer as never,
        fetchProxy: {
          endpoint: async () => ({ url: "http://127.0.0.1:9", port: 9 }) as never,
          close: async () => {},
        },
      });
      closers.push(() => web.close());
      expect(await web.fetch({ url: "https://start.example.org/a" }, scope), JSON.stringify(answer)).toEqual({
        ok: false,
        code: "web_failed",
      });
    }
  });

  it("a refused title becomes the page's host; a re-fetch returns the site as this fetch shows it", async () => {
    const fx = await startWebFixture();
    closers.push(() => fx.close());
    const t = await start({ fixture: fx });
    const page = (site: string) =>
      fx.routes.set("/brand.html", {
        headers: { "content-type": "text/html; charset=utf-8" },
        body: `<!doctype html><html><head><meta property="og:title" content="http://public.test/pics/shot.png"><meta property="og:site_name" content="${site}"><meta property="og:image" content="/pics/shot.png"></head><body><article><p>${"글이에요. ".repeat(40)}</p></article></body></html>`,
      });
    page("브랜드 신문");
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const fetch = { call: "web_fetch", input: { url: "http://public.test/brand.html" } };
    const first = await t.send(c.id, t.steps([fetch, { text: "끝" }]));
    const row = t.db.$client
      .prepare("SELECT title, site FROM sources WHERE id = ?")
      .get((first.outputs[0] as { sourceId: string }).sourceId);
    expect(row).toEqual({ title: "public.test", site: "브랜드 신문" });
    // The same page again, its site name now the picture's address: not the earlier row (its site would come back).
    page("public.test/pics/shot.png");
    const again = await t.send(c.id, t.steps([fetch, { text: "끝" }]));
    expect(again.outputs[0]).toMatchObject({ site: "public.test" });
    expect(JSON.stringify(again.outputs[0])).not.toContain("shot.png");
  });
});

// ---------------------------------------------------------------------------------------------------- review r6

describe("review r6 (#307)", () => {
  it("the same article read with and without a fragment: one handle, one file; a picture that is the page itself is skipped", async () => {
    const fx = await startWebFixture();
    closers.push(() => fx.close());
    const t = await start({ fixture: fx });
    const story = (img: string) =>
      `<!doctype html><html><head><title>기사</title>${img}</head><body><article><p>${"글이에요. ".repeat(40)}</p></article></body></html>`;
    fx.routes.set("/story", {
      headers: { "content-type": "text/html; charset=utf-8" },
      body: story(`<meta property="og:image" content="/pic.png">`),
    });
    fx.routes.set("/cover", {
      headers: { "content-type": "text/html; charset=utf-8" },
      body: story(
        `<meta property="og:image" content="#cover"><meta name="twitter:image" content="/pic.png">`,
      ),
    });
    fx.routes.set("/pic.png", {
      headers: { "content-type": "image/png" },
      body: solidPng(90, 60, [7, 7, 7]),
    });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(
      c.id,
      t.steps([
        { call: "web_fetch", input: { url: "http://public.test/story" } },
        { call: "web_fetch", input: { url: "http://public.test/story#section" } },
        { call: "web_image_attach", input: { image: "$0.imageHandle", caption: "그림" } },
        { call: "web_image_attach", input: { image: "$1.imageHandle", caption: "그림" } },
        { call: "web_fetch", input: { url: "http://public.test/cover" } },
        { text: "[그림 1]" },
      ]),
    );
    expect(r.outputs[0]).toHaveProperty("imageHandle", "w1");
    expect(r.outputs[1]).toHaveProperty("imageHandle", "w1");
    expect(r.outputs[2]).toMatchObject({ figure: 1 });
    expect(r.outputs[3]).toMatchObject({ figure: 1 });
    expect(t.db.$client.prepare("SELECT count(*) AS n FROM web_images").get()).toEqual({ n: 1 });
    // `#cover` is the page itself: skipped, the Twitter picture offered instead (a picture of another page: w2).
    expect(r.outputs[4]).toHaveProperty("imageHandle", "w2");
  });

  it("web search results of the same link keep one row, whatever their snippets", async () => {
    let n = 0;
    const t = await start({
      serper: () => ({ organic: [{ title: "기사", link: "https://page.test/a", snippet: `요약 ${n++}` }] }),
    });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const search = { call: "skill_search-google", input: { query: "산" } };
    const r = await t.send(c.id, t.steps([search, search, { text: "끝" }]));
    const ids = r.outputs.map((o) => (o as { organic: { sourceId: string }[] }).organic[0]!.sourceId);
    expect(ids[0]).toBe(ids[1]);
    expect(
      t.db.$client.prepare("SELECT count(*) AS n FROM sources WHERE conversation_id = ?").get(c.id),
    ).toEqual({
      n: 1,
    });
  });
});

// ---------------------------------------------------------------------------------------------------- review r7

describe("review r7 (#307): one identity of an address — the request the worker sends", () => {
  it("requestKey is exactly what the worker would request (scheme, Host header, request target)", () => {
    for (const input of [
      "HTTP://Example.COM:80/a?#frag",
      "https://Shop.Test:443/p?q=1#h",
      "https://x.test/p?",
      "https://x.test",
      "https://x.test:8443/a/../b/./c?x=%7E",
      "http://[::1]:80/a",
      "https://x.test/한글 경로?q=가 나",
    ]) {
      const u = new URL(input);
      const wire = wireRequest(input);
      expect(requestKey(input), input).toBe(`${u.protocol}//${wire.headers.host}${wire.target}`);
    }
    expect(requestKey("ftp://x.test/a")).toBeUndefined();
    expect(requestKey("/relative")).toBeUndefined();
  });

  it("Serper: a page that is another result's picture, or its own as `?`, is dropped — no row, no handle", async () => {
    const t = await start({
      serper: () => ({
        images: [
          // A's page is B's picture.
          { title: "A", imageUrl: "https://img.test/a.jpg", link: "https://img.test/b.jpg" },
          { title: "B", imageUrl: "https://img.test/b.jpg", link: "https://page.test/b" },
          // Its own picture, written with an empty query.
          { title: "C", imageUrl: "https://img.test/cover.png", link: "https://img.test/cover.png?" },
        ],
      }),
    });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(
      c.id,
      t.steps([
        { call: "skill_search-google", input: { query: "산", type: "images" } },
        { call: "sources_list", input: {} },
        { text: "끝" },
      ]),
    );
    expect(r.outputs[0]).toEqual({ images: [{ imageHandle: "w1", domain: "page.test" }] });
    const rows = t.db.$client.prepare("SELECT url FROM sources WHERE conversation_id = ?").all(c.id);
    expect(rows).toEqual([{ url: "https://page.test/b" }]);
    expect(JSON.stringify(r.outputs[1])).not.toContain("img.test");
  });

  it('HTML: `/story` and `/story?` are one candidate; `og:image="?"` is the page itself and the Twitter picture is attached', async () => {
    const fx = await startWebFixture();
    closers.push(() => fx.close());
    const t = await start({ fixture: fx });
    const story = (img: string) =>
      `<!doctype html><html><head><title>기사</title>${img}</head><body><article><p>${"글이에요. ".repeat(40)}</p></article></body></html>`;
    fx.routes.set("/story", {
      headers: { "content-type": "text/html; charset=utf-8" },
      body: story(`<meta property="og:image" content="/pic.png">`),
    });
    fx.routes.set("/self", {
      headers: { "content-type": "text/html; charset=utf-8" },
      body: story(`<meta property="og:image" content="?"><meta name="twitter:image" content="/tw.png">`),
    });
    fx.routes.set("/pic.png", {
      headers: { "content-type": "image/png" },
      body: solidPng(90, 60, [7, 7, 7]),
    });
    fx.routes.set("/tw.png", { headers: { "content-type": "image/png" }, body: solidPng(80, 60, [9, 9, 9]) });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(
      c.id,
      t.steps([
        { call: "web_fetch", input: { url: "http://public.test/story" } },
        { call: "web_fetch", input: { url: "http://public.test/story?" } },
        { call: "web_image_attach", input: { image: "$0.imageHandle", caption: "그림" } },
        { call: "web_image_attach", input: { image: "$1.imageHandle", caption: "그림" } },
        { call: "web_fetch", input: { url: "http://public.test/self" } },
        { call: "web_image_attach", input: { image: "$4.imageHandle", caption: "그림" } },
        { text: "[그림 1]\n\n[그림 2]" },
      ]),
    );
    expect([r.outputs[0], r.outputs[1]].map((o) => (o as { imageHandle?: string }).imageHandle)).toEqual([
      "w1",
      "w1",
    ]);
    expect([r.outputs[2], r.outputs[3]]).toMatchObject([{ figure: 1 }, { figure: 1 }]);
    expect(r.outputs[5]).toMatchObject({ figure: 2, width: 80, height: 60 });
    // The Twitter picture itself was requested — never the page as a picture.
    expect(fx.seen.has("/tw.png")).toBe(true);
    expect(t.db.$client.prepare("SELECT count(*) AS n FROM web_images").get()).toEqual({ n: 2 });
  });

  it("the worker reads only real meta elements: a commented-out og:image is no candidate", () => {
    const base = new URL("https://news.test/a.html");
    const html = `<html><head><!-- <meta property="og:image" content="/old.png"> --><script>var s='<meta property="og:image" content="/js.png">';</script><template><meta property="og:image" content="/tpl.png"></template><noscript><meta property="og:image" content="/ns.png"></noscript><style>/* <meta property="og:image" content="/css.png"> */</style><meta name="twitter:image" content="/tw.png"></head><body></body></html>`;
    expect(pageImages(html, base).map((i) => i.url)).toEqual(["https://news.test/tw.png"]);
  });
});

// ---------------------------------------------------------------------------------------------------- review r8

describe("review r8 (#307)", () => {
  it("Serper: a page that holds another result's picture is dropped; user information refuses a result", async () => {
    const t = await start({
      serper: () => ({
        images: [
          // A's page holds B's picture as written.
          {
            title: "A",
            imageUrl: "https://img.test/a.jpg",
            link: "https://view.test/view?image=https://img.test/b.jpg",
          },
          { title: "B", imageUrl: "https://img.test/b.jpg", link: "https://page.test/b" },
          // User information in the page or in the picture: refused before any identity is computed.
          { title: "C", imageUrl: "https://img.test/c.jpg", link: "https://u:p@page.test/c" },
          { title: "D", imageUrl: "https://u@img.test/d.jpg", link: "https://page.test/d" },
        ],
      }),
    });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(
      c.id,
      t.steps([
        { call: "skill_search-google", input: { query: "산", type: "images" } },
        { call: "sources_list", input: {} },
        { text: "끝" },
      ]),
    );
    expect(r.outputs[0]).toEqual({ images: [{ imageHandle: "w1", domain: "page.test" }] });
    expect(t.db.$client.prepare("SELECT url FROM sources WHERE conversation_id = ?").all(c.id)).toEqual([
      { url: "https://page.test/b" },
    ]);
    expect(JSON.stringify(r.outputs[1])).not.toContain("img.test");
  });

  it("the worker's meta reading is a tokenizer: exact attribute names, nested templates, raw-text scripts", () => {
    const base = new URL("https://news.test/a.html");
    const tw = `<meta name="twitter:image" content="/tw.png">`;
    const pick = (head: string) => pageImages(`<html><head>${head}</head></html>`, base).map((i) => i.raw);
    expect(pick(`<meta name="description" data-property="og:image" content="/draft.png">${tw}`)).toEqual([
      "/tw.png",
    ]);
    expect(
      pick(`<template><template></template><meta property="og:image" content="/draft.png"></template>${tw}`),
    ).toEqual(["/tw.png"]);
    expect(pick(`<script>var s = "<!--";</script>${tw}`)).toEqual(["/tw.png"]);
    expect(pick(`<!-- <meta property="og:image" content="/old.png"> -->${tw}`)).toEqual(["/tw.png"]);
    expect(pick(`<title>a <meta property="og:image" content="/t.png"></title>${tw}`)).toEqual(["/tw.png"]);
    expect(pick(`<meta content="/a.png" property=og:image>${tw}`)).toEqual(["/a.png", "/tw.png"]);
  });

  it("a page read twice in one answer keeps its first picture: one handle, one figure, even if its og:image changed", async () => {
    const fx = await startWebFixture();
    closers.push(() => fx.close());
    const t = await start({ fixture: fx });
    const page = (img: string) =>
      fx.routes.set("/rolling", {
        headers: { "content-type": "text/html; charset=utf-8" },
        body: `<!doctype html><html><head><title>속보</title><meta property="og:image" content="${img}"></head><body><article><p>${"글이에요. ".repeat(40)}</p></article></body></html>`,
      });
    fx.routes.set("/one.png", {
      headers: { "content-type": "image/png" },
      body: solidPng(90, 60, [1, 1, 1]),
    });
    fx.routes.set("/two.png", {
      headers: { "content-type": "image/png" },
      body: solidPng(90, 60, [2, 2, 2]),
    });
    page("/one.png");
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const id = await t.post(
      c.id,
      t.steps([
        { call: "web_fetch", input: { url: "http://public.test/rolling" } },
        { gate: "r8-rolling" },
        { call: "web_fetch", input: { url: "http://public.test/rolling" } },
        { call: "web_image_attach", input: { image: "$0.imageHandle", caption: "그림" } },
        { call: "web_image_attach", input: { image: "$1.imageHandle", caption: "그림" } },
        { text: "[그림 1]" },
      ]),
    );
    for (let i = 0; i < 500 && !fx.seen.has("/rolling"); i++) await new Promise((res) => setTimeout(res, 10));
    await new Promise((res) => setTimeout(res, 50));
    page("/two.png");
    releaseGate("r8-rolling");
    const r = await t.wait(id);
    expect([r.outputs[0], r.outputs[1]].map((o) => (o as { imageHandle?: string }).imageHandle)).toEqual([
      "w1",
      "w1",
    ]);
    expect([r.outputs[2], r.outputs[3]]).toMatchObject([{ figure: 1 }, { figure: 1 }]);
    expect(t.db.$client.prepare("SELECT count(*) AS n FROM web_images").get()).toEqual({ n: 1 });
    expect(fx.seen.has("/two.png")).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------- review r9

describe("review r9 (#307)", () => {
  it("Serper: a page holding a short picture or thumbnail address is dropped; a masked thumbnail too; too many results: none", async () => {
    let answer: unknown = {};
    const t = await start({ serper: () => answer });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const search = t.steps([
      { call: "skill_search-google", input: { query: "산", type: "images" } },
      { call: "sources_list", input: {} },
      { text: "끝" },
    ]);
    answer = {
      images: [
        // Short addresses: `i.co/a` and `t.co/b` are still forms of the pictures.
        { title: "A", imageUrl: "https://i.co/a", link: "https://page.test/v?u=i.co/a" },
        {
          title: "B",
          imageUrl: "https://img.test/b.jpg",
          thumbnailUrl: "https://t.co/b",
          link: "https://page.test/w?t=t.co/b",
        },
        // A thumbnail that went through masking (it carried a secret).
        {
          title: "C",
          imageUrl: "https://img.test/c.jpg",
          thumbnailUrl: "https://t.test/[redacted]",
          link: "https://page.test/c",
        },
      ],
    };
    const r = await t.send(c.id, search);
    expect(r.outputs[0]).toEqual({ images: [] });
    expect(
      t.db.$client.prepare("SELECT count(*) AS n FROM sources WHERE conversation_id = ?").get(c.id),
    ).toEqual({
      n: 0,
    });
    // An answer with more results than any search gives: none of them is taken (the comparison stays bounded).
    answer = {
      images: Array.from({ length: 101 }, (_, i) => ({
        title: `${i}`,
        imageUrl: `https://img.test/p${i}.jpg`,
        link: `https://page${i}.test/a`,
      })),
    };
    const many = await t.send(c.id, search);
    expect(many.outputs[0]).toEqual({ images: [] });
  });

  it("the tokenizer honours CDATA in SVG, empty XHTML script elements and every named character reference", () => {
    const base = new URL("https://news.test/a.html");
    expect(
      pageImages(
        `<svg><![CDATA[ <meta property="og:image" content="/example.png"> ]]></svg><meta property="og:image" content="/cover.png">`,
        base,
      ).map((i) => i.raw),
    ).toEqual([]);
    // Read on for the names to hide (#315): the same tokenizer.
    expect(
      pageImages(
        `<svg><![CDATA[ <meta property="og:image" content="/example.png"> ]]></svg><meta property="og:image" content="/cover.png">`,
        base,
        false,
        true,
      ).map((i) => i.raw),
    ).toEqual(["/cover.png"]);
    expect(
      pageImages(`<script src="a.js"/><meta name="twitter:image" content="/tw.png">`, base, true).map(
        (i) => i.raw,
      ),
    ).toEqual(["/tw.png"]);
    expect(
      pageImages(`<meta property="og:image" content="/caf&eacute;.png">`, base).map((i) => i.url),
    ).toEqual(["https://news.test/caf%C3%A9.png"]);
    expect(decodeAttribute("&amp;&#x41;&#128;&lt;&copy=x&notit;")).toBe("&A€<&copy=x&notit;");
  });

  it("a page re-read with no picture named any more still answers its first handle", async () => {
    const fx = await startWebFixture();
    closers.push(() => fx.close());
    const t = await start({ fixture: fx });
    const page = (head: string) =>
      fx.routes.set("/fading", {
        headers: { "content-type": "text/html; charset=utf-8" },
        body: `<!doctype html><html><head><title>기사</title>${head}</head><body><article><p>${"글이에요. ".repeat(40)}</p></article></body></html>`,
      });
    page(`<meta property="og:image" content="/one.png">`);
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const id = await t.post(
      c.id,
      t.steps([
        { call: "web_fetch", input: { url: "http://public.test/fading" } },
        { gate: "r9-fading" },
        { call: "web_fetch", input: { url: "http://public.test/fading" } },
        { text: "끝" },
      ]),
    );
    for (let i = 0; i < 500 && !fx.seen.has("/fading"); i++) await new Promise((res) => setTimeout(res, 10));
    await new Promise((res) => setTimeout(res, 50));
    page("");
    releaseGate("r9-fading");
    const r = await t.wait(id);
    expect(r.outputs.map((o) => (o as { imageHandle?: string }).imageHandle)).toEqual(["w1", "w1"]);
  });
});

describe("review r10 (#307)", () => {
  it("Serper: a page holding another result's scheme-relative picture or thumbnail is dropped", async () => {
    let answer: unknown = {};
    const t = await start({ serper: () => answer });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    answer = {
      images: [
        // Scheme-relative addresses: these results get no handle, yet their addresses still count.
        {
          title: "A",
          imageUrl: "https://img.test/a.jpg",
          thumbnailUrl: "//thumb.test/x.jpg",
          link: "https://page.test/a",
        },
        { title: "B", imageUrl: "//orig.test/o.jpg", link: "https://page.test/b" },
        // Pages holding them.
        { title: "C", imageUrl: "https://img.test/c.jpg", link: "https://page.test/c?t=thumb.test/x.jpg" },
        { title: "D", imageUrl: "https://img.test/d.jpg", link: "https://page.test/d?u=//orig.test/o.jpg" },
        {
          title: "E",
          imageUrl: "https://img.test/e.jpg",
          link: "https://page.test/e?u=https%3A%2F%2Forig.test%2Fo.jpg",
        },
      ],
    };
    const r = await t.send(
      c.id,
      t.steps([
        { call: "skill_search-google", input: { query: "산", type: "images" } },
        { call: "sources_list", input: {} },
        { text: "끝" },
      ]),
    );
    expect(r.outputs[0]).toEqual({ images: [] });
    expect(
      t.db.$client.prepare("SELECT count(*) AS n FROM sources WHERE conversation_id = ?").get(c.id),
    ).toEqual({ n: 0 });
  });

  it("the tokenizer: an empty SVG title in a template, a CDATA end tag text in an XHTML script", () => {
    const base = new URL("https://news.test/a.html");
    expect(
      pageImages(
        `<template><svg><title/></svg></template><meta property="og:image" content="/cover.png">`,
        base,
      ).map((i) => i.raw),
    ).toEqual([]);
    // Read on for the names to hide (#315): the same tokenizer.
    expect(
      pageImages(
        `<template><svg><title/></svg></template><meta property="og:image" content="/cover.png">`,
        base,
        false,
        true,
      ).map((i) => i.raw),
    ).toEqual(["/cover.png"]);
    expect(
      pageImages(
        `<script><![CDATA[ var s = "</script><meta property='og:image' content='/example.png'>"; ]]></script>` +
          `<meta property="og:image" content="/cover.png"/>`,
        base,
        true,
      ).map((i) => i.raw),
    ).toEqual(["/cover.png"]);
  });

  it("empty candidates do not count: twelve empty og:image then a valid one", () => {
    const base = new URL("https://news.test/a.html");
    const empty = `<meta property="og:image" content="">`.repeat(12);
    expect(
      pageImages(`${empty}<meta property="og:image" content="/real.png">`, base).map((i) => i.raw),
    ).toEqual(["/real.png"]);
  });
});

describe("review r11 (#307)", () => {
  it("Serper: a page address with a value that cannot be decoded is no source (fail closed)", async () => {
    const t = await start({
      serper: () => ({
        images: [
          {
            title: "A",
            imageUrl: "https://img.test/a.jpg",
            // One bad value, another holding the picture percent-encoded.
            link: "https://page.test/p?a=%zz&u=https%3A%2F%2Fimg.test%2Fa.jpg",
          },
        ],
      }),
    });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(
      c.id,
      t.steps([
        { call: "skill_search-google", input: { query: "산", type: "images" } },
        { call: "sources_list", input: {} },
        { text: "끝" },
      ]),
    );
    expect(r.outputs[0]).toEqual({ images: [] });
    expect(
      t.db.$client.prepare("SELECT count(*) AS n FROM sources WHERE conversation_id = ?").get(c.id),
    ).toEqual({ n: 0 });
  });

  it("the tokenizer: an end tag in a double-escaped script is text; the page's own fragments take no slot", () => {
    const base = new URL("https://news.test/a.html");
    expect(
      pageImages(
        `<script>var s = '<!--<script>x()</script><meta property="og:image" content="/example.png">-->';</script>` +
          `<meta property="og:image" content="/cover.png">`,
        base,
      ).map((i) => i.raw),
    ).toEqual(["/cover.png"]);
    const own = Array.from({ length: 6 }, (_, i) => `<meta property="og:image" content="#section${i}">`).join(
      "",
    );
    expect(
      pageImages(
        `${own}<meta property="og:image" content="?"><meta property="og:image" content="/cover.png">`,
        base,
      ).map((i) => i.raw),
    ).toEqual(["/cover.png"]);
  });
});

describe("review r12 (#307)", () => {
  it("Serper: a page holding a picture spelled another way (percent-encoded or not, port, case) is no source", async () => {
    let answer: unknown = {};
    const t = await start({ serper: () => answer });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const search = t.steps([
      { call: "skill_search-google", input: { query: "산", type: "images" } },
      { call: "sources_list", input: {} },
      { text: "끝" },
    ]);
    const encoded = "https://img.test/%ED%92%8D%EA%B2%BD.jpg";
    const plain = "https://img.test/풍경.jpg";
    const cases: [string, string][] = [
      // The picture percent-encoded, the page's query value holding it in Korean (once decoded).
      [encoded, `https://page.test/v?u=${encodeURIComponent(plain)}`],
      [encoded, `https://page.test/v?a=1&u=${encodeURIComponent("img.test/풍경.jpg")}`],
      // The reverse: the picture in Korean, the page holding it percent-encoded.
      [plain, `https://page.test/v?u=${encodeURIComponent(encoded)}`],
      [plain, `https://page.test/v?u=${encodeURIComponent("https://IMG.test:443/%ED%92%8D%EA%B2%BD.jpg")}`],
      [encoded, `https://page.test/v#u=${encodeURIComponent("//img.test/./풍경.jpg")}`],
      // An address written unencoded in the page's path.
      [encoded, "https://page.test/proxy/https://IMG.test:443/a/../풍경.jpg"],
    ];
    for (const [imageUrl, link] of cases) {
      answer = { images: [{ title: "A", imageUrl, link }] };
      const r = await t.send(c.id, search);
      expect(r.outputs[0], link).toEqual({ images: [] });
    }
    expect(
      t.db.$client.prepare("SELECT count(*) AS n FROM sources WHERE conversation_id = ?").get(c.id),
    ).toEqual({ n: 0 });
  });

  it("a dirty first spelling of a picture does not hide a clean later one (one handle)", async () => {
    const base = new URL("https://news.test/a.html");
    expect(
      pageImages(
        `<meta property="og:image" content="/cover.png#[redacted]"><meta property="og:image" content="/cover.png">`,
        base,
      ).map((i) => i.raw),
    ).toEqual(["/cover.png#[redacted]", "/cover.png"]);
    // Further spellings take no slot; at most four of one picture, the same spelling once.
    const spelled = Array.from(
      { length: 6 },
      (_, i) => `<meta property="og:image" content="/a.png#${i}">`,
    ).join("");
    const others = Array.from(
      { length: 6 },
      (_, i) => `<meta property="og:image" content="/p${i}.png">`,
    ).join("");
    expect(
      pageImages(`${spelled}<meta property="og:image" content="/a.png#0">${others}`, base).map((i) => i.raw),
    ).toEqual([
      "/a.png#0",
      "/a.png#1",
      "/a.png#2",
      "/a.png#3",
      "/p0.png",
      "/p1.png",
      "/p2.png",
      "/p3.png",
      "/p4.png",
    ]);

    const fx = await startWebFixture();
    closers.push(() => fx.close());
    fx.routes.set("/spelled", {
      headers: { "content-type": "text/html; charset=utf-8" },
      body: `<!doctype html><html><head><title>기사</title><meta property="og:image" content="/one.png#[redacted]"><meta property="og:image" content="/one.png"></head><body><article><p>${"글이에요. ".repeat(40)}</p></article></body></html>`,
    });
    const t2 = await start({ fixture: fx });
    const c = t2.app.conversations!.create(t2.f.users.owner.id);
    const r = await t2.send(
      c.id,
      t2.steps([{ call: "web_fetch", input: { url: "http://public.test/spelled" } }, { text: "끝" }]),
    );
    expect((r.outputs[0] as { imageHandle?: string }).imageHandle).toBe("w1");
  });

  it("raw-text end tags end only at HTML whitespace, / or >; comments end as HTML ends them", () => {
    const base = new URL("https://news.test/a.html");
    const real = `<meta property="og:image" content="/cover.png">`;
    const example = `<meta property='og:image' content='/example.png'>`;
    for (const name of ["style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "script"])
      for (const space of ["\u00a0", "\u2003", "\u3000", "\u000b"])
        expect(
          pageImages(`<${name}>a </${name}${space}${example} b</${name}>${real}`, base).map((i) => i.raw),
          `${name} U+${space.charCodeAt(0).toString(16)}`,
        ).toEqual(["/cover.png"]);
    // Ends of comments: `--!>`, the abrupt `<!-->` and `<!--->`.
    expect(pageImages(`<!-- a --!>${real}`, base).map((i) => i.raw)).toEqual(["/cover.png"]);
    expect(pageImages(`<!-->${real}`, base).map((i) => i.raw)).toEqual(["/cover.png"]);
    expect(pageImages(`<!--->${real}`, base).map((i) => i.raw)).toEqual(["/cover.png"]);
    // Names in ASCII case only; values trimmed of HTML whitespace only.
    expect(pageImages(`<META PROPERTY="OG:IMAGE" CONTENT=" /cover.png\n">`, base).map((i) => i.raw)).toEqual([
      "/cover.png",
    ]);
    expect(pageImages(`<meta property="og:image\u00a0" content="/x.png">`, base)).toEqual([]);
  });
});

describe("review r13 (#307)", () => {
  it("Serper: a viewer holding a picture with a space (form `+`, literal or %20) is no source; a too long page none", async () => {
    let answer: unknown = {};
    const t = await start({ serper: () => answer });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const search = t.steps([
      { call: "skill_search-google", input: { query: "산", type: "images" } },
      { call: "sources_list", input: {} },
      { text: "끝" },
    ]);
    const original = "https://img.test/my%20photo.jpg";
    for (const link of [
      "https://viewer.test/v?u=https://img.test/my+photo.jpg",
      "https://viewer.test/v?u=https%3A%2F%2Fimg.test%2Fmy+photo.jpg",
      // Decoded, the value holds a literal space.
      "https://viewer.test/v?u=https%3A%2F%2Fimg.test%2Fmy%20photo.jpg",
    ]) {
      answer = { images: [{ title: "A", imageUrl: original, link }] };
      const r = await t.send(c.id, search);
      expect(r.outputs[0], link).toEqual({ images: [] });
    }
    // A page address over 2048 characters is refused; its picture still counts against the other results.
    answer = {
      images: [
        {
          title: "Long",
          imageUrl: "https://img.test/long.jpg",
          link: `https://page.test/${"a".repeat(2100)}`,
        },
        { title: "B", imageUrl: "https://img.test/b.jpg", link: "https://page.test/b?u=img.test/long.jpg" },
      ],
    };
    const long = await t.send(c.id, search);
    expect(long.outputs[0]).toEqual({ images: [] });
    expect(
      t.db.$client.prepare("SELECT count(*) AS n FROM sources WHERE conversation_id = ?").get(c.id),
    ).toEqual({ n: 0 });
  });

  it("many ordinary comments are read in linear time", () => {
    const base = new URL("https://news.test/a.html");
    const page = (n: number) =>
      `${Array.from({ length: n }, (_, i) => `<!-- item ${i} --><li>항목 ${i}</li>`).join("")}<meta property="og:image" content="/cover.png">`;
    const html = page(10_000);
    const start = performance.now();
    expect(pageImages(html, base).map((i) => i.raw)).toEqual(["/cover.png"]);
    // Linear: a few milliseconds; a second search to the end per comment took seconds here.
    expect(performance.now() - start).toBeLessThan(400);
  });
});

describe("a page's declarations end at its first drawing (#315)", () => {
  const base = new URL("https://news.test/a.html");
  const M = `<meta property="og:image" content="/x.png">`;
  const raws = (html: string, xhtml = false) => pageImages(html, base, xhtml).map((i) => i.raw);

  it("text after a drawing's start is no declaration", () => {
    const forms = [
      `<svg><foreignObject><title>${M}</title></foreignObject></svg>`,
      `<svg><foreignObject><style>${M}</style></foreignObject></svg>`,
      `<svg><foreignObject><textarea>${M}</textarea></foreignObject></svg>`,
      `<svg><foreignObject><script>"${M}"</script></foreignObject></svg>`,
      `<svg><foreignObject><title></svg>${M}</title></foreignObject></svg>`,
      `<svg><p><title></svg>${M}</title>`,
      `<math><mtext><title>${M}</title></mtext></math>`,
      `<SVG viewBox="0 0 1 1"><desc>${M}</desc></SVG>`,
    ];
    for (const f of forms) {
      expect(raws(f), f).toEqual([]);
      expect(raws(f, true), f).toEqual([]);
      // The page's own declaration before it stays the only one, also against a kind that goes first.
      const secure = f.replace("og:image", "og:image:secure_url");
      expect(raws(`<meta property="og:image" content="/own.png">${secure}`), f).toEqual(["/own.png"]);
    }
  });

  it("a declaration before the first drawing is read as before; an empty one or its name in a value ends nothing", () => {
    expect(raws(`<head>${M}</head><body><svg><path d="M0 0"/></svg><p>글</p></body>`)).toEqual(["/x.png"]);
    expect(raws(`<svg/><math />${M}`)).toEqual(["/x.png"]);
    expect(raws(`<meta name="description" content="<svg><math>"><p title='<svg>'>${M}`)).toEqual(["/x.png"]);
    expect(raws(`<!-- <svg> --><title><svg></title><script>"<svg>"</script>${M}`)).toEqual(["/x.png"]);
    expect(raws(`<svgx>${M}`)).toEqual(["/x.png"]);
  });

  it("XHTML: a drawing's start with a prefix ends them too; in HTML such a name is no drawing", () => {
    for (const [name, ns] of [
      ["svg", "http://www.w3.org/2000/svg"],
      ["math", "http://www.w3.org/1998/Math/MathML"],
    ])
      // A prefix need not start with an ASCII letter.
      for (const p of ["s", "a-b.c", "_", "_s", "그림"]) {
        const f = `<${p}:${name} xmlns:${p}="${ns}"><${p}:title>${M}</${p}:title></${p}:${name}>`;
        expect(raws(f, true), f).toEqual([]);
        expect(raws(`${f}${M}`, true), f).toEqual([]);
        expect(raws(`<meta property="twitter:image" content="/own.png"/>${f}`, true), f).toEqual([
          "/own.png",
        ]);
        // Nothing is taken off the names to hide, and HTML reads as before.
        expect(
          pageImages(f, base, true, true).map((i) => i.raw),
          f,
        ).toEqual(["/x.png"]);
        expect(raws(f), f).toEqual(["/x.png"]);
        // … nor put on them: a title without a prefix is read there as text, as before.
        const own = `<${p}:${name}><title>${M.replace("/x.", "/y.")}</title></${p}:${name}>${M}`;
        expect(
          pageImages(own, base, true, true).map((i) => i.raw),
          own,
        ).toEqual(["/x.png"]);
        // A tag by another name takes nothing with it that was passed over before: the comment stays one.
        expect(raws(`<${p}:x <!-- >${M} -->`, true), f).toEqual(/^[a-z]/.test(p) ? ["/x.png"] : []);
        // An empty one, and other names, end nothing.
        expect(raws(`<${p}:${name} a="1"/>${M}`, true), f).toEqual(["/x.png"]);
        expect(raws(`<${p}:x${name}/><${p}:g></${p}:g><${name}:p></${name}:p>${M}`, true), f).toEqual([
          "/x.png",
        ]);
      }
  });

  it("XHTML: a drawing with such a prefix is a whole tag, and takes nothing else with it", () => {
    // A `<` is in no tag of XML: neither the first one here is (it is in a comment that HTML ends early), nor does its
    // quote reach over the drawing after it.
    for (const start of ["<svg>", "<_:svg>", "<m:math>"])
      expect(raws(`<!--> <_:svg a=' -->${start}${M}<p title='/>`, true), start).toEqual([]);
    expect(raws(`<_:svg a="<b>"${M}`, true)).toEqual(["/x.png"]);
    expect(raws(`<_:svg a=">" b='/>'>${M}`, true)).toEqual([]);
    expect(raws(`<_:svg a=">" b='>'/>${M}`, true)).toEqual(["/x.png"]);
  });

  it("XHTML: an empty drawing with such a prefix takes nothing off what is read, nor time", () => {
    // The last tag read (`MAX_TAGS`) is still the declaration: the drawing is not counted, as before #315.
    expect(raws(`${"<b>".repeat(199_999)}<_:svg/><그림:math/>${M}`, true)).toEqual(["/x.png"]);
    // Starts of drawings inside one tag: its attributes are read once, not once per start (24 s here otherwise).
    expect(raws(`${"<_:svg ".repeat(20_000)}/>${M}`, true)).toEqual(["/x.png"]);
  });

  it("an address left out as a candidate still counts where a title or site name spells it", async () => {
    const fx = await startWebFixture();
    closers.push(() => fx.close());
    const t = await start({ fixture: fx });
    const text = `<article><p>${"글이에요. ".repeat(40)}</p></article>`;
    const named = (shot: string) =>
      `<meta property="og:title" content="http://public.test/pics/${shot}.png"><meta property="og:site_name" content="public.test/pics/${shot}.png">`;
    const page = (path: string, body: string) =>
      fx.routes.set(path, {
        headers: { "content-type": "text/html; charset=utf-8" },
        body: `<!doctype html><html>${body}</html>`,
      });
    const drawing = `<svg><path d="M0 0"/></svg>`;
    page(
      "/after.html",
      `<head>${named("left-out")}</head><body>${drawing}<meta property="og:image" content="/pics/left-out.png">${text}</body>`,
    );
    // Six others after the drawing, of the kind that goes first: the page's own is the candidate, and counts too.
    const six = Array.from(
      { length: 6 },
      (_, i) => `<meta property="og:image:secure_url" content="/pics/other-${i}.png">`,
    ).join("");
    page(
      "/own.html",
      `<head>${named("own-shot")}<meta property="og:image" content="/pics/own-shot.png"></head><body>${drawing}${six}${text}</body>`,
    );
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(
      c.id,
      t.steps([
        { call: "web_fetch", input: { url: "http://public.test/after.html" } },
        { call: "web_fetch", input: { url: "http://public.test/own.html" } },
        { call: "sources_list", input: {} },
        { text: "끝" },
      ]),
    );
    for (const o of r.outputs) expect(JSON.stringify(o)).not.toMatch(/left-out|own-shot/);
    expect(r.outputs[0]).toMatchObject({ site: "public.test" });
    expect(r.outputs[0]).not.toHaveProperty("imageHandle");
    expect(r.outputs[1]).toMatchObject({ site: "public.test", imageHandle: "w1" });
  });
});

// ---------------------------------------------------------------------------------------------------- #328

/**
 * 답변 그림 조건 완화 (#328): whether to add a picture is the model's call; the server refuses only a turn whose user
 * message says no (`refusesPictures`), besides the exclusions it had — a youth account, a scheduled run, no decoder
 * (web/images.ts `denial`, the one decision of candidates, image search and the attach).
 */
describe("#328: pictures unless the turn refuses them", () => {
  const html = (head: string) =>
    `<!doctype html><html><head><meta charset="utf-8"><title>글</title>${head}</head><body><article><p>${"산은 높고 물은 깊다. ".repeat(20)}</p></article></body></html>`;
  /** search-google's image answer (a stand-in for Serper, recording calls): one result whose page is not the picture. */
  const serperOf =
    (calls: unknown[], imageUrl = "https://img.test/a.jpg", link = "https://page.test/a") =>
    (input: Record<string, unknown>) => {
      calls.push(input);
      return { images: [{ title: "산", imageUrl, link, source: "page.test" }] };
    };
  const search: FakeStep = { call: "skill_search-google", input: { query: "산", type: "images" } };
  const fetchPage: FakeStep = { call: "web_fetch", input: { url: IMAGE_PAGE.url } };
  const attach = (image: string, caption = "그림"): FakeStep => ({
    call: "web_image_attach",
    input: { image, caption },
  });
  const countPictures = (t: Awaited<ReturnType<typeof start>>) =>
    t.db.$client.prepare("SELECT count(*) AS n FROM web_images").get();
  /**
   * Tests of many end-to-end turns or tool lists (17 sentences, 11 refusals, four pictures twice, four scopes): allow
   * for a loaded machine — CI's runner went past vitest's default 5 s with the 17 turns (#330 review r2).
   */
  const MANY_TURNS_MS = 30_000;

  it(
    "C1: 17 sentences that refuse nothing — a handle, the image search runs, the attach stores the picture",
    async () => {
      const calls: unknown[] = [];
      const t = await start({ serper: serperOf(calls) });
      for (const text of NOT_REFUSALS) {
        said(text, [search, fetchPage, attach("$1.imageHandle"), { text: "[그림 1]" }]);
        const c = t.app.conversations!.create(t.f.users.owner.id);
        const r = await t.send(c.id, text);
        expect(r.run.status, text).toBe("done");
        expect(r.outputs[0], text).toMatchObject({ images: [{ imageHandle: "w1", domain: "page.test" }] });
        expect(r.outputs[1], text).toMatchObject({ imageHandle: "w2" });
        expect(r.outputs[2], text).toMatchObject({ figure: 1, marker: "[그림 1]" });
        expect(figuresOf(r.parts), text).toHaveLength(1);
      }
      // Every turn's image search ran (one paid call each).
      expect(calls).toHaveLength(NOT_REFUSALS.length);
      expect(countPictures(t)).toEqual({ n: NOT_REFUSALS.length });
    },
    MANY_TURNS_MS,
  );

  it("C1: an image search result's own picture is attached in a turn with no picture word", async () => {
    const calls: unknown[] = [];
    // The result's picture is the fixture's registered one (the fixture worker answers it — no network).
    const t = await start({ serper: serperOf(calls, IMAGE_PAGE.image!.url, "https://page.test/seongsan") });
    const text = "에펠탑은 어떻게 생겼어?";
    said(text, [search, attach("$0.images.0.imageHandle", "검색한 그림"), { text: "[그림 1]" }]);
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.send(c.id, text);
    expect(calls).toHaveLength(1);
    expect(r.outputs[0]).toMatchObject({ images: [{ imageHandle: "w1", domain: "page.test" }] });
    expect(r.outputs[1]).toMatchObject({ figure: 1, marker: "[그림 1]", width: 320, height: 200 });
    const [ref] = figuresOf(r.parts);
    expect(ref!.figure).toMatchObject({
      n: 1,
      caption: "검색한 그림",
      site: "page.test",
      pageUrl: "https://page.test/seongsan",
    });
  });

  it(
    "C2: the 11 refusals — no handle, no paid search, the attach refused; the next turn is not refused",
    async () => {
      const calls: unknown[] = [];
      const t = await start({ serper: serperOf(calls) });
      for (const text of REFUSALS) {
        said(text, [search, fetchPage, attach("w1"), { text: "끝" }]);
        const c = t.app.conversations!.create(t.f.users.owner.id);
        const r = await t.send(c.id, text);
        expect(r.outputs[0], text).toMatchObject({ error: "skill_not_allowed" });
        expect(r.outputs[1], text).not.toHaveProperty("imageHandle");
        expect(r.outputs[2], text).toMatchObject({ error: "web_image_refused" });
        expect(figuresOf(r.parts), text).toHaveLength(0);
      }
      expect(calls).toHaveLength(0);
      expect(countPictures(t)).toEqual({ n: 0 });
      // A refusal holds for its own turn: the next one in the same conversation may add a picture.
      const c = t.app.conversations!.create(t.f.users.owner.id);
      const first = await t.send(c.id, REFUSALS[0]!);
      expect(first.outputs[2]).toMatchObject({ error: "web_image_refused" });
      said("에펠탑은 어떻게 생겼어?", [fetchPage, attach("$0.imageHandle"), { text: "[그림 1]" }]);
      const next = await t.send(c.id, "에펠탑은 어떻게 생겼어?");
      expect(next.outputs[0]).toMatchObject({ imageHandle: "w1" });
      expect(next.outputs[1]).toMatchObject({ figure: 1 });
    },
    MANY_TURNS_MS,
  );

  it("C3: both tool descriptions say when to add pictures (a–e, and #657's order) and, where the attach tool is, what to do when it could not (f)", () => {
    // #657: the order of `pictures@2` (instructions.test.ts) — a refusal, then the user's wish, then nobody asked. The
    // limits on looking for a picture are in the last part only.
    const parts = [
      "Whether to add a picture, in this order: (1) ",
      "(2) When the user wants to see pictures",
      "(3) When nobody asked",
      "In every case: ",
    ].map((s) => WEB_IMAGE_WHEN.indexOf(s));
    expect(parts[0]).toBe(0);
    expect(parts).toEqual([...parts].sort((a, b) => a - b));
    const [refused, wanted, unasked, always] = parts.map((at, i) => WEB_IMAGE_WHEN.slice(at, parts[i + 1]));
    for (const [part, said] of [
      // (d) The server refuses only a turn that says no to pictures, not one that wants text only.
      [
        refused,
        [
          'None, and no search for one, when the user said not to add pictures (e.g. "사진 없이", "no pictures": the server refuses them then)',
          'or wants text only ("글로만")',
        ],
      ],
      // (a)
      [wanted, ["add them, in an answer that compares things too"]],
      // (b)
      [
        unasked,
        [
          "add one, and only when what one single thing looks like is the point of the answer: a place, a building, an artwork, a product, an animal or a plant",
          "None in an answer that compares two or more things, or whose point is a person's face, an opinion, numbers or steps",
          "First use an imageHandle from a page already read in this answer",
          "if none fits or it could not be added, make at most one image search in the answer",
          "if that gives none or you cannot search, answer without a picture",
          "Never read more pages to get one",
        ],
      ],
      [
        always,
        [
          "no decorative pictures and no two of the same thing", // (c)
          "only as many as the explanation needs",
          `at most ${WEB_IMAGE_LIMITS.perAnswer} per answer`, // (e)
          "You cannot see the pictures: say only what a picture was found for, and state no details of it",
        ],
      ],
    ] as [string, string[]][])
      for (const s of said) expect(part, s).toContain(s);
    expect(WEB_IMAGE_WHEN).not.toContain("clearly helps");
    expect(WEB_IMAGE_MISSED).toBe(
      "If the user wanted a picture and you could not add one, say so briefly in the answer.", // (f)
    );
    expect(WEB_IMAGE_ATTACH_TOOL.description).toContain(`${WEB_IMAGE_WHEN} ${WEB_IMAGE_MISSED}`);
    // Nor does the caption: the picture is not seen.
    const caption = (WEB_IMAGE_ATTACH_TOOL.input.caption as z.ZodType).description;
    for (const said of [WEB_IMAGE_ATTACH_TOOL.description, caption]) {
      expect(said).toMatch(/what the picture was found for/i);
      expect(said).not.toMatch(/what the picture shows/i);
    }
    // search-google: its description in a run with web_image_attach says (f) too; the plain one (runs without the
    // picture tool — a youth account, a scheduled run, no decoder) says (a–e) only. Nothing else differs.
    const withTool = SEARCH_GOOGLE_SKILL.pictureDescription!;
    expect(withTool).toContain(`${WEB_IMAGE_WHEN} ${WEB_IMAGE_MISSED}`);
    expect(SEARCH_GOOGLE_SKILL.description).toContain(WEB_IMAGE_WHEN);
    expect(SEARCH_GOOGLE_SKILL.description).not.toContain(WEB_IMAGE_MISSED);
    expect(withTool.replace(` ${WEB_IMAGE_MISSED}`, "")).toBe(SEARCH_GOOGLE_SKILL.description);
    for (const d of [SEARCH_GOOGLE_SKILL.description, withTool])
      expect(d).toContain(
        "Type images finds pictures for web_image_attach (refused in a run without that tool)",
      );
    for (const d of [WEB_IMAGE_ATTACH_TOOL.description, SEARCH_GOOGLE_SKILL.description, withTool])
      expect(d).not.toMatch(/only when the user asked/i);
  });

  it(
    "C3: what a run is registered — search-google says (f) exactly where web_image_attach is registered too",
    async () => {
      const t = await start({ serper: serperOf([]) });
      const owner = t.f.users.owner.id;
      const c = t.app.conversations!.create(owner);
      const turn = { userId: owner, conversationId: c.id, runId: "run-328-c3" };
      const search = "skill_search-google";
      // An adult's run with the decoder ready: both tools, both with (a–e) and (f).
      const adult = await t.listed(turn);
      expect(adult.has(WEB_IMAGE_ATTACH_TOOL.name)).toBe(true);
      expect(adult.get(WEB_IMAGE_ATTACH_TOOL.name)).toContain(WEB_IMAGE_MISSED);
      expect(adult.get(search)).toBe(SEARCH_GOOGLE_SKILL.pictureDescription);
      // A scheduled run's scope: no picture tool, so search-google says (a–e) only.
      const scheduled = await t.listed({ ...turn, skills: ["search-google"] });
      expect(scheduled.has(WEB_IMAGE_ATTACH_TOOL.name)).toBe(false);
      expect(scheduled.get(search)).toBe(SEARCH_GOOGLE_SKILL.description);
      // A youth account: the same.
      t.app.users!.setYouth(owner, true);
      const youth = await t.listed(turn);
      expect(youth.has(WEB_IMAGE_ATTACH_TOOL.name)).toBe(false);
      expect(youth.get(search)).toBe(SEARCH_GOOGLE_SKILL.description);
      // No decoder here: the same.
      const none = await start({ decoder: () => undefined, serper: serperOf([]) });
      const n = none.app.conversations!.create(none.f.users.owner.id);
      const plain = await none.listed({
        userId: none.f.users.owner.id,
        conversationId: n.id,
        runId: "run-328-c3n",
      });
      expect(plain.has(WEB_IMAGE_ATTACH_TOOL.name)).toBe(false);
      expect(plain.get(search)).toBe(SEARCH_GOOGLE_SKILL.description);
      for (const d of [scheduled.get(search), youth.get(search), plain.get(search)])
        expect(d).not.toContain(WEB_IMAGE_MISSED);
      // The virtual runs' tokens are gone: none valid, none still masked as a known secret (#330 review r2).
      expect(t.revokeVirtual()).toBe(0);
      expect(none.revokeVirtual()).toBe(0);
    },
    MANY_TURNS_MS,
  );

  it(
    "C3: one list decides once — a decoder gone just as its cached lookup expires still gives a consistent pair",
    async () => {
      // The decoder's clock: fixed, or (`stepping`) one millisecond further at every read — so within one tool list
      // the first look at the decoder is at the cached lookup's last valid moment and any later one just past it
      // (#330 review r2: the list looked twice, and the pair disagreed).
      let at = 1_000_000;
      let stepping = false;
      let gone = false;
      const t = await start({
        decoder: () => (gone ? undefined : fixtureImageDecoder()),
        clock: () => (stepping ? at++ : at),
        serper: serperOf([]),
      });
      const owner = t.f.users.owner.id;
      const c = t.app.conversations!.create(owner);
      const scope = { userId: owner, conversationId: c.id, runId: "run-328-r2" };
      const search = "skill_search-google";
      // Looked up (and checked) at `at` by `warm`: both tools, both with (f).
      const before = await t.listed(scope);
      expect(before.has(WEB_IMAGE_ATTACH_TOOL.name)).toBe(true);
      expect(before.get(search)).toBe(SEARCH_GOOGLE_SKILL.pictureDescription);
      // 60 s later exactly (the cached lookup's last valid moment) the decoder is gone; the clock steps from here.
      at += 60_000;
      gone = true;
      stepping = true;
      const mid = await t.listed(scope);
      stepping = false;
      expect(mid.has(WEB_IMAGE_ATTACH_TOOL.name)).toBe(true);
      expect(mid.get(WEB_IMAGE_ATTACH_TOOL.name)).toContain(WEB_IMAGE_MISSED);
      expect(mid.get(search)).toBe(SEARCH_GOOGLE_SKILL.pictureDescription);
      // The next list looks again, past the cache: the decoder is gone for both.
      const after = await t.listed(scope);
      expect(after.has(WEB_IMAGE_ATTACH_TOOL.name)).toBe(false);
      expect(after.get(search)).toBe(SEARCH_GOOGLE_SKILL.description);
      expect(t.revokeVirtual()).toBe(0);
    },
    MANY_TURNS_MS,
  );

  it("C4: without a decoder, a turn that asks gets no tool, no handle and no image search (no paid call)", async () => {
    const calls: unknown[] = [];
    const t = await start({ decoder: () => undefined, serper: serperOf(calls) });
    expect(t.app.mcp!.toolNamesFor(t.f.users.owner.id)).not.toContain(WEB_IMAGE_ATTACH_TOOL.name);
    const c = t.app.conversations!.create(t.f.users.owner.id);
    // `steps` adds "사진 보여줘": the turn asks.
    const r = await t.send(c.id, t.steps([search, fetchPage, { text: "글만 있어요." }]));
    expect(r.run.status).toBe("done");
    expect(r.outputs[0]).toMatchObject({ error: "skill_not_allowed" });
    expect(r.outputs[1]).not.toHaveProperty("imageHandle");
    expect(calls).toHaveLength(0);
    // Control: a web search (not images) of the same skill still runs.
    await t.send(c.id, t.steps([{ call: "skill_search-google", input: { query: "산" } }, { text: "끝" }]));
    expect(calls).toHaveLength(1);
  });

  it("C4: a scheduled run's scope or a run with no chat turn keeps no candidate and gets no image search; a normal turn does", async () => {
    const calls: unknown[] = [];
    const t = await start({ serper: serperOf(calls) });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    // A normal turn that asks for pictures, held open so its scope stays live.
    const id = await t.post(c.id, t.steps([{ text: "볼게요." }, { gate: "c4-scope" }, { text: "끝" }]));
    for (let i = 0; i < 200 && !t.app.runs!.get(id); i++) await new Promise((r) => setTimeout(r, 10));
    const turn = { userId: t.f.users.owner.id, conversationId: c.id, runId: id };
    // The same turn with a schedule's skill scope; and a deep-research step's scope (no run row, so no user message
    // to read) with a live token.
    const scheduled = { ...turn, skills: ["search-google"] };
    const research = { ...turn, runId: `research:${id}:q1` };
    t.issueVirtual(research);
    const images = t.app.mcp!.webImages!;
    const cand = {
      url: "https://img.test/c4.png",
      rawUrl: "https://img.test/c4.png",
      pageUrl: "https://page.test/c4",
    };
    expect(images.denial(scheduled)).toBe("web_not_allowed");
    expect(images.candidate(scheduled, cand)).toBeUndefined();
    expect(images.denial(research)).toBe("web_image_refused");
    expect(images.candidate(research, cand)).toBeUndefined();
    // Image search with the scheduled run's token: refused before the skill runs.
    expect(await t.raw(scheduled, "skill_search-google", { query: "산", type: "images" })).toContain(
      "skill_not_allowed",
    );
    expect(calls).toHaveLength(0);
    // Control: the same turn in its own scope may — the same candidate is kept, the same search runs.
    expect(images.denial(turn)).toBeUndefined();
    expect(images.candidate(turn, cand)).toBe("w1");
    expect(await t.raw(turn, "skill_search-google", { query: "산", type: "images" })).toContain(
      '"imageHandle":"w2"',
    );
    expect(calls).toHaveLength(1);
    releaseGate("c4-scope");
    await t.wait(id);
    // The research step's token is gone too (#330 review r2).
    expect(t.revokeVirtual()).toBe(0);
  });

  it(
    "C5: a distinct fourth valid picture is web_image_limit, asked or not; the same handle again is its figure",
    async () => {
      const fx = await startWebFixture();
      closers.push(() => fx.close());
      const t = await start({ fixture: fx });
      for (const n of [1, 2, 3, 4]) {
        fx.routes.set(`/c5-${n}.html`, {
          headers: { "content-type": "text/html; charset=utf-8" },
          body: html(`<meta property="og:image" content="/c5-${n}.png">`),
        });
        fx.routes.set(`/c5-${n}.png`, {
          headers: { "content-type": "image/png" },
          body: solidPng(100 + n * 10, 90, [n * 50, 90, 140]),
        });
      }
      const turn: FakeStep[] = [
        ...[1, 2, 3, 4].map((n) => ({
          call: "web_fetch",
          input: { url: `http://public.test/c5-${n}.html` },
        })),
        ...[0, 1, 2, 3].map((i) => attach(`$${i}.imageHandle`, `그림 ${i + 1}`)),
        attach("$0.imageHandle", "그림 1"),
        { text: "[그림 1]\n\n[그림 2]\n\n[그림 3]" },
      ];
      for (const text of ["에펠탑은 어떻게 생겼어?", "사진 4장 보여줘"]) {
        said(text, turn);
        const c = t.app.conversations!.create(t.f.users.owner.id);
        const r = await t.send(c.id, text);
        expect(
          r.outputs.slice(0, 4).map((o) => o.imageHandle),
          text,
        ).toEqual(["w1", "w2", "w3", "w4"]);
        expect(r.outputs.slice(4, 7), text).toMatchObject([{ figure: 1 }, { figure: 2 }, { figure: 3 }]);
        expect(r.outputs[7], text).toMatchObject({ error: "web_image_limit" });
        expect(r.outputs[8], text).toMatchObject({ figure: 1 });
        expect(figuresOf(r.parts), text).toHaveLength(WEB_IMAGE_LIMITS.perAnswer);
      }
      expect(fx.leaks).toEqual([]);
    },
    MANY_TURNS_MS,
  );
});

// ------------------------------------------------------------------------- the convention's template (#367 T2, T3)

describe("a picture's caption and an earlier build (#608)", () => {
  it("#608: a registered value in a caption is masked in the stored answer; one registered later in every answer sent after", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const early = `SynthCaption${crypto.randomUUID().slice(0, 8)}`;
    const later = `SynthLater${crypto.randomUUID().slice(0, 8)}`;
    closers.push(() => [early, later].forEach((s) => knownSecrets.remove(s)));
    knownSecrets.add(early, { fresh: true });
    // The model writes it: a turn registered by name, so the value is not in the user's message (masked on its own).
    NAMED.set("caption608", [
      { call: "web_fetch", input: { url: IMAGE_PAGE.url } },
      { call: "web_image_attach", input: { image: "$0.imageHandle", caption: `${early} 그리고 ${later}` } },
      { text: "[그림 1]" },
    ]);
    closers.push(() => NAMED.delete("caption608"));
    const r = await t.send(c.id, "/named caption608");
    const row = t.db.$client.prepare("SELECT caption FROM web_images").get() as { caption: string };
    for (const caption of [figuresOf(r.parts)[0]!.figure!.caption, row.caption])
      expect(caption).toBe(`${KNOWN_PLACEHOLDER} 그리고 ${later}`);
    knownSecrets.add(later, { fresh: true });
    const again = await t.api(t.f.cookies.owner, "GET", `/api/conversations/${c.id}/messages`);
    expect(again.statusCode).toBe(200);
    const [ref] = again.json<{ items: Message[] }>().items.flatMap((m) => figuresOf(m.parts));
    expect(ref!.figure!.caption).toBe(`${KNOWN_PLACEHOLDER} 그리고 ${KNOWN_PLACEHOLDER}`);
    // The picture itself is still there: only the words are masked (the screen shows them as they are, web-figure.test.ts).
    expect(ref!.fileId).not.toBe("");
  });

  it("#608: a build from before the pictures reads the answer, a share and a fork of it: the file, without the figure", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    await t.send(c.id, "/cite image 사진 보여줘");
    const share = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${c.id}/shares`, {
      target: { audience: "users", userIds: [t.f.users.shared.id] },
      mode: "live",
    });
    const { id } = share.json<{ id: string }>();
    const view = await t.api(t.f.cookies.shared, "GET", `/api/shares/${id}/view`);
    const fork = await t.api(t.f.cookies.shared, "POST", `/api/shares/${id}/fork`, {});
    expect(fork.statusCode, fork.body).toBe(201);
    const copy = fork.json<{ conversation: { id: string } }>().conversation.id;
    const lists = [
      await t.api(t.f.cookies.owner, "GET", `/api/conversations/${c.id}/messages`),
      await t.api(t.f.cookies.shared, "GET", `/api/conversations/${copy}/messages`),
    ];
    // This build has the figure in all three.
    for (const r of [...lists, view]) expect(r.body).toContain('"figure":{');

    // `file_ref` as it was before #307, kept here; the other parts as they are.
    const BeforeFile = z.object({
      type: z.literal("file_ref"),
      fileId: z.string(),
      name: z.string().optional(),
    });
    const others = MessagePartSchema.options.filter((o) => !partNames(o).includes("file_ref"));
    const BeforeMessage = Message.extend({ parts: z.array(z.union([BeforeFile, ...others])) });
    const answers = [
      ...lists.map((r) => BeforeMessage.array().parse(r.json<{ items: unknown }>().items)),
      SharedView.extend({ messages: z.array(BeforeMessage) }).parse(view.json()).messages,
    ].map((messages) => messages.filter((m) => m.role === "assistant").at(-1)!);
    expect(answers).toHaveLength(3);
    for (const { parts } of answers) {
      expect(parts.filter((p) => p.type === "file_ref")).toEqual([
        {
          type: "file_ref",
          fileId: expect.stringMatching(/./),
          name: expect.stringMatching(/^web-image-.*\.png$/),
        },
      ]);
      expect(parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("")).toContain("[그림 1]");
    }
  });
});

// ---------------------------------------------------------------------------------------------------- real ffmpeg

const realTools =
  process.platform === "darwin" ? speechTools(process.env.TEST_AUDIO_FFMPEG, "/nonexistent-data") : undefined;
const realIt = realTools ? it : it.skip;

describe("the sandboxed decoder (macOS with ffmpeg)", () => {
  /** A test input made by the unsandboxed ffmpeg from a PNG (`ext`: jpg or webp); undefined when it cannot. */
  const convert = (png: Buffer, ext: string): Buffer | undefined => {
    const d = tmp();
    fs.writeFileSync(path.join(d, "in.png"), png);
    const r = spawnSync(realTools!.ffmpeg.exe, ["-nostdin", "-v", "error", "-i", "in.png", `out.${ext}`], {
      cwd: d,
    });
    return r.status === 0 ? fs.readFileSync(path.join(d, `out.${ext}`)) : undefined;
  };

  realIt(
    "re-encodes PNG, JPEG and WebP anew within 1600 px, refuses a broken one, passes its readiness check",
    async () => {
      const dataDir = tmp();
      const decoder = sandboxedImageDecoder({ dataDir, ffmpegPath: process.env.TEST_AUDIO_FFMPEG })!;
      expect(await decoder.ready()).toBe(true);
      const big = solidPng(2400, 1200, [200, 100, 50]);
      expect(await decoder.reencode({ kind: "png", bytes: big, width: 2400, height: 1200 })).toMatchObject({
        ok: true,
        kind: "png",
        width: 1600,
        height: 800,
      });
      const jpg = convert(solidPng(1000, 3000, [10, 200, 30]), "jpg")!;
      const j = checkSource(jpg, "jpg");
      expect(j.ok).toBe(true);
      if (j.ok)
        expect(await decoder.reencode(j)).toMatchObject({ ok: true, kind: "jpg", width: 534, height: 1600 });
      const webp = convert(solidPng(300, 200, [10, 20, 200]), "webp");
      if (webp) {
        const w = checkSource(webp, "webp");
        expect(w.ok).toBe(true);
        if (w.ok)
          expect(await decoder.reencode(w)).toMatchObject({ ok: true, kind: "png", width: 300, height: 200 });
      }
      const broken = Buffer.from(solidPng(200, 200, [1, 2, 3]));
      // Corrupt the compressed pixels (the structure stays valid: only a real decode can tell).
      const idat = broken.indexOf("IDAT", 0, "latin1");
      broken.fill(0x41, idat + 8, idat + 30);
      expect((await decoder.reencode({ kind: "png", bytes: broken, width: 200, height: 200 })).ok).toBe(
        false,
      );
      // Its working folders are gone.
      expect(fs.readdirSync(path.join(dataDir, "web-image-scratch"))).toEqual([]);
    },
    60_000,
  );
});
