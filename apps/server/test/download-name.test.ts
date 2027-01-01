import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CSRF_HEADER, type CreatePublicLinkResponse, type UploadedFile } from "@agentlee/shared";
import { buildApp } from "../src/app.js";
import { attachment } from "../src/artifacts/serve.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { knownSecrets } from "../src/secrets/known.js";
import { createFamily } from "./helpers/permission-matrix.js";

/**
 * The name of a downloaded file (#292): checked once it is complete — cleaned, cut and with its extension. One that
 * holds a registered secret goes as the fixed `artifact.<ext>`; the file itself always goes. Synthetic values only.
 */

const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});
const register = (...values: string[]) => {
  for (const v of values) {
    knownSecrets.add(v);
    closers.push(() => knownSecrets.remove(v));
  }
};
const FIXED = (ext: string) => `attachment; filename="artifact.${ext}"; filename*=UTF-8''artifact.${ext}`;

describe("the name in Content-Disposition (#292)", () => {
  for (const [what, title, secret] of [
    [
      "the complete name, a refused character replaced",
      "메모 synthetic:download?key",
      "synthetic_download_key",
    ],
    ["the name with its extension only", "synthetic-download-key", "download-key.md"],
    ["the whole name only (percent-encoded twice in the title)", "%2573ynthetic-key-1", "synthetic-key-1"],
    ["the ASCII fallback only", "synthetic%download;key", "synthetic_download_key"],
    ["the percent-encoded name only", "키-synthetic", "%ED%82%A4-synthetic"],
    [
      "the percent-encoded name only, as it is sent (RFC 5987)",
      "synthetic(키)'",
      "synthetic%28%ED%82%A4%29%27",
    ],
    ["the name as it is cut (100 characters)", `${"가".repeat(80)}synthetic-cut-key-01!`, "cut-key-01.md"],
  ] as const)
    it(`${what} holds a registered secret: the fixed name`, () => {
      const before = attachment(title, "md");
      expect(before).not.toBe(FIXED("md"));
      register(secret);
      expect(attachment(title, "md")).toBe(FIXED("md"));
    });

  it("the fixed name registered too: no name at all — and only for a name that holds a secret", () => {
    register("synthetic-download-key", "artifact.md");
    expect(attachment("synthetic-download-key", "md")).toBe("attachment");
    expect(attachment("", "md")).toBe("attachment");
    // Another extension's fixed name is not the registered one.
    expect(attachment("synthetic-download-key", "pdf")).toBe(FIXED("pdf"));
    expect(attachment("note", "md")).toBe(`attachment; filename="note.md"; filename*=UTF-8''note.md`);
  });

  it("RFC 5987: what `encodeURIComponent` leaves is percent-encoded too, and reads back as the same name (#706)", () => {
    const sent = attachment("(가)'s !~-_. b", "md", true);
    expect(sent).toBe(
      `attachment; filename="(__) (_)'s !~-_. b.md"; filename*=UTF-8''%28%EC%9D%BC%EB%B6%80%29%20%28%EA%B0%80%29%27s%20!~-_.%20b.md`,
    );
    expect(decodeURIComponent(sent.split("UTF-8''")[1]!)).toBe("(일부) (가)'s !~-_. b.md");
    // `*` is replaced in a title before this.
    expect(attachment("a*b", "md")).toBe(`attachment; filename="a_b.md"; filename*=UTF-8''a_b.md`);
  });

  it("only a part of a secret in the name: as it is", () => {
    register("synthetic-download-key.md.and-more");
    expect(attachment("synthetic-download-key", "md")).toBe(
      `attachment; filename="synthetic-download-key.md"; filename*=UTF-8''synthetic-download-key.md`,
    );
  });

  it("the header's fixed words are not checked, alone or with the name after them (decision: the name only)", () => {
    register(
      "attachment",
      "inline; filename=",
      "filename*=UTF-8''",
      'attachment; filename="note',
      'inline; filename="note',
      "UTF-8''note.md",
      'note.md"; filename',
    );
    const h = attachment("note", "md");
    expect(h).toBe(`attachment; filename="note.md"; filename*=UTF-8''note.md`);
  });

  it("a name that holds none: exactly what it was (Korean, over 100, symbols, emoji, nothing)", () => {
    register("synthetic-unrelated-key");
    const ga = encodeURIComponent("가");
    for (const [title, ext, header] of [
      ["Report 1", "pdf", `attachment; filename="Report 1.pdf"; filename*=UTF-8''Report%201.pdf`],
      ["가 a", "md", `attachment; filename="_ a.md"; filename*=UTF-8''${ga}%20a.md`],
      [
        "가".repeat(130),
        "html",
        `attachment; filename="${"_".repeat(100)}.html"; filename*=UTF-8''${ga.repeat(100)}.html`,
      ],
      [
        'a/b\\c:"d"%;(e)\'\r\n.',
        "csv",
        `attachment; filename="a_b_c_d___(e)'_..csv"; filename*=UTF-8''a_b_c_d_%25%3B%28e%29%27_..csv`,
      ],
      [
        "😀".repeat(101),
        "svg",
        `attachment; filename="${"__".repeat(100)}.svg"; filename*=UTF-8''${"%F0%9F%98%80".repeat(100)}.svg`,
      ],
      ["\ud800x", "txt", `attachment; filename="_x.txt"; filename*=UTF-8''%EF%BF%BDx.txt`],
      ["", "png", FIXED("png")],
    ] as const)
      expect(attachment(title, ext)).toBe(header);
  });
});

describe("every download sends the checked name, and the same file (#292)", () => {
  const LOCAL = { host: "localhost:3000" };
  const WRITE = { ...LOCAL, origin: "http://localhost:3000", [CSRF_HEADER]: "1" };

  async function start() {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-download-name-")));
    closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const app = await buildApp(
      loadConfig({
        NODE_ENV: "test",
        DATA_DIR: path.join(dir, "data"),
        MASTER_KEY_PATH: path.join(dir, "keys", "master.key"),
        PUBLIC_LINKS_ENABLED: "1",
      }),
      {
        db: createTestDb(),
        logger: false,
        rescrub: { delayMs: 3_600_000 },
        renderer: {
          render: async (job) => ({
            ok: true,
            body: Buffer.from(`fake-${job.format}`),
            type: job.format === "png" ? "image/png" : "application/pdf",
          }),
        },
      },
    );
    closers.push(() => app.close());
    const f = await createFamily(app);
    const cookie = f.cookies.owner;
    const conversationId = app.conversations!.create(f.users.owner.id).id;
    const get = (url: string, headers: Record<string, string> = {}) =>
      app.inject({ url, headers: { ...LOCAL, cookie, ...headers } });
    return { app, f, cookie, conversationId, get };
  }

  /** The answer before the value is registered, then after: the same status and bytes, the fixed name, no value. */
  async function renamed(
    ask: () => Promise<{ statusCode: number; rawPayload: Buffer; headers: Record<string, unknown> }>,
    secret: string,
    want: { status?: number; header: string },
  ) {
    const before = await ask();
    expect(before.statusCode).toBe(want.status ?? 200);
    expect(decodeURIComponent(String(before.headers["content-disposition"]))).toContain(secret);
    knownSecrets.add(secret);
    try {
      const after = await ask();
      expect(after.statusCode).toBe(before.statusCode);
      expect(after.rawPayload.equals(before.rawPayload)).toBe(true);
      expect(after.headers["content-type"]).toBe(before.headers["content-type"]);
      expect(after.headers["content-disposition"]).toBe(want.header);
    } finally {
      knownSecrets.remove(secret);
    }
  }

  it("an artifact: the original, its page, PNG and PDF — in the app and through a public link", async () => {
    const { app, f, cookie, conversationId, get } = await start();
    const { artifact } = app.artifacts!.create(
      { userId: f.users.owner.id, conversationId, runId: crypto.randomUUID() },
      { kind: "svg", title: "synthetic:download:key", content: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
    );
    const md = app.artifacts!.create(
      { userId: f.users.owner.id, conversationId, runId: crypto.randomUUID() },
      { kind: "markdown", title: "synthetic:download:key", content: "본문" },
    ).artifact;
    const link = async (id: string) => {
      const r = await app.inject({
        method: "POST",
        url: `/api/artifacts/${id}/public-links`,
        headers: { ...WRITE, cookie },
        payload: { version: 1 },
      });
      expect(r.statusCode, r.body).toBe(201);
      return r.json<CreatePublicLinkResponse>().path;
    };
    const visit = (url: string) => app.inject({ url, headers: LOCAL });
    const [svgLink, mdLink] = [await link(artifact.id), await link(md.id)];
    for (const [ask, ext] of [
      [() => get(`/a/${artifact.id}/v/1/download`), "svg"],
      [() => get(`/a/${artifact.id}/v/1/png`), "png"],
      [() => get(`/a/${md.id}/v/1/download?format=html`), "html"],
      [() => get(`/a/${md.id}/v/1/pdf`), "pdf"],
      [() => visit(`${svgLink}/download`), "svg"],
      [() => visit(`${svgLink}/download?format=png`), "png"],
      [() => visit(`${mdLink}/download?format=html`), "html"],
      [() => visit(`${mdLink}/download?format=pdf`), "pdf"],
    ] as const)
      await renamed(ask, `synthetic_download_key.${ext}`, { header: FIXED(ext) });
  });

  it("a file: downloaded, shown in the page, and a byte range of it", async () => {
    const { app, cookie, conversationId, get } = await start();
    const up = async (name: string, body: Buffer) => {
      const r = await app.inject({
        method: "POST",
        url: `/api/conversations/${conversationId}/files`,
        headers: {
          ...WRITE,
          cookie,
          "content-type": "application/octet-stream",
          "x-file-name": encodeURIComponent(name),
          "x-upload-id": crypto.randomUUID(),
        },
        payload: body,
      });
      expect(r.statusCode, r.body).toBe(201);
      return `/api/files/${r.json<UploadedFile>().id}/content`;
    };
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(64, 1),
    ]);
    // A colon stays in the stored name and is replaced in the download's: the value is complete there only.
    const url = await up("synthetic:download:key.png", png);
    const secret = "synthetic_download_key.png";
    const inline = FIXED("png").replace("attachment", "inline");
    await renamed(() => get(url), secret, { header: FIXED("png") });
    await renamed(() => get(`${url}?inline=1`), secret, { header: inline });
    await renamed(() => get(`${url}?inline=1`, { range: "bytes=2-9" }), secret, {
      status: 206,
      header: inline,
    });
    // A plain name, downloaded and shown in the page: as it was, whatever fixed words are registered.
    const plain = await up("사진 1.png", png);
    register("attachment", "inline; filename=", 'inline; filename="__ 1', "synthetic-unrelated-key");
    const names = `filename="__ 1.png"; filename*=UTF-8''${encodeURIComponent("사진 1.png")}`;
    expect((await get(plain)).headers["content-disposition"]).toBe(`attachment; ${names}`);
    expect((await get(`${plain}?inline=1`)).headers["content-disposition"]).toBe(`inline; ${names}`);
  });
});
