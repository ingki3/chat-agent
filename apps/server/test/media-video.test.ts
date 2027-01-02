import type { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CSRF_HEADER,
  DEFAULT_MEDIA_SETTINGS,
  FILE_LIMITS,
  type MediaSettings,
  type Run,
  VideoJob,
  VideoJobRefusal,
} from "@agentlee/shared";
import { MEDIA_TOOLS, VIDEO_GENERATE_TOOL } from "@agentlee/mcp-tools/media";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb, openDb, runMigrations } from "../src/db/client.js";
import { compose } from "../src/notifications/compose.js";
import { boundMicros, videoCostBound, videoPricing } from "../src/media/cost.js";
import { FIXTURE_OPENROUTER_KEY_PREFIX, fixtureMp4, fixtureOpenRouterFetch } from "../src/media/fixture.js";
import {
  fetchCatalog,
  MEDIA_CATALOG_URLS,
  OPENROUTER_IMAGES_URL,
  OPENROUTER_VIDEOS_URL,
  videoPriceText,
  VIDEO_JOB_ID,
  videoContentUrl,
  videoGet,
  videoStatusUrl,
} from "../src/media/openrouter.js";
import { UNCHECKED } from "../src/media/reference.js";
import { stripImage } from "../src/media/strip.js";
import type { Upright } from "../src/media/upright.js";
import { VideoError, VideoJobs } from "../src/media/video-jobs.js";
import {
  isPlanError,
  lengthsOf,
  planVideo,
  replanVideo,
  videoModelVerdict,
  videoRecordOf,
} from "../src/media/video-plan.js";
import {
  fixtureVideoProbe,
  KNOWN_GOOD_MP4,
  judgeVideoProbe,
  sandboxedVideoProbe,
  videoProbeOptions,
  type VideoProbe,
} from "../src/media/video-probe.js";
import { knownSecrets } from "../src/secrets/known.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime } from "../src/runtime/fake.js";
import { NEW_VIDEO_MODELS, VIDEO_MODELS_BEFORE } from "./fixtures/video-models.js";
import { createFamily } from "./helpers/permission-matrix.js";
import crypto from "node:crypto";
import { SettingsStore } from "../src/db/settings-store.js";
import { OPENROUTER_KEY_SETTING } from "../src/media/keys.js";
import { newestJob } from "../../web/src/chat/video-card.js";

/** The texts last looked through at length, as they were given. */
const asked = vi.hoisted(() => ({ texts: [] as readonly unknown[] }));
vi.mock("../src/secrets/egress.js", async (original) => {
  const real = await original<typeof import("../src/secrets/egress.js")>();
  return {
    ...real,
    longTextsCarrySecret: (...a: Parameters<typeof real.longTextsCarrySecret>) => {
      asked.texts = a[0];
      return real.longTextsCarrySecret(...a);
    },
  };
});

vi.setConfig({ testTimeout: 60_000 });

/**
 * 영상 생성 (#238 stage 3): `video_generate` makes a confirmation card only; the owner's approval reserves the bound
 * and submits; the engine polls, downloads, checks and stores — against a fake job server (pending → in_progress →
 * completed / failed / expired), with synthetic keys only. Never the network.
 */

const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const LOCAL = { host: "localhost:3000" };
const WRITE = { ...LOCAL, origin: "http://localhost:3000", [CSRF_HEADER]: "1" };
const KEY = `${FIXTURE_OPENROUTER_KEY_PREFIX}-synthetic-0000000000000000000000vid`;
const rid = (n: number) => `gen-vid-17894808${String(n).padStart(2, "0")}-Ab3dEf9hIjKlMnOpQrSt`;

function tmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-media-video-")));
  closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Veo 3.1 Fast's shape (the real catalog, 2026-11-26): sound variants, tiers, 4K. */
const VEO = {
  id: "test/veo",
  name: "Test Veo",
  supported_durations: [4, 6, 8],
  supported_resolutions: ["720p", "1080p", "4K"],
  supported_aspect_ratios: ["16:9", "9:16"],
  generate_audio: true,
  pricing_skus: {
    duration_seconds_with_audio: "0.12",
    duration_seconds_with_audio_4k: "0.30",
    duration_seconds_without_audio: "0.10",
    duration_seconds_with_audio_720p: "0.10",
    duration_seconds_without_audio_4k: "0.25",
    duration_seconds_without_audio_720p: "0.08",
  },
};
/** 8 s at 720p: the dearest SKU that may apply ($0.12/s, unsuffixed with sound) × 8 × 1.2. */
const VEO_8S_MICROS = 1_152_000;

type Req = { url: string; method: string; body: Record<string, unknown> | undefined; raw?: unknown };

/** A fake job server; every behaviour can be replaced. */
function fakeServer(
  o: {
    catalog?: () => Record<string, unknown>[];
    submit?: (body: Record<string, unknown>, n: number) => Response | Promise<Response>;
    poll?: (id: string, n: number) => Response | Promise<Response>;
    content?: (id: string) => Response | Promise<Response>;
    /** The picture the image model answers with (default: the fixture's 64×64 PNG). */
    image?: () => Buffer | undefined;
  } = {},
) {
  const requests: Req[] = [];
  const polls = new Map<string, number>();
  let submits = 0;
  const fixture = fixtureOpenRouterFetch();
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    requests.push({ url, method: init?.method ?? "GET", body, raw: init?.body });
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${KEY}`)
      return Response.json({ error: { code: 401 } }, { status: 401 });
    if (url === MEDIA_CATALOG_URLS.video) return Response.json({ data: (o.catalog ?? (() => [VEO]))() });
    const image = init?.method === "POST" && url === OPENROUTER_IMAGES_URL ? o.image?.() : undefined;
    if (image)
      return Response.json({ data: [{ b64_json: image.toString("base64") }], usage: { cost: 0.04 } });
    if (init?.method === "POST" && url === OPENROUTER_VIDEOS_URL) {
      submits += 1;
      return o.submit
        ? o.submit(body ?? {}, submits)
        : Response.json({ id: rid(submits), status: "pending" }, { status: 202 });
    }
    const m = /^https:\/\/openrouter\.ai\/api\/v1\/videos\/([^/?]+)(\/content\?index=0)?$/.exec(url);
    if (m && !m[2]) {
      const n = (polls.get(m[1]!) ?? 0) + 1;
      polls.set(m[1]!, n);
      if (o.poll) return o.poll(m[1]!, n);
      return n === 1
        ? Response.json({ id: m[1], status: "in_progress", progress: 40 })
        : Response.json({ id: m[1], status: "completed", usage: { cost: 0.8, is_byok: false } });
    }
    if (m && m[2])
      return o.content
        ? o.content(m[1]!)
        : new Response(new Uint8Array(fixtureMp4()), { headers: { "content-type": "video/mp4" } });
    return fixture(input, init);
  }) as typeof fetch;
  return {
    fetchImpl,
    requests,
    posts: () => requests.filter((r) => r.method === "POST" && r.url === OPENROUTER_VIDEOS_URL),
  };
}

const videoOn = (more: Partial<MediaSettings> = {}): MediaSettings => {
  const s = structuredClone(DEFAULT_MEDIA_SETTINGS);
  s.kinds.video = { enabled: true, model: "test/veo" };
  return { ...s, ...more };
};

async function start(
  o: {
    server?: ReturnType<typeof fakeServer>;
    probe?: () => VideoProbe | undefined;
    engine?: boolean;
    limits?: ConstructorParameters<typeof VideoJobs>[0]["limits"];
    clock?: { t: number };
    /** A database file (WAL) instead of the in-memory one — a second connection can then hold its lock. */
    dbFile?: boolean;
    upright?: () => Upright | undefined;
  } = {},
) {
  const dataDir = path.join(tmp(), "data");
  const registry = new RuntimeRegistry();
  registry.register(new FakeRuntime({ runTools: true }));
  const db = o.dbFile
    ? (() => {
        const d = openDb(path.join(tmp(), "state.sqlite"));
        runMigrations(d);
        closers.push(() => d.$client.close());
        return d;
      })()
    : createTestDb();
  const server = o.server ?? fakeServer();
  const clock = o.clock;
  const app = await buildApp(
    loadConfig({
      NODE_ENV: "test",
      DATA_DIR: dataDir,
      MASTER_KEY_PATH: path.join(tmp(), "master.key"),
      OPENROUTER_API_KEY: KEY,
    }),
    {
      db,
      runtimes: registry,
      runs: { flushMs: 0 },
      media: {
        fetchImpl: server.fetchImpl,
        sleep: async () => {},
        ...(o.upright ? { upright: o.upright } : {}),
        ...(clock ? { now: () => clock.t } : {}),
        video: {
          start: o.engine ?? true,
          probe: o.probe ?? (() => fixtureVideoProbe()),
          // The engine is driven by hand (`tick`): no timer fires on its own.
          limits: { tickMs: 3_600_000, ...o.limits },
        },
      },
    },
  );
  closers.push(() => app.close());
  await app.ready();
  const f = await createFamily(app);
  app.media!.settings.set(videoOn());
  const api = (cookie: string, method: "POST" | "GET", url: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      headers: { ...WRITE, cookie, ...(payload === undefined ? {} : { "content-type": "application/json" }) },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const send = async (conversationId: string, text: string) => {
    const res = await api(f.cookies.owner, "POST", `/api/conversations/${conversationId}/messages`, { text });
    expect(res.statusCode, res.body).toBe(201);
    const runId = (res.json() as { run: Run }).run.id;
    for (let i = 0; i < 2000 && app.runs!.get(runId)!.endedAt === null; i++)
      await new Promise((r) => setTimeout(r, 10));
    return app.runs!.get(runId)!;
  };
  /** A run of the owner that is still open (the tool works only for an open run). */
  const scopeOf = async (conversationId?: string) => {
    const conv = conversationId ?? app.conversations!.create(f.users.owner.id).id;
    const r = await send(conv, "안녕");
    db.$client.prepare("UPDATE runs SET ended_at = NULL WHERE id = ?").run(r.id);
    return { userId: f.users.owner.id, conversationId: conv, runId: r.id };
  };
  const video = app.media!.video;
  const card = async (
    input: Record<string, unknown> = { prompt: "노을 진 바다 위 작은 배" },
    conv?: string,
  ) => {
    const scope = await scopeOf(conv);
    const r = await app.media!.tools.run("video", scope, input);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const jobId = (r as { output: { jobId: string } }).output.jobId;
    return { scope, jobId, output: (r as { output: Record<string, unknown> }).output };
  };
  const approve = (id: string, version: number, cookie = f.cookies.owner, firstFrameFileId?: string) =>
    api(cookie, "POST", `/api/video-jobs/${id}/approve`, {
      version,
      ...(firstFrameFileId === undefined ? {} : { firstFrameFileId }),
    });
  const job = (id: string) => video.get(id)!;
  const usage = () =>
    db.$client
      .prepare(
        "SELECT run_id, media_settlement s, estimated_cost_micros e, priced_cost_micros p, created_at c FROM usage_records WHERE purpose = 'media'",
      )
      .all() as { run_id: string; s: string; e: number; p: number | null; c: number }[];
  /** Polls until the job ends (or `n` passes), each pass a tick of the engine. */
  /** Every running job and every waiting notification due now (the engine's state is the rows). */
  const dueNow = () =>
    db.$client
      .prepare(
        "UPDATE video_jobs SET next_at = CASE WHEN next_at IS NULL THEN NULL ELSE 0 END, notify_next_at = CASE WHEN notify_next_at IS NULL THEN NULL ELSE 0 END",
      )
      .run();
  const due = (id: string) =>
    db.$client.prepare("SELECT next_at AS at, failures FROM video_jobs WHERE id = ?").get(id) as {
      at: number;
      failures: number;
    };
  const drive = async (id: string, n = 10) => {
    for (let i = 0; i < n; i++) {
      await video.tick();
      await video.idle();
      if (["done", "failed", "expired", "dismissed"].includes(job(id).status)) break;
      // Every job (and notification) is due again at once.
      dueNow();
    }
    return job(id);
  };
  return { app, db, f, api, server, video, card, approve, job, usage, drive, dueNow, due, scopeOf, dataDir };
}

// ---------------------------------------------------------------- the bound and the options (pure)

describe("video cost bound (review item 1)", () => {
  it("takes the dearest per-second SKU that may apply: sound variants, the tier's own and the unsuffixed ones", () => {
    expect(videoCostBound(VEO.pricing_skus, { resolution: "720p", durationSec: 8 })).toBeCloseTo(
      0.12 * 8 * 1.2,
    );
    // 1080p: no 1080p SKU — the unsuffixed ones (with sound $0.12) apply.
    expect(videoCostBound(VEO.pricing_skus, { resolution: "1080p", durationSec: 4 })).toBeCloseTo(
      0.12 * 4 * 1.2,
    );
    // Cents per second (Grok), and an input SKU never sent (images) is left out.
    const grok = {
      cents_per_image_input: "1",
      cents_per_video_output_second_480p: "8",
      cents_per_video_output_second_720p: "14",
      cents_per_video_output_second_1080p: "25",
    };
    expect(videoCostBound(grok, { resolution: "720p", durationSec: 5 })).toBeCloseTo(0.14 * 5 * 1.2);
    // Long and reference variants count (the dearest), a minimum per generation too.
    const heygen = {
      duration_seconds_1080p: "0.1",
      long_duration_seconds_1080p: "0.105",
      reference_duration_seconds_1080p: "0.18",
      reference_input_images: "0.04",
    };
    expect(videoCostBound(heygen, { resolution: "1080p", durationSec: 10 })).toBeCloseTo(0.18 * 10 * 1.2);
    expect(
      videoCostBound(
        { cents_per_second_output: "28", minimum_cents_per_generation: "560" },
        { resolution: "720p", durationSec: 2 },
      ),
    ).toBeCloseTo(5.6 * 1.2);
    // Continuations and video inputs are never sent.
    expect(
      videoCostBound(
        { cents_per_second_output_720p: "17", cents_per_second_video_continuation_720p: "41" },
        { resolution: "720p", durationSec: 1 },
      ),
    ).toBeCloseTo(0.17 * 1.2);
  });

  it("no bound: tokens, megapixels, unreadable or negative prices, nothing for the tier, an empty list", () => {
    const at = { resolution: "720p", durationSec: 8 };
    expect(videoCostBound({ video_tokens: "0.000007" }, at)).toBeNull();
    expect(videoCostBound({ duration_seconds: "0.1", video_tokens_1080p: "0.00001" }, at)).toBeNull();
    expect(videoCostBound({ cents_per_megapixel_second_precise: "3.5" }, at)).toBeNull();
    expect(videoCostBound({ duration_seconds: "abc" }, at)).toBeNull();
    expect(videoCostBound({ duration_seconds: "-1" }, at)).toBeNull();
    expect(videoCostBound({ duration_seconds_1080p: "0.2" }, at)).toBeNull();
    expect(videoCostBound({ duration_seconds_8k_future: "0.2" }, at)).toBeNull();
    expect(videoCostBound({}, at)).toBeNull();
    expect(videoCostBound(null, at)).toBeNull();
    expect(videoPricing({ video_tokens: "0.000007" }, ["720p"])).toEqual({
      ok: false,
      reason: "token_priced",
    });
    expect(videoPricing({ duration_seconds_4k: "0.4" }, ["720p"])).toEqual({ ok: false, reason: "no_price" });
    expect(videoPricing(VEO.pricing_skus, ["720p"])).toEqual({ ok: true });
  });
});

describe("video card options (review item 10)", () => {
  const rec = (over: Record<string, unknown> = {}) =>
    videoRecordOf({ data: [{ ...VEO, ...over }] }, "test/veo")!;

  it("length: the longest ≤ the default, else the shortest; asked: the shortest ≥, else the longest", () => {
    const r = rec({ supported_durations: [-1, 4, 6, 8, 10, 12, 4] });
    expect(r.durations).toEqual([4, 6, 8, 10, 12]);
    const p = (ask: number | undefined, def = 8) => {
      const x = planVideo(r, { durationSec: ask }, def);
      return isPlanError(x) ? x : x.durationSec;
    };
    expect(p(undefined)).toBe(8);
    expect(p(undefined, 5)).toBe(4);
    expect(p(undefined, 2)).toBe(4);
    expect(p(9)).toBe(10);
    expect(p(30)).toBe(12);
    expect(p(1)).toBe(4);
  });

  it("resolution: 720p by default (else the lowest), ≤ 1080p only; aspect ratio: 16:9 by default, listed only", () => {
    const r = rec();
    expect(r.resolutions).toEqual(["720p", "1080p"]);
    expect(planVideo(r, {}, 8)).toMatchObject({ resolution: "720p", aspectRatio: "16:9", audio: true });
    expect(planVideo(r, { resolution: "1080p", aspectRatio: "9:16" }, 8)).toMatchObject({
      resolution: "1080p",
      aspectRatio: "9:16",
    });
    expect(planVideo(r, { resolution: "4K" }, 8)).toMatchObject({ code: "media_bad_option" });
    expect(planVideo(r, { aspectRatio: "1:1" }, 8)).toMatchObject({ code: "media_bad_option" });
    expect(planVideo(rec({ supported_resolutions: ["480p", "1080p"] }), {}, 8)).toMatchObject({
      resolution: "480p",
    });
    expect(planVideo(rec({ supported_resolutions: ["2K", "4K"] }), {}, 8)).toEqual({
      code: "media_video_unsupported",
    });
    expect(planVideo(rec({ supported_durations: null }), {}, 8)).toEqual({ code: "media_video_unsupported" });
    // None listed: none sent; asked for one — refused.
    expect(planVideo(rec({ supported_aspect_ratios: null }), {}, 8)).toMatchObject({ aspectRatio: null });
    expect(planVideo(rec({ supported_aspect_ratios: null }), { aspectRatio: "16:9" }, 8)).toMatchObject({
      code: "media_bad_option",
    });
    expect(planVideo(rec({ generate_audio: null }), {}, 8)).toMatchObject({ audio: null });
    expect(planVideo(rec({ pricing_skus: { video_tokens: "0.1" } }), {}, 8)).toEqual({
      code: "media_no_price",
    });
    expect(planVideo(r, {}, 8)).toMatchObject({ micros: VEO_8S_MICROS });
  });

  it("approval: the card's exact combination must still be offered", () => {
    const c = { durationSec: 8, resolution: "720p", aspectRatio: "16:9" };
    expect(replanVideo(rec(), c)).toMatchObject({ micros: VEO_8S_MICROS });
    expect(replanVideo(rec({ supported_durations: [4, 6] }), c)).toBeNull();
    expect(replanVideo(rec({ supported_resolutions: ["1080p"] }), c)).toBeNull();
    expect(replanVideo(rec({ supported_aspect_ratios: ["9:16"] }), c)).toBeNull();
    expect(replanVideo(rec({ supported_aspect_ratios: null }), c)).toBeNull();
    expect(videoModelVerdict(rec({ pricing_skus: { video_tokens: "1" } }))).toEqual({
      ok: false,
      reason: "token_priced",
    });
    expect(videoModelVerdict(rec({ supported_resolutions: ["4K"] }))).toEqual({
      ok: false,
      reason: "unsupported",
    });
  });
});

describe("video ids, URLs and the MP4 check (review items 7–8)", () => {
  it("builds status and content URLs only from a validated id; refuses redirects without following them", async () => {
    expect(VIDEO_JOB_ID.test(rid(1))).toBe(true);
    for (const bad of [
      "abc123",
      "gen-vid-1-short",
      `${rid(1)}/../x`,
      "gen-vid-1789480874-Ab3dEf9hIjKlMnOpQrS!",
    ])
      expect(videoStatusUrl(bad)).toBeNull();
    expect(videoContentUrl(rid(1))).toBe(`${OPENROUTER_VIDEOS_URL}/${rid(1)}/content?index=0`);
    let redirect: RequestRedirect | undefined;
    const fetchImpl = (async (_u: string | URL | Request, init?: RequestInit) => {
      redirect = init?.redirect;
      return new Response(null, { status: 302, headers: { location: "https://elsewhere.example/v.mp4" } });
    }) as typeof fetch;
    await expect(
      videoGet(videoContentUrl(rid(1))!, { apiKey: KEY, fetchImpl, timeoutMs: 1000 }),
    ).rejects.toMatchObject({
      status: -2,
    });
    expect(redirect).toBe("manual");
    await expect(
      videoGet("https://openrouter.ai/api/v1/videos/models", { apiKey: KEY, fetchImpl, timeoutMs: 1000 }),
    ).rejects.toMatchObject({ status: -1 });
  });

  it("ffprobe's report: an MP4 brand, the mp4 family and a video stream — not QuickTime, not audio only", () => {
    const report = (brand: string, streams: unknown[], format = "mov,mp4,m4a,3gp,3g2,mj2") =>
      JSON.stringify({ format: { format_name: format, tags: { major_brand: brand } }, streams });
    const v = { codec_type: "video", disposition: { attached_pic: 0 } };
    expect(judgeVideoProbe(report("isom", [v, { codec_type: "audio" }]))).toBe("ok");
    expect(judgeVideoProbe(report("mp42", [v]))).toBe("ok");
    expect(judgeVideoProbe(report("qt  ", [v]))).toBe("not_mp4");
    expect(judgeVideoProbe(report("isom", [{ codec_type: "audio" }]))).toBe("not_mp4");
    expect(judgeVideoProbe(report("isom", [{ codec_type: "video", disposition: { attached_pic: 1 } }]))).toBe(
      "not_mp4",
    );
    expect(judgeVideoProbe(report("isom", [v], "matroska,webm"))).toBe("not_mp4");
    expect(judgeVideoProbe("not json")).toBe("not_mp4");
    const opts = videoProbeOptions("/opt/ffprobe", ["/opt"], "/data/video-scratch/x/video.mp4");
    expect(opts).toMatchObject({ network: "none", read: ["/data/video-scratch/x"], write: [] });
    // Without the sandbox (not macOS) there is no probe at all.
    expect(sandboxedVideoProbe({ dataDir: "/nonexistent", platform: "linux" })).toBeUndefined();
  });
});

// ---------------------------------------------------------------- the card, the approval and the job

describe("video_generate and its jobs (#238 stage 3)", () => {
  it("the tool makes a card only — no reservation, no POST; the defaults and the bound are on it", async () => {
    const t = await start();
    expect(MEDIA_TOOLS).toContain(VIDEO_GENERATE_TOOL);
    expect(VIDEO_GENERATE_TOOL.description).toContain("NOT made yet");
    const { output, jobId } = await t.card();
    expect(output).toMatchObject({
      status: "awaiting_approval",
      model: "test/veo",
      durationSec: 8,
      resolution: "720p",
      aspectRatio: "16:9",
      audio: true,
      estimateUsd: VEO_8S_MICROS / 1e6,
    });
    expect(t.server.posts()).toHaveLength(0);
    expect(t.usage()).toHaveLength(0);
    const res = await t.api(t.f.cookies.owner, "GET", `/api/video-jobs/${jobId}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "awaiting_approval",
      version: 0,
      prompt: "노을 진 바다 위 작은 배",
    });
    // Someone else (a family member, the admin): nothing of it.
    expect((await t.api(t.f.cookies.stranger, "GET", `/api/video-jobs/${jobId}`)).statusCode).toBe(403);
    expect((await t.api(t.f.cookies.admin, "GET", `/api/video-jobs/${jobId}`)).statusCode).toBe(403);
    // Asked for: the nearest supported length, 1080p.
    const longer = await t.card({ prompt: "산", durationSec: 7, resolution: "1080p", aspectRatio: "9:16" });
    expect(longer.output).toMatchObject({ durationSec: 8, resolution: "1080p", aspectRatio: "9:16" });
    expect(
      await t.app.media!.tools.run("video", await t.scopeOf(), { prompt: "산", resolution: "2160p" }),
    ).toMatchObject({ ok: false, code: "media_bad_option" });
  });

  it("approved: pending → in_progress → completed; the cost settled, the MP4 stored and served inline, notified", async () => {
    const t = await start();
    const { jobId } = await t.card();
    const res = await t.approve(jobId, 0);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: "pending", version: 2 });
    // The submit: the card's options and the request policy — no sound flag, no callback, no frames.
    const sent = t.server.posts()[0]!.body!;
    expect(sent).toEqual({
      model: "test/veo",
      prompt: "노을 진 바다 위 작은 배",
      duration: 8,
      resolution: "720p",
      aspect_ratio: "16:9",
      provider: { data_collection: "deny" },
    });
    // The bound is held from the approval on.
    expect(t.usage()).toEqual([expect.objectContaining({ s: "video_job", e: VEO_8S_MICROS, p: null })]);
    await t.video.tick();
    await t.video.idle();
    expect(t.job(jobId)).toMatchObject({ status: "pending" });
    const done = await t.drive(jobId);
    expect(done).toMatchObject({ status: "done", costMicros: 800_000, progress: 100 });
    expect(t.usage()).toEqual([expect.objectContaining({ s: "settled", p: 800_000 })]);
    const view = (await t.api(t.f.cookies.owner, "GET", `/api/video-jobs/${jobId}`)).json() as VideoJob;
    expect(view).toMatchObject({
      status: "done",
      costUsd: 0.8,
      file: { name: expect.stringMatching(/^video-.*\.mp4$/) },
    });
    const file = t.app.files!.get(view.file!.fileId)!;
    expect(file).toMatchObject({ kind: "mp4", messageId: view.messageId, bytes: fixtureMp4().length });
    const inline = await t.api(t.f.cookies.owner, "GET", `/api/files/${file.id}/content?inline=1`);
    expect(inline.statusCode).toBe(200);
    expect(inline.headers["content-type"]).toBe("video/mp4");
    expect(String(inline.headers["content-disposition"])).toMatch(/^inline/);
    // The download folder is gone.
    expect(fs.readdirSync(path.join(t.dataDir, "video-scratch"))).toEqual([]);
    const notes = t.db.$client
      .prepare("SELECT kind, body, url FROM notifications WHERE user_id = ?")
      .all(t.f.users.owner.id) as { kind: string; body: string; url: string }[];
    expect(notes).toEqual([
      {
        kind: "video_done",
        body: "영상이 완성됐어요. 눌러서 대화에서 보세요.",
        url: `/c/${view.conversationId}`,
      },
    ]);
    // The SSE stream of an ended job: its state once, then closed.
    const sse = await t.api(t.f.cookies.owner, "GET", `/api/video-jobs/${jobId}/events`);
    expect(sse.body).toContain("event: job");
  });

  it("an uploaded MP4 is never inline — only a video job's checked result", async () => {
    const t = await start();
    const conv = t.app.conversations!.create(t.f.users.owner.id);
    const up = await t.app.inject({
      method: "POST",
      url: `/api/conversations/${conv.id}/files`,
      headers: {
        ...WRITE,
        cookie: t.f.cookies.owner,
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent("clip.mp4"),
        "x-upload-id": "6f1c2a4e-8a51-4c2e-9d0e-0d5f7c1a2b3c",
      },
      payload: fixtureMp4(),
    });
    expect(up.statusCode, up.body).toBe(201);
    const id = (up.json() as { id: string }).id;
    const res = await t.api(t.f.cookies.owner, "GET", `/api/files/${id}/content?inline=1`);
    expect(String(res.headers["content-disposition"])).toMatch(/^attachment/);
  });

  it("double approval: the second (same version) is refused, one POST only; dismiss needs the version too", async () => {
    const t = await start();
    const { jobId } = await t.card();
    const [a, b] = await Promise.all([t.approve(jobId, 0), t.approve(jobId, 0)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    expect([a, b].find((r) => r.statusCode === 409)!.json()).toMatchObject({ error: "video_job_changed" });
    expect(t.server.posts()).toHaveLength(1);
    expect(t.usage()).toHaveLength(1);
    const other = await t.card();
    expect(
      (await t.api(t.f.cookies.owner, "POST", `/api/video-jobs/${other.jobId}/dismiss`, { version: 3 }))
        .statusCode,
    ).toBe(409);
    const d = await t.api(t.f.cookies.owner, "POST", `/api/video-jobs/${other.jobId}/dismiss`, {
      version: 0,
    });
    expect(d.json()).toMatchObject({ status: "dismissed" });
    expect((await t.approve(other.jobId, 1)).json()).toMatchObject({ error: "video_job_changed" });
    // Someone else cannot approve.
    const third = await t.card();
    expect((await t.approve(third.jobId, 0, t.f.cookies.stranger)).statusCode).toBe(403);
  });

  it("a card expires after 24 hours, or when the admin changes the settings, model or key", async () => {
    const clock = { t: Date.UTC(2026, 10, 26, 3, 0, 0) };
    const t = await start({ clock });
    const { jobId } = await t.card();
    clock.t += 24 * 3600_000;
    const r = await t.approve(jobId, 0);
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({
      error: "video_job_expired",
      job: { status: "expired", errorCode: "video_card_expired" },
    });
    // The engine's pass expires waiting cards too.
    const second = await t.card();
    clock.t += 24 * 3600_000 + 1;
    await t.video.tick();
    expect(t.job(second.jobId)).toMatchObject({ status: "expired", errorCode: "video_card_expired" });
    // A settings save (any field) while it waits.
    const third = await t.card();
    t.app.media!.settings.set(videoOn({ dailyCostLimitUsd: 40 }));
    expect((await t.approve(third.jobId, 0)).json()).toMatchObject({
      error: "video_job_expired",
      job: { errorCode: "video_settings_changed" },
    });
    // The key (its mark): the admin saving one over `.env`'s (the same value — still a change of key).
    const fourth = await t.card();
    await t.app.media!.admin.registerKey(KEY, t.app.media!.admin.generation(), () => true);
    expect((await t.approve(fourth.jobId, 0)).json()).toMatchObject({
      job: { errorCode: "video_settings_changed" },
    });
    expect(t.server.posts()).toHaveLength(0);
  });

  it("dearer at approval: the card is re-priced (version + 1) and nothing is sent; approved again, it goes", async () => {
    let price = "0.12";
    const server = fakeServer({
      catalog: () => [{ ...VEO, pricing_skus: { ...VEO.pricing_skus, duration_seconds_with_audio: price } }],
    });
    const t = await start({ server });
    const { jobId } = await t.card();
    price = "0.20";
    const r = await t.approve(jobId, 0);
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({
      error: "video_estimate_changed",
      job: { version: 1, estimateUsd: 0.2 * 8 * 1.2 },
    });
    expect(t.server.posts()).toHaveLength(0);
    expect(t.usage()).toHaveLength(0);
    expect((await t.approve(jobId, 1)).json()).toMatchObject({ status: "pending" });
    expect(t.usage()[0]!.e).toBe(1_920_000);
  });

  it("no longer offered at approval (its length gone): the card expires, nothing sent", async () => {
    let durations = [4, 6, 8];
    const server = fakeServer({ catalog: () => [{ ...VEO, supported_durations: durations }] });
    const t = await start({ server });
    const { jobId } = await t.card();
    durations = [4, 6];
    expect((await t.approve(jobId, 0)).json()).toMatchObject({
      error: "video_job_expired",
      job: { status: "expired", errorCode: "video_options_changed" },
    });
    expect(t.server.posts()).toHaveLength(0);
  });

  it("budget: a card dearer than what is left is not made; at approval the day is the approval's", async () => {
    const clock = { t: Date.UTC(2026, 10, 26, 14, 59, 59) }; // 23:59:59 in Seoul
    const t = await start({ clock });
    t.app.media!.settings.set(videoOn({ dailyCostLimitUsd: 1 }));
    expect(await t.app.media!.tools.run("video", await t.scopeOf(), { prompt: "산" })).toMatchObject({
      ok: false,
      code: "media_budget",
    });
    t.app.media!.settings.set(videoOn({ dailyCostLimitUsd: 2 }));
    const { jobId } = await t.card();
    // Another card's bound takes the rest of today (approved first).
    const other = await t.card();
    expect((await t.approve(other.jobId, 0)).statusCode).toBe(200);
    const r = await t.approve(jobId, 0);
    expect(r.json()).toMatchObject({ error: "video_budget" });
    // After midnight, the new day's budget: the reservation is written with the approval's moment.
    clock.t += 2_000;
    expect((await t.approve(jobId, 0)).json()).toMatchObject({ status: "pending" });
    const rows = t.usage().sort((a, b) => a.c - b.c);
    expect(rows.map((x) => x.c)).toEqual([
      Date.UTC(2026, 10, 26, 14, 59, 59),
      Date.UTC(2026, 10, 26, 15, 0, 1),
    ]);
  });

  it("slots: two jobs per user at once (DB-counted); a slot frees when a job ends", async () => {
    const t = await start();
    const cards = [await t.card(), await t.card(), await t.card()];
    expect((await t.approve(cards[0]!.jobId, 0)).statusCode).toBe(200);
    expect((await t.approve(cards[1]!.jobId, 0)).statusCode).toBe(200);
    expect((await t.approve(cards[2]!.jobId, 0)).json()).toMatchObject({ error: "video_busy" });
    await t.drive(cards[0]!.jobId);
    expect((await t.approve(cards[2]!.jobId, 0)).statusCode).toBe(200);
  });

  it("the provider fails it (moderation): failed with a fixed code, the bound kept (unconfirmed), notified", async () => {
    const server = fakeServer({
      poll: (id, n) =>
        n === 1
          ? Response.json({ id, status: "pending" })
          : Response.json({ id, status: "failed", error: "Generated video rejected by content moderation." }),
    });
    const t = await start({ server });
    const { jobId } = await t.card({ prompt: "산 위의 구름" });
    await t.approve(jobId, 0);
    expect(await t.drive(jobId)).toMatchObject({
      status: "failed",
      errorCode: "video_moderated",
      fileId: null,
    });
    expect(t.usage()).toEqual([expect.objectContaining({ s: "unconfirmed", e: VEO_8S_MICROS, p: null })]);
    const n = t.db.$client.prepare("SELECT kind, body FROM notifications").all() as {
      kind: string;
      body: string;
    }[];
    expect(n).toEqual([{ kind: "video_failed", body: "영상을 만들지 못했어요 — 내용 검사에서 거부됐어요" }]);
    // Never the provider's words.
    expect(
      JSON.stringify((await t.api(t.f.cookies.owner, "GET", `/api/video-jobs/${jobId}`)).json()),
    ).not.toContain("rejected by content moderation");
  });

  it("expired at OpenRouter, gone there (410), 404 retried, and 429 backing off with Retry-After", async () => {
    let mode: "expired" | "404" | "410" | "429" = "expired";
    const server = fakeServer({
      poll: (id) =>
        mode === "expired"
          ? Response.json({ id, status: "expired", error: "Job exceeded maximum time to live" })
          : mode === "404" || mode === "410"
            ? Response.json({ error: { code: Number(mode) } }, { status: Number(mode) })
            : Response.json({ error: { code: 429 } }, { status: 429, headers: { "retry-after": "90" } }),
    });
    const clock = { t: Date.UTC(2026, 10, 26, 3, 0, 0) };
    const t = await start({ server, clock });
    const a = await t.card();
    await t.approve(a.jobId, 0);
    expect(await t.drive(a.jobId)).toMatchObject({ status: "failed", errorCode: "video_remote_expired" });
    mode = "404";
    const b = await t.card();
    await t.approve(b.jobId, 0);
    // A 404 may be another account's answer or not stored yet: tried again until the deadline.
    t.dueNow();
    expect(await t.drive(b.jobId, 3)).toMatchObject({ status: "pending", failures: 3 });
    mode = "410";
    expect(await t.drive(b.jobId)).toMatchObject({ status: "failed", errorCode: "video_lost" });
    mode = "429";
    const c = await t.card();
    await t.approve(c.jobId, 0);
    clock.t += 30_000;
    await t.video.tick();
    await t.video.idle();
    expect(t.due(c.jobId)).toEqual({ at: clock.t + 90_000, failures: 1 });
    expect(t.job(c.jobId).status).toBe("pending");
  });

  it("not finished within 60 minutes of the approval: video_timeout, the bound kept", async () => {
    const server = fakeServer({ poll: (id) => Response.json({ id, status: "in_progress" }) });
    const clock = { t: Date.UTC(2026, 10, 26, 3, 0, 0) };
    const t = await start({ server, clock });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    expect(t.job(jobId).deadlineAt).toBe(clock.t + 3600_000);
    clock.t += 3600_000;
    await t.video.tick();
    expect(t.job(jobId)).toMatchObject({ status: "failed", errorCode: "video_timeout" });
    expect(t.usage()[0]!.s).toBe("unconfirmed");
  });

  it("the submit: a 4xx releases the bound; a 5xx, no answer or an unreadable 202 keeps it — never resent", async () => {
    let mode: "400" | "402" | "503" | "net" | "junk" = "400";
    const server = fakeServer({
      submit: () => {
        if (mode === "net") throw new TypeError("fetch failed");
        if (mode === "junk") return Response.json({ id: "not-a-job" }, { status: 202 });
        return Response.json({ error: { code: Number(mode) } }, { status: Number(mode) });
      },
    });
    const t = await start({ server });
    const outcome = async () => {
      const { jobId } = await t.card();
      const r = await t.approve(jobId, 0);
      expect(r.statusCode).toBe(200);
      return r.json() as VideoJob;
    };
    expect(await outcome()).toMatchObject({ status: "failed", errorCode: "video_rejected" });
    mode = "402";
    expect(await outcome()).toMatchObject({ status: "failed", errorCode: "video_payment" });
    expect(t.usage()).toHaveLength(0);
    for (const m of ["503", "net", "junk"] as const) {
      mode = m;
      expect(await outcome()).toMatchObject({ status: "failed", errorCode: "video_unconfirmed" });
    }
    expect(t.usage().map((u) => u.s)).toEqual(["unconfirmed", "unconfirmed", "unconfirmed"]);
    expect(t.server.posts()).toHaveLength(5);
  });

  it("restart: submitting is never resent (video_unconfirmed); pending is polled on and finishes", async () => {
    const t = await start();
    const a = await t.card();
    const b = await t.card();
    await t.approve(a.jobId, 0);
    // b died between the reservation and the answer: as a previous process left it.
    await t.approve(b.jobId, 0);
    t.db.$client
      .prepare("UPDATE video_jobs SET status = 'submitting', remote_id = NULL WHERE id = ?")
      .run(b.jobId);
    t.db.$client.prepare("UPDATE video_jobs SET notified_at = NULL").run();
    await t.video.stop();
    const next = new VideoJobs({
      db: t.db,
      files: () => t.app.files,
      conversations: t.app.conversations!,
      keys: t.app.media!.keys,
      settings: t.app.media!.settings,
      budget: t.app.media!.budget,
      usage: t.app.usageStore,
      users: t.app.users!,
      notifications: () => t.app.notifications,
      probe: () => fixtureVideoProbe(),
      dataDir: t.dataDir,
      fetchImpl: t.server.fetchImpl,
      limits: { tickMs: 3_600_000 },
    });
    next.start();
    closers.push(() => next.stop());
    expect(next.get(b.jobId)).toMatchObject({ status: "failed", errorCode: "video_unconfirmed" });
    await next.idle();
    for (let i = 0; i < 5 && next.get(a.jobId)!.status !== "done"; i++) {
      t.dueNow();
      await next.tick();
      await next.idle();
    }
    expect(next.get(a.jobId)).toMatchObject({ status: "done" });
    expect(t.server.posts()).toHaveLength(2);
  });

  it("a download over the disk guard, a redirect, or a file that is not an MP4: failed, the reported cost kept", async () => {
    let mode: "big" | "redirect" | "png" = "big";
    const server = fakeServer({
      content: () =>
        mode === "big"
          ? new Response(new Uint8Array(4096), { headers: { "content-type": "video/mp4" } })
          : mode === "redirect"
            ? new Response(null, { status: 302, headers: { location: "https://cdn.example/v.mp4" } })
            : new Response(new Uint8Array(Buffer.from("\x89PNG\r\n\x1a\n0000000000")), {
                headers: { "content-type": "video/mp4" },
              }),
    });
    const t = await start({ server, limits: { maxBytes: 1024 } });
    for (const [m, code] of [
      ["big", "video_too_large"],
      ["redirect", "video_download_failed"],
      ["png", "video_not_mp4"],
    ] as const) {
      mode = m;
      const { jobId } = await t.card();
      await t.approve(jobId, 0);
      expect(await t.drive(jobId)).toMatchObject({ status: "failed", errorCode: code, costMicros: 800_000 });
    }
    expect(t.usage().map((u) => [u.s, u.p])).toEqual([
      ["settled", 800_000],
      ["settled", 800_000],
      ["settled", 800_000],
    ]);
    expect(t.db.$client.prepare("SELECT count(*) n FROM files").get()).toEqual({ n: 0 });
    expect(fs.readdirSync(path.join(t.dataDir, "video-scratch"))).toEqual([]);
  });

  it("a deleted conversation: its job's bound kept (unconfirmed), the job gone, its poll stopped", async () => {
    const t = await start();
    const { jobId, scope } = await t.card();
    await t.approve(jobId, 0);
    await t.app.inject({
      method: "DELETE",
      url: `/api/conversations/${scope.conversationId}`,
      headers: { ...WRITE, cookie: t.f.cookies.owner },
    });
    expect(t.video.get(jobId)).toBeUndefined();
    expect(t.usage()).toEqual([expect.objectContaining({ s: "unconfirmed", e: VEO_8S_MICROS })]);
    const polls = t.server.requests.length;
    await t.video.tick();
    await t.video.idle();
    expect(t.server.requests.length).toBe(polls);
  });

  it("file places: an approved job holds one — an upload is refused at 19 files + 1 held; no place, no approval", async () => {
    const t = await start();
    const { jobId, scope } = await t.card();
    const conv = scope.conversationId;
    const insert = t.db.$client.prepare(
      `INSERT INTO files (id, user_id, conversation_id, message_id, upload_id, name, kind, media_type, bytes, sha256, created_at)
       VALUES (?, ?, ?, NULL, ?, 'f.txt', 'txt', 'text/plain', 1, 'x', 0)`,
    );
    for (let i = 0; i < FILE_LIMITS.perConversation - 1; i++)
      insert.run(`f-${i}`, t.f.users.owner.id, conv, `u-${i}`);
    expect((await t.approve(jobId, 0)).statusCode).toBe(200);
    expect(t.app.files!.placesTaken(conv)).toBe(FILE_LIMITS.perConversation);
    const up = await t.app.inject({
      method: "POST",
      url: `/api/conversations/${conv}/files`,
      headers: {
        ...WRITE,
        cookie: t.f.cookies.owner,
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent("a.txt"),
        "x-upload-id": "7f1c2a4e-8a51-4c2e-9d0e-0d5f7c1a2b3c",
      },
      payload: "hello",
    });
    expect(up.json()).toMatchObject({ error: "too_many_files" });
    // Its own file takes the place it held.
    expect(await t.drive(jobId)).toMatchObject({ status: "done" });
    expect(t.app.files!.count(conv)).toBe(FILE_LIMITS.perConversation);
    const another = await t.card(undefined, conv);
    expect((await t.approve(another.jobId, 0)).json()).toMatchObject({ error: "video_file_limit" });
  });

  it("nothing is approved without ffprobe, without the engine, or while the media recovery runs", async () => {
    const t = await start({ probe: () => undefined });
    const { jobId } = await t.card();
    expect((await t.approve(jobId, 0)).json()).toMatchObject({ error: "video_probe_unavailable" });
    const u = await start({ engine: false });
    const c = await u.card();
    expect((await u.approve(c.jobId, 0)).json()).toMatchObject({ error: "video_engine_unavailable" });
    const v = await start();
    const d = await v.card();
    vi.spyOn(v.app.media!.recovery, "recovering").mockReturnValue(true);
    expect((await v.approve(d.jobId, 0)).json()).toMatchObject({ error: "video_recovering" });
    expect([...t.server.posts(), ...u.server.posts(), ...v.server.posts()]).toHaveLength(0);
  });

  it("a prompt carrying a known secret makes no card; one registered after the card ends it unsent", async () => {
    const t = await start();
    const secret = "sk-test-verysecretvalue-heron-basalt-cobalt";
    const late = "late-registered-marker-pelican-quartz";
    const { knownSecrets } = await import("../src/secrets/known.js");
    const { jobId } = await t.card({ prompt: `바다 위 배 ${late}` });
    knownSecrets.add(late, { fresh: true });
    try {
      const r = await t.approve(jobId, 0);
      expect(r.json()).toMatchObject({ status: "failed", errorCode: "video_blocked" });
      knownSecrets.add(secret, { fresh: true });
      expect(
        await t.app.media!.tools.run("video", await t.scopeOf(), { prompt: `배 ${secret}` }),
      ).toMatchObject({
        ok: false,
        code: "media_secret_blocked",
      });
    } finally {
      knownSecrets.remove(late);
      knownSecrets.remove(secret);
    }
    expect(t.server.posts()).toHaveLength(0);
  });

  it("the admin: a token-priced video model is refused when chosen; a per-second one is saved", async () => {
    const server = fakeServer({
      catalog: () => [VEO, { ...VEO, id: "test/tokens", pricing_skus: { video_tokens: "0.000007" } }],
    });
    const t = await start({ server });
    const admin = t.app.media!.admin;
    const save = (model: string) =>
      admin.saveSettings(
        { ...videoOn(), kinds: { ...videoOn().kinds, video: { enabled: true, model } } },
        t.app.media!.settings.revision(),
        () => true,
      );
    await expect(save("test/tokens")).rejects.toMatchObject({
      code: "media_model_video_token_priced",
      kind: "video",
    });
    await expect(save("test/veo")).resolves.toMatchObject({
      settings: { kinds: { video: { model: "test/veo" } } },
    });
  });

  it("notifications: fixed words only, never the prompt", () => {
    expect(compose({ kind: "video_done", url: "/c/x" })).toMatchObject({
      title: "영상 생성",
      body: "영상이 완성됐어요. 눌러서 대화에서 보세요.",
    });
    expect(compose({ kind: "video_failed", reason: "60분 안에 끝나지 않았어요", url: "/c/x" }).body).toBe(
      "영상을 만들지 못했어요 — 60분 안에 끝나지 않았어요",
    );
  });
});

// ---------------------------------------------------------------- review round 1 (#255)

describe("video jobs — review r1 regressions", () => {
  const dueOf = (t: Awaited<ReturnType<typeof start>>, id: string) => t.due(id);

  it("P1: a probe that cannot check a known-good MP4 here refuses the approval before anything is reserved or sent", async () => {
    let readyCalls = 0;
    let ready = false;
    const probe: VideoProbe = {
      check: async () => "ok",
      ready: async () => {
        readyCalls += 1;
        return ready;
      },
    };
    const t = await start({ probe: () => probe });
    const { jobId } = await t.card();
    expect((await t.approve(jobId, 0)).json()).toMatchObject({ error: "video_probe_unavailable" });
    expect(t.server.posts()).toHaveLength(0);
    expect(t.usage()).toHaveLength(0);
    ready = true;
    expect((await t.approve(jobId, 0)).json()).toMatchObject({ status: "pending" });
    // An ok holds a while (not asked again for the next approval).
    const other = await t.card();
    await t.approve(other.jobId, 0);
    expect(readyCalls).toBe(2);
    // The fixture probe's readiness really writes and checks the known-good MP4 in video-scratch.
    expect(await fixtureVideoProbe(t.dataDir).ready()).toBe(true);
    expect(KNOWN_GOOD_MP4.subarray(4, 8).toString("latin1")).toBe("ftyp");
    expect(fs.readdirSync(path.join(t.dataDir, "video-scratch"))).toEqual([]);
  });

  it("P2: a rescrub changing a waiting card's prompt ends it (video_blocked, version + 1) — the old approval sends nothing", async () => {
    const t = await start();
    const { jobId } = await t.card();
    // The background rescrub's write: any change of a waiting card's prompt (the trigger of 0039).
    t.db.$client
      .prepare("UPDATE video_jobs SET prompt = ? WHERE id = ?")
      .run("노을 진 [REDACTED] 위 작은 배", jobId);
    expect(t.job(jobId)).toMatchObject({ status: "failed", errorCode: "video_blocked", version: 1 });
    expect((await t.approve(jobId, 0)).json()).toMatchObject({ error: "video_job_changed" });
    expect(t.server.posts()).toHaveLength(0);
    // A job already sent is left alone.
    const sent = await t.card();
    await t.approve(sent.jobId, 0);
    t.db.$client.prepare("UPDATE video_jobs SET prompt = 'x' WHERE id = ?").run(sent.jobId);
    expect(t.job(sent.jobId).status).toBe("pending");
  });

  it("P2: the model's default for sound changed: the card is refreshed and approved again", async () => {
    let audio: boolean | null = true;
    const t = await start({ server: fakeServer({ catalog: () => [{ ...VEO, generate_audio: audio }] }) });
    const { jobId } = await t.card();
    audio = false;
    const r = await t.approve(jobId, 0);
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ error: "video_card_refreshed", job: { audio: false, version: 1 } });
    expect(t.server.posts()).toHaveLength(0);
    expect((await t.approve(jobId, 1)).json()).toMatchObject({ status: "pending", audio: false });
  });

  it("P2: a status answer about another job changes nothing — neither status nor cost; asked again later", async () => {
    const t = await start({
      server: fakeServer({
        poll: () => Response.json({ id: rid(99), status: "completed", usage: { cost: 0 } }),
      }),
    });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    await t.video.tick();
    t.dueNow();
    await t.video.tick();
    await t.video.idle();
    expect(t.job(jobId)).toMatchObject({ status: "pending", costMicros: null });
    expect(t.usage()).toEqual([expect.objectContaining({ s: "video_job", p: null, e: VEO_8S_MICROS })]);
    expect(dueOf(t, jobId)!.failures).toBeGreaterThanOrEqual(1);
  });

  it("P2: a refused submit whose release fails is held by its work until the release is committed", async () => {
    const t = await start({
      limits: { retryMs: 20 },
      server: fakeServer({ submit: () => Response.json({ error: { code: 402 } }, { status: 402 }) }),
    });
    const { jobId } = await t.card();
    const release = vi.spyOn(t.app.usageStore!, "releaseVideoMedia").mockImplementation(() => {
      throw new Error("SQLITE_BUSY");
    });
    expect((await t.approve(jobId, 0)).json()).toMatchObject({ status: "submitting" });
    expect(t.usage()).toEqual([expect.objectContaining({ s: "video_job" })]);
    // Never ended without its release: a pass leaves it to the work holding the refusal.
    await t.video.tick();
    expect(t.job(jobId).status).toBe("submitting");
    release.mockRestore();
    await vi.waitFor(
      () => expect(t.job(jobId)).toMatchObject({ status: "failed", errorCode: "video_payment" }),
      {
        timeout: 5000,
      },
    );
    expect(t.usage()).toEqual([]);
  });

  it("P2: a session ended during the model lookup: refused before the card is re-priced, and no card in the answer", async () => {
    let price = "0.12";
    let onLookup = () => {};
    const t = await start({
      server: fakeServer({
        catalog: () => {
          onLookup();
          return [{ ...VEO, pricing_skus: { ...VEO.pricing_skus, duration_seconds_with_audio: price } }];
        },
      }),
    });
    const { jobId } = await t.card();
    price = "0.50";
    onLookup = () => t.app.users!.deactivate(t.f.users.owner.id);
    const r = await t.approve(jobId, 0);
    expect(r.statusCode).toBe(403);
    expect(r.json()).toEqual({ error: "forbidden" });
    expect(t.job(jobId)).toMatchObject({
      status: "awaiting_approval",
      version: 0,
      estimateMicros: VEO_8S_MICROS,
    });
  });

  it("P2: a rolled-back conversation delete never stops another conversation's job", async () => {
    let gate: () => void = () => {};
    let held = false;
    const t = await start({
      server: fakeServer({
        poll: async (id) => {
          if (held) await new Promise<void>((r) => (gate = r));
          return Response.json({ id, status: "in_progress", progress: 10 });
        },
      }),
    });
    const a = await t.card();
    await t.approve(a.jobId, 0);
    const b = await t.card();
    t.app.conversations!.onDelete((id) => {
      if (id === a.scope.conversationId) throw new Error("hook refused");
    });
    held = true;
    t.dueNow();
    const pass = t.video.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(() => t.app.conversations!.delete(a.scope.conversationId)).toThrow("hook refused");
    t.app.conversations!.delete(b.scope.conversationId);
    gate();
    await pass;
    await t.video.idle();
    expect(t.job(a.jobId)).toMatchObject({ status: "in_progress", progress: 10 });
  });

  it("P2: the deadline holds during the check and the file lock: past it, video_timeout — the settled cost stays", async () => {
    const clock = { t: Date.UTC(2026, 10, 26, 3, 0, 0) };
    const probe: VideoProbe = {
      ready: async () => true,
      check: async () => {
        clock.t += 61 * 60_000;
        return "ok";
      },
    };
    const t = await start({ clock, probe: () => probe });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    expect(await t.drive(jobId)).toMatchObject({
      status: "failed",
      errorCode: "video_timeout",
      costMicros: 800_000,
    });
    expect(t.usage()).toEqual([expect.objectContaining({ s: "settled", p: 800_000 })]);
    expect(t.db.$client.prepare("SELECT count(*) n FROM files").get()).toEqual({ n: 0 });
  });

  it("P2: notified_at only once published — a failed publish is tried again (same dedupe key, one row)", async () => {
    const t = await start();
    const publish = vi.spyOn(t.app.notifications!, "publishOutcome").mockImplementationOnce(() => {
      throw new Error("notifications table busy");
    });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    await t.drive(jobId);
    expect(t.job(jobId)).toMatchObject({ status: "done", notifiedAt: null });
    expect(t.db.$client.prepare("SELECT count(*) n FROM notifications").get()).toEqual({ n: 0 });
    // Its own backoff: not before its retry time.
    expect(t.job(jobId)).toMatchObject({ notifyTries: 1 });
    await t.video.tick();
    expect(publish).toHaveBeenCalledTimes(1);
    t.dueNow();
    await t.video.tick();
    expect(t.job(jobId).notifiedAt).not.toBeNull();
    expect(t.db.$client.prepare("SELECT kind FROM notifications").all()).toEqual([{ kind: "video_done" }]);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("P2: the content's 429 keeps its Retry-After, and the failures in a row count across completed polls", async () => {
    const clock = { t: Date.UTC(2026, 10, 26, 3, 0, 0) };
    const t = await start({
      clock,
      server: fakeServer({
        poll: (id) => Response.json({ id, status: "completed", usage: { cost: 0.8 } }),
        content: () =>
          Response.json({ error: { code: 429 } }, { status: 429, headers: { "retry-after": "90" } }),
      }),
    });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    for (const n of [1, 2]) {
      t.dueNow();
      await t.video.tick();
      await t.video.idle();
      expect(dueOf(t, jobId)).toEqual({ at: clock.t + 90_000, failures: n });
    }
    expect(t.job(jobId)).toMatchObject({ status: "downloading", costMicros: 800_000 });
  });

  it("P2: the admin's list shows per-second prices in dollars — cents divided by 100", () => {
    expect(
      videoPriceText({
        cents_per_image_input: "1",
        cents_per_video_output_second_480p: "8",
        cents_per_video_output_second_720p: "14",
        cents_per_video_output_second_1080p: "25",
      }),
    ).toBe("$0.08/초 (480p), $0.14/초 (720p), $0.25/초 (1080p)");
    expect(videoPriceText(VEO.pricing_skus)).toBe("$0.12/초, $0.3/초 (4k), $0.1/초 (720p)");
    expect(videoPriceText({ video_tokens: "0.000007" })).toBeNull();
  });

  it("P3: the engine expires a waiting card when the settings change, and its open stream hears it", async () => {
    const t = await start();
    const { jobId } = await t.card();
    const heard: string[] = [];
    const off = t.video.subscribe(jobId, () => heard.push(t.job(jobId).status));
    t.app.media!.settings.set(videoOn({ dailyCostLimitUsd: 30 }));
    await t.video.tick();
    off();
    expect(t.job(jobId)).toMatchObject({ status: "expired", errorCode: "video_settings_changed" });
    expect(heard).toContain("expired");
  });

  it("P3: a length over 600 s is no input error — it becomes the model's longest; a list's long lengths are kept", async () => {
    const t = await start({
      server: fakeServer({ catalog: () => [{ ...VEO, supported_durations: [4, 8, 900] }] }),
    });
    // 900 s at $0.12 is over the default $50 a day.
    t.app.media!.settings.set(videoOn({ dailyCostLimitUsd: 1000 }));
    const r = await t.app.media!.tools.run("video", await t.scopeOf(), { prompt: "강", durationSec: 601 });
    expect(r).toMatchObject({ ok: true, output: { durationSec: 900 } });
    const s = await t.app.media!.tools.run("video", await t.scopeOf(), { prompt: "강", durationSec: 5000 });
    expect(s).toMatchObject({ ok: true, output: { durationSec: 900 } });
    // Review r2: any positive safe integer — no cap of its own before the model's list.
    const u = await t.app.media!.tools.run("video", await t.scopeOf(), { prompt: "강", durationSec: 86_401 });
    expect(u).toMatchObject({ ok: true, output: { durationSec: 900 } });
    expect(
      await t.app.media!.tools.run("video", await t.scopeOf(), { prompt: "강", durationSec: 1e12 }),
    ).toMatchObject({ ok: true, output: { durationSec: 900 } });
  });
});

// ---------------------------------------------------------------- review round 2 (#255)

describe("video jobs — review r2 regressions", () => {
  it("A: a 202 whose `pending` write fails: no 500; the received id is written once the database is back, never resent", async () => {
    const t = await start({ limits: { retryMs: 20 } });
    const { jobId } = await t.card();
    t.db.$client.exec(
      "CREATE TRIGGER r2_fail_pending BEFORE UPDATE OF status ON video_jobs WHEN NEW.status='pending' BEGIN SELECT RAISE(ABORT,'transient write failure'); END",
    );
    const r = await t.approve(jobId, 0);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ status: "submitting" });
    // Its submit's work is still under way (it keeps the id): a pass leaves it alone.
    t.dueNow();
    await t.video.tick();
    expect(t.job(jobId).status).toBe("submitting");
    t.db.$client.exec("DROP TRIGGER r2_fail_pending");
    await vi.waitFor(() => expect(t.job(jobId)).toMatchObject({ status: "pending", remoteId: rid(1) }), {
      timeout: 5000,
    });
    expect(await t.drive(jobId)).toMatchObject({ status: "done" });
    expect(t.server.posts()).toHaveLength(1);
  });

  it("A: a `submitting` row whose submit is not under way here and has no id: video_unconfirmed, never resent", async () => {
    const t = await start();
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    t.db.$client
      .prepare("UPDATE video_jobs SET status = 'submitting', remote_id = NULL WHERE id = ?")
      .run(jobId);
    t.dueNow();
    await t.video.tick();
    expect(t.job(jobId)).toMatchObject({ status: "failed", errorCode: "video_unconfirmed" });
    expect(t.usage()).toEqual([expect.objectContaining({ s: "unconfirmed" })]);
    expect(t.server.posts()).toHaveLength(1);
  });

  it("B: a refused submit whose release failed, then its conversation deleted: the reservation goes with it", async () => {
    const t = await start({
      server: fakeServer({ submit: () => Response.json({ error: { code: 402 } }, { status: 402 }) }),
    });
    const { jobId, scope } = await t.card();
    const other = await t.card();
    await t.approve(other.jobId, 0);
    const spy = vi.spyOn(t.app.usageStore!, "releaseMedia").mockImplementation(() => {
      throw new Error("transient write failure");
    });
    expect((await t.approve(jobId, 0)).json()).toMatchObject({ errorCode: "video_payment" });
    spy.mockRestore();
    // A job of another conversation stays as it is; this conversation's unresolved reservation is resolved.
    t.app.conversations!.delete(scope.conversationId);
    expect(t.usage().map((u) => u.s)).toEqual([]);
    expect(
      t.db.$client.prepare("SELECT count(*) n FROM usage_records WHERE media_settlement = 'video_job'").get(),
    ).toEqual({
      n: 0,
    });
  });

  it("C: a session ended while the provider answered: the job goes on, the answer carries no card", async () => {
    let onSubmit = () => {};
    const t = await start({
      server: fakeServer({
        submit: (_b, n) => {
          onSubmit();
          return Response.json({ id: rid(n), status: "pending" }, { status: 202 });
        },
      }),
    });
    const { jobId } = await t.card();
    onSubmit = () => t.app.users!.deactivate(t.f.users.owner.id);
    const r = await t.approve(jobId, 0);
    expect(r.statusCode).toBe(403);
    expect(r.json()).toEqual({ error: "forbidden" });
    expect(t.job(jobId)).toMatchObject({ status: "pending", remoteId: rid(1) });
  });

  it("D: at the deadline a job waiting for the file lock ends at once (slot and place free); nothing is stored", async () => {
    const t = await start({
      limits: { deadlineMs: 600, pollMs: 0 },
      server: fakeServer({ poll: (id) => Response.json({ id, status: "completed", usage: { cost: 0.8 } }) }),
    });
    const { jobId, scope } = await t.card();
    await t.approve(jobId, 0);
    let unlock!: () => void;
    const locked = t.app.fileWrites.exclusive(() => new Promise<void>((r) => (unlock = r)));
    const store = vi.spyOn(t.app.files!, "addGenerated");
    const pass = t.video.tick();
    try {
      await vi.waitFor(() => expect(store).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, Math.max(0, t.job(jobId).deadlineAt! - Date.now()) + 100));
      // The next pass ends it in the database while the write still waits: its slot and file place are free.
      await t.video.tick();
      expect(t.job(jobId)).toMatchObject({
        status: "failed",
        errorCode: "video_timeout",
        costMicros: 800_000,
      });
      expect(t.app.files!.placesTaken(scope.conversationId)).toBe(0);
    } finally {
      unlock();
      await locked;
      await pass;
      await t.video.idle();
    }
    expect(t.job(jobId)).toMatchObject({ status: "failed", errorCode: "video_timeout", fileId: null });
    expect(t.db.$client.prepare("SELECT count(*) n FROM files").get()).toEqual({ n: 0 });
    expect(t.usage()).toEqual([expect.objectContaining({ s: "settled", p: 800_000 })]);
  });

  it("E: a lookup error while publishing is not a refusal — notified_at stays empty and it is published later", async () => {
    const t = await start();
    const { jobId, scope } = await t.card();
    await t.approve(jobId, 0);
    const original = t.app.resources.load.bind(t.app.resources);
    let transient = true;
    const spy = vi.spyOn(t.app.resources, "load").mockImplementation((kind, id) => {
      if (transient && kind === "conversation" && id === scope.conversationId) {
        transient = false;
        throw new Error("transient resource read failure");
      }
      return original(kind, id);
    });
    await t.drive(jobId);
    expect(transient).toBe(false);
    expect(t.job(jobId).notifiedAt).toBeNull();
    t.dueNow();
    await t.video.tick();
    spy.mockRestore();
    expect(t.job(jobId).notifiedAt).not.toBeNull();
    expect(t.db.$client.prepare("SELECT kind FROM notifications").all()).toEqual([{ kind: "video_done" }]);
    // A refusal for good (another user's key, the account gone): done, not tried again.
    expect(
      t.app.notifications!.publishOutcome(
        t.f.users.stranger.id,
        { kind: "video_done", url: "/c/x" },
        {
          dedupeKey: `video:${jobId}:end`,
        },
      ),
    ).toEqual({ status: "refused" });
  });

  it("F: a notified_at write that fails never throws out of a pass; the next pass marks it (one notification)", async () => {
    const t = await start();
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    t.db.$client.exec(
      "CREATE TRIGGER r2_notify BEFORE UPDATE OF notified_at ON video_jobs BEGIN SELECT RAISE(ABORT,'transient marker write'); END",
    );
    await t.drive(jobId);
    expect(t.job(jobId).notifiedAt).toBeNull();
    await expect(t.video.tick()).resolves.toBeUndefined();
    // A pass whose own reads fail does not throw either.
    const select = vi.spyOn(t.db, "select").mockImplementationOnce(() => {
      throw new Error("SQLITE_BUSY");
    });
    expect(() => t.video.tick()).not.toThrow();
    select.mockRestore();
    t.db.$client.exec("DROP TRIGGER r2_notify");
    t.dueNow();
    await t.video.tick();
    expect(t.job(jobId).notifiedAt).not.toBeNull();
    expect(t.db.$client.prepare("SELECT count(*) n FROM notifications").get()).toEqual({ n: 1 });
  });

  it("G: the end text says the confirmed cost when there is one, the bound only when none", async () => {
    const { videoEndText } = await import("@agentlee/shared");
    expect(videoEndText("video_timeout", 0.8)).toContain("실제 비용이 기록돼 있어요");
    expect(videoEndText("video_timeout", 0.8)).not.toContain("최대");
    expect(videoEndText("video_timeout", null)).toContain("최대 비용으로 기록");
    expect(videoEndText("video_payment", null)).toContain("비용은 나가지 않았어요");
  });
});

// ---------------------------------------------------------------- review round 3 (#255): the engine on its rows

describe("video jobs — review r3 regressions (the engine's state is the rows)", () => {
  const other = `${KEY}-alternate`;
  /** The fake job server for `KEY`; a second synthetic key OpenRouter takes too (its job requests: 404). */
  const twoKeys = (base = fakeServer()) => {
    const check = fixtureOpenRouterFetch();
    const asOther: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (new Headers(init?.headers).get("authorization") === `Bearer ${other}`) {
        asOther.push(String(input));
        if (String(input).includes("/videos/")) return new Response(null, { status: 404 });
        return check(input, init);
      }
      return base.fetchImpl(input, init);
    }) as typeof fetch;
    return { server: { ...base, fetchImpl }, asOther };
  };

  it("1: a job polls only with the key it was approved under — another key in between is never asked, the job waits", async () => {
    const clock = { t: Date.UTC(2026, 10, 26, 3, 0, 0) };
    const { server, asOther } = twoKeys();
    const t = await start({ server, clock });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    const admin = t.app.media!.admin;
    await admin.registerKey(other, admin.generation(), () => true);
    t.dueNow();
    await t.video.tick();
    await t.video.idle();
    expect(asOther.filter((u) => u.includes("/videos/"))).toEqual([]);
    expect(t.job(jobId)).toMatchObject({ status: "pending" });
    // Never `video_lost` for another key's answer; the deadline ends it, its bound kept.
    clock.t += 3600_000;
    await t.video.tick();
    expect(t.job(jobId)).toMatchObject({ status: "failed", errorCode: "video_timeout" });
    expect(t.usage()).toEqual([expect.objectContaining({ s: "unconfirmed", e: VEO_8S_MICROS })]);
  });

  it("2: a key saved and deleted between two passes expires the waiting cards — the mark never comes back", async () => {
    const { server } = twoKeys();
    const t = await start({ server });
    const { jobId } = await t.card();
    const before = t.app.media!.keys.mark();
    const admin = t.app.media!.admin;
    await admin.registerKey(other, admin.generation(), () => true);
    await admin.deleteKey(admin.generation(), () => true);
    expect(t.app.media!.keys.mark()).not.toBe(before);
    expect(t.job(jobId)).toMatchObject({
      status: "expired",
      errorCode: "video_settings_changed",
      version: 1,
    });
    expect((await t.approve(jobId, 0)).json()).toMatchObject({ error: "video_job_expired" });
    expect(t.server.posts()).toHaveLength(0);
  });

  it("3: deadlines come first: an end write that failed is done by a later pass, even while the file lock is held", async () => {
    const t = await start({
      limits: { deadlineMs: 500, pollMs: 0 },
      server: fakeServer({ poll: (id) => Response.json({ id, status: "completed", usage: { cost: 0.8 } }) }),
    });
    const { jobId, scope } = await t.card();
    await t.approve(jobId, 0);
    let unlock!: () => void;
    const locked = t.app.fileWrites.exclusive(() => new Promise<void>((r) => (unlock = r)));
    const writing = vi.spyOn(t.app.files!, "addGenerated");
    t.dueNow();
    const pass = t.video.tick();
    try {
      await vi.waitFor(() => expect(writing).toHaveBeenCalled());
      t.db.$client.exec(
        "CREATE TRIGGER r3_end BEFORE UPDATE OF status ON video_jobs WHEN NEW.error_code='video_timeout' BEGIN SELECT RAISE(ABORT,'transient end write'); END",
      );
      await new Promise((r) => setTimeout(r, Math.max(0, t.job(jobId).deadlineAt! - Date.now()) + 100));
      await t.video.tick();
      expect(t.job(jobId).status).toBe("downloading");
      t.db.$client.exec("DROP TRIGGER r3_end");
      await t.video.tick();
      expect(t.job(jobId)).toMatchObject({
        status: "failed",
        errorCode: "video_timeout",
        costMicros: 800_000,
      });
      expect(t.app.files!.placesTaken(scope.conversationId)).toBe(0);
    } finally {
      unlock();
      await locked;
      await pass;
      await t.video.idle();
    }
    expect(t.job(jobId)).toMatchObject({ status: "failed", fileId: null });
    expect(t.db.$client.prepare("SELECT count(*) n FROM files").get()).toEqual({ n: 0 });
  });

  it("4: failing notifications back off on their own rows — 50 of one conversation never starve another's", async () => {
    const t = await start();
    const a = await t.card();
    const b = await t.card();
    const ended = (id: string) =>
      t.db.$client
        .prepare(
          "UPDATE video_jobs SET status='failed', error_code='video_timeout', approved_at=?, ended_at=? WHERE id=?",
        )
        .run(Date.now() - 1000, Date.now(), id);
    ended(a.jobId);
    const seed = t.job(a.jobId);
    for (let i = 1; i < 50; i++) ended(t.video.createCard({ ...seed }));
    const good = t.video.createCard({ ...t.job(b.jobId) });
    ended(good);
    const real = t.app.resources.load.bind(t.app.resources);
    vi.spyOn(t.app.resources, "load").mockImplementation((k, id) => {
      if (k === "conversation" && id === seed.conversationId) throw new Error("unreadable single ref");
      return real(k, id);
    });
    for (let i = 0; i < 3; i++) await t.video.tick();
    expect(t.job(good).notifiedAt).not.toBeNull();
    expect(t.db.$client.prepare("SELECT count(*) n FROM notifications").get()).toEqual({ n: 1 });
  });

  it("5: the start never throws; until its recovery succeeded nothing is approved; start again is harmless", async () => {
    const t = await start({ engine: false });
    const { jobId } = await t.card();
    const update = vi.spyOn(t.db, "update").mockImplementationOnce(() => {
      throw new Error("one transient write");
    });
    expect(() => t.video.start()).not.toThrow();
    update.mockRestore();
    expect(t.video.started).toBe(true);
    expect((await t.approve(jobId, 0)).json()).toMatchObject({ error: "video_recovering" });
    t.video.start();
    await t.video.tick();
    expect((await t.approve(jobId, 0)).json()).toMatchObject({ status: "pending" });
    // A first read that fails at the app's own start does not fail `ready()` either.
    const db = createTestDb();
    const app = await buildApp(
      loadConfig({
        NODE_ENV: "test",
        DATA_DIR: path.join(tmp(), "data"),
        MASTER_KEY_PATH: path.join(tmp(), "key"),
        OPENROUTER_API_KEY: KEY,
      }),
      {
        db,
        media: {
          fetchImpl: fakeServer().fetchImpl,
          video: { start: true, probe: () => fixtureVideoProbe() },
        },
      },
    );
    closers.push(() => app.close());
    const real = db.$client.prepare.bind(db.$client);
    let injected = false;
    vi.spyOn(db.$client, "prepare").mockImplementation((q, ...args) => {
      if (!injected && /"video_jobs"/.test(String(q))) {
        injected = true;
        throw new Error("transient first video read");
      }
      return real(q as string, ...(args as []));
    });
    await expect(app.ready()).resolves.toBeDefined();
    expect(injected).toBe(true);
    expect(app.media!.video.started).toBe(true);
  });

  it("6: the end notification opens the conversation (a regenerated reply cannot leave it pointing nowhere)", async () => {
    const t = await start();
    const { jobId, scope } = await t.card();
    await t.approve(jobId, 0);
    await t.drive(jobId);
    expect(t.db.$client.prepare("SELECT url FROM notifications WHERE kind = 'video_done'").get()).toEqual({
      url: `/c/${scope.conversationId}`,
    });
  });

  it("7: while video is on, every settings save judges its model again; turning it off is always allowed", async () => {
    const t = await start({
      server: fakeServer({ catalog: () => [{ ...VEO, pricing_skus: { video_tokens: "0.000007" } }] }),
    });
    const m = t.app.media!;
    await expect(
      m.admin.saveSettings(videoOn({ dailyCostLimitUsd: 23 }), m.settings.revision(), () => true),
    ).rejects.toMatchObject({ code: "media_model_video_token_priced" });
    const off = videoOn({ dailyCostLimitUsd: 23 });
    off.kinds.video = { enabled: false, model: VEO.id };
    await expect(m.admin.saveSettings(off, m.settings.revision(), () => true)).resolves.toMatchObject({
      settings: { kinds: { video: { enabled: false } } },
    });
  });
});

// ---------------------------------------------------------------- review round 4 (#255)

describe("video jobs — review r4 regressions", () => {
  const second = `${KEY}-second`;
  /** Every request answered for `KEY` by the fake server; which key each video request carried, recorded. */
  const recordingKeys = (base = fakeServer()) => {
    const used: { url: string; key: string }[] = [];
    const fetchImpl = (async (u: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization") ?? "";
      if (String(u).startsWith(OPENROUTER_VIDEOS_URL))
        used.push({
          url: String(u),
          key: auth === `Bearer ${second}` ? "second" : auth === `Bearer ${KEY}` ? "env" : "?",
        });
      headers.set("authorization", `Bearer ${KEY}`);
      return base.fetchImpl(u, { ...init, headers });
    }) as typeof fetch;
    return { server: { ...base, fetchImpl }, used };
  };

  it("1 (P1): a key read that fails at approval refuses it — never another account's key; nothing reserved", async () => {
    const { server, used } = recordingKeys();
    let arm = false;
    const t = await start({
      server,
      probe: () => ({
        ...fixtureVideoProbe(),
        ready: async () => {
          arm = true;
          return true;
        },
      }),
    });
    const { admin, keys } = t.app.media!;
    await admin.registerKey(second, admin.generation(), () => true);
    const { jobId } = await t.card();
    expect(t.job(jobId).keyMark).toBe(keys.mark());
    const original = SettingsStore.prototype.get;
    let faults = 0;
    const spy = vi.spyOn(SettingsStore.prototype, "get").mockImplementation(function (
      this: SettingsStore,
      k: string,
    ) {
      if (arm && faults < 2 && k === OPENROUTER_KEY_SETTING) {
        faults++;
        throw new Error("one transient read");
      }
      return original.call(this, k);
    });
    try {
      expect((await t.approve(jobId, 0)).json()).toMatchObject({ error: "video_key_unavailable" });
      expect(t.usage()).toHaveLength(0);
      expect(used.filter((u) => u.url === OPENROUTER_VIDEOS_URL)).toEqual([]);
      expect(t.job(jobId).status).toBe("awaiting_approval");
    } finally {
      spy.mockRestore();
    }
    // Read again: the card's own (admin) key, and only it.
    expect((await t.approve(jobId, 0)).json()).toMatchObject({ status: "pending" });
    expect(used.filter((u) => u.url === OPENROUTER_VIDEOS_URL).map((u) => u.key)).toEqual(["second"]);
  });

  it("2: a 402 whose refusal writes fail is kept by its submit's work — released once the database is back", async () => {
    const clock = { t: Date.now() };
    const t = await start({
      clock,
      limits: { retryMs: 20 },
      server: fakeServer({ submit: () => new Response(null, { status: 402 }) }),
    });
    const { jobId } = await t.card();
    t.db.$client.exec(
      "CREATE TRIGGER temp_refuse BEFORE UPDATE OF status ON video_jobs WHEN NEW.error_code='video_payment' BEGIN SELECT RAISE(ABORT,'transient write'); END",
    );
    await t.approve(jobId, 0);
    // Past its lease, still not judged "not under way" while its work keeps the refusal.
    clock.t = t.due(jobId).at + 1;
    await t.video.tick();
    expect(t.job(jobId).status).toBe("submitting");
    t.db.$client.exec("DROP TRIGGER temp_refuse");
    await vi.waitFor(
      () => expect(t.job(jobId)).toMatchObject({ status: "failed", errorCode: "video_payment" }),
      {
        timeout: 5000,
      },
    );
    expect(t.usage()).toEqual([]);
    expect(t.server.posts()).toHaveLength(1);
  });

  it("3: the admin changes the key while the status is asked: the cost is settled, the content waits for its key", async () => {
    let answer!: () => void;
    const base = fakeServer({
      poll: (id) =>
        new Promise<Response>((r) => {
          answer = () => r(Response.json({ id, status: "completed", usage: { cost: 0.8 } }));
        }),
    });
    const other = `${KEY}-replacement`;
    const check = fixtureOpenRouterFetch();
    const server = {
      ...base,
      fetchImpl: (async (u: string | URL | Request, init?: RequestInit) =>
        new Headers(init?.headers).get("authorization") === `Bearer ${other}`
          ? check(u, init)
          : base.fetchImpl(u, init)) as typeof fetch,
    };
    const t = await start({ server });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    t.dueNow();
    const pass = t.video.tick();
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    const { admin } = t.app.media!;
    await admin.registerKey(other, admin.generation(), () => true);
    answer();
    await pass;
    await t.video.idle();
    expect(base.requests.filter((r) => r.url.includes("/content?"))).toHaveLength(0);
    expect(t.job(jobId)).toMatchObject({ status: "downloading", costMicros: 800_000 });
  });

  it("4: a `done` commit that fails once is not the job's end — it is stored by a later pass", async () => {
    const t = await start({
      server: fakeServer({ poll: (id) => Response.json({ id, status: "completed", usage: { cost: 0.8 } }) }),
    });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    let once = true;
    t.db.$client.function("r4_fault", () => {
      if (once) {
        once = false;
        throw new Error("one transient commit failure");
      }
      return 0;
    });
    t.db.$client.exec(
      "CREATE TRIGGER r4_bad_commit BEFORE UPDATE OF status ON video_jobs WHEN new.status='done' BEGIN SELECT r4_fault(); END",
    );
    t.dueNow();
    await t.video.tick();
    await t.video.idle();
    expect(once).toBe(false);
    expect(t.job(jobId)).toMatchObject({ status: "downloading", fileId: null });
    t.db.$client.exec("DROP TRIGGER r4_bad_commit");
    expect(await t.drive(jobId)).toMatchObject({ status: "done", costMicros: 800_000 });
    expect(t.db.$client.prepare("SELECT count(*) n FROM files").get()).toEqual({ n: 1 });
    expect(t.server.posts()).toHaveLength(1);
  });

  it("5: a download cut at the deadline ends as video_timeout (its settled cost kept)", async () => {
    const base = fakeServer({
      poll: (id) => Response.json({ id, status: "completed", usage: { cost: 0.8 } }),
    });
    const server = {
      ...base,
      fetchImpl: (async (u: string | URL | Request, init?: RequestInit) => {
        if (String(u).includes("/content?"))
          return new Response(
            new ReadableStream({
              start(c) {
                init!.signal!.addEventListener("abort", () => c.error(new Error("connection aborted")), {
                  once: true,
                });
              },
            }),
          );
        return base.fetchImpl(u, init);
      }) as typeof fetch,
    };
    const t = await start({ server, limits: { deadlineMs: 800, pollMs: 0 } });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    t.dueNow();
    await t.video.tick();
    await t.video.idle();
    expect(t.job(jobId)).toMatchObject({ status: "failed", errorCode: "video_timeout", costMicros: 800_000 });
  });

  it("6: a visible status or progress change is a new version (an older answer never wins on the card)", async () => {
    const t = await start();
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    const before = t.video.view(t.job(jobId));
    t.dueNow();
    await t.video.tick();
    const after = t.video.view(t.job(jobId));
    expect(after).toMatchObject({ status: "in_progress", progress: 40 });
    expect(after.version).toBeGreaterThan(before.version);
    expect(newestJob(after, before).status).toBe("in_progress");
  });

  it("7: a key save that rolls back never shows the waiting card an expiry", async () => {
    const t = await start();
    const { jobId } = await t.card();
    const seen: string[] = [];
    const off = t.video.subscribe(jobId, () => seen.push(t.job(jobId).status));
    const { admin, keys } = t.app.media!;
    const mark = keys.mark();
    t.db.$client.exec(`CREATE TABLE r4_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE r4_child (id INTEGER REFERENCES r4_parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER r4_defer AFTER UPDATE OF status ON video_jobs WHEN new.status='expired' BEGIN INSERT INTO r4_child VALUES(123); END`);
    try {
      await expect(admin.registerKey(KEY, admin.generation(), () => true)).rejects.toThrow();
      await new Promise((r) => setImmediate(r));
      expect(t.job(jobId)).toMatchObject({ status: "awaiting_approval", version: 0 });
      expect(keys.mark()).toBe(mark);
      expect(seen).toEqual([]);
    } finally {
      off();
      t.db.$client.exec("DROP TRIGGER r4_defer");
    }
    // A save that commits: the card hears its expiry.
    await admin.registerKey(KEY, admin.generation(), () => true);
    await new Promise((r) => setImmediate(r));
    expect(t.job(jobId).status).toBe("expired");
  });

  it("8: a start sweep that fails is tried again later — around the folders of downloads under way", async () => {
    const t = await start({ engine: false });
    const root = path.join(t.dataDir, "video-scratch");
    const old = path.join(root, crypto.randomUUID());
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, "video.mp4"), "partial");
    const orig = fs.readdirSync;
    const spy = vi.spyOn(fs, "readdirSync").mockImplementation(function (p: fs.PathLike, ...args: unknown[]) {
      if (p === root) throw new Error("one transient scratch read");
      return (orig as (...a: unknown[]) => unknown)(p, ...args);
    } as typeof fs.readdirSync);
    try {
      t.video.start();
    } finally {
      spy.mockRestore();
    }
    expect(fs.existsSync(old)).toBe(true);
    // Approvals are taken (the recovery itself succeeded); the next pass removes the old folder.
    const { jobId } = await t.card();
    expect((await t.approve(jobId, 0)).statusCode).toBe(200);
    await t.video.tick();
    expect(fs.existsSync(old)).toBe(false);
  });

  it("9: settings saved with very many waiting cards: one statement, video turned off", async () => {
    const t = await start();
    const { jobId } = await t.card();
    const db = t.db.$client;
    const columns = (db.prepare("PRAGMA table_info(video_jobs)").all() as { name: string }[]).map(
      (r) => r.name,
    );
    db.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<32766) INSERT INTO video_jobs (${columns.join(",")}) SELECT ${columns
        .map((k) => (k === "id" ? "('copy-' || i)" : `s.${k}`))
        .join(",")} FROM video_jobs s, n WHERE s.id=?`,
    ).run(jobId);
    const { settings, admin } = t.app.media!;
    const off = settings.get();
    off.kinds.video.enabled = false;
    await expect(admin.saveSettings(off, settings.revision(), () => true)).resolves.toBeDefined();
    expect(settings.get().kinds.video.enabled).toBe(false);
    expect(db.prepare("SELECT count(*) n FROM video_jobs WHERE status = 'awaiting_approval'").get()).toEqual({
      n: 0,
    });
  });
});

// ---------------------------------------------------------------- review round 5 (#255)

describe("video jobs — review r5 regressions", () => {
  const refuseWrite = (t: Awaited<ReturnType<typeof start>>) =>
    t.db.$client.exec(
      "CREATE TRIGGER r5_refusal BEFORE UPDATE OF status ON video_jobs WHEN NEW.error_code='video_payment' BEGIN SELECT RAISE(ABORT,'transient write'); END",
    );

  it("1: a conversation deleted while its known 402 is still being recorded: the reservation is released", async () => {
    const t = await start({
      limits: { retryMs: 150 },
      server: fakeServer({ submit: () => new Response(null, { status: 402 }) }),
    });
    const { jobId, scope } = await t.card();
    refuseWrite(t);
    expect((await t.approve(jobId, 0)).json().status).toBe("submitting");
    t.db.$client.exec("DROP TRIGGER r5_refusal");
    const del = await t.app.inject({
      method: "DELETE",
      url: `/api/conversations/${scope.conversationId}`,
      headers: { ...WRITE, cookie: t.f.cookies.owner },
    });
    expect(del.statusCode).toBeLessThan(300);
    expect(t.video.get(jobId)).toBeUndefined();
    await t.video.idle();
    expect(t.usage()).toEqual([]);
    expect(t.server.posts()).toHaveLength(1);
  });

  it("2: a read that fails inside a retry is that retry's failure — the refusal is still recorded, nothing rejects", async () => {
    const t = await start({
      limits: { retryMs: 100 },
      server: fakeServer({ submit: () => new Response(null, { status: 402 }) }),
    });
    const { jobId } = await t.card();
    refuseWrite(t);
    expect((await t.approve(jobId, 0)).json().status).toBe("submitting");
    t.db.$client.exec("DROP TRIGGER r5_refusal");
    const read = t.video.get.bind(t.video);
    const spy = vi
      .spyOn(t.video, "get")
      .mockImplementationOnce(() => {
        throw new Error("transient read");
      })
      .mockImplementation(read);
    try {
      await expect(t.video.idle()).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(t.job(jobId)).toMatchObject({ status: "failed", errorCode: "video_payment" });
    expect(t.usage()).toEqual([]);
  });

  it("3: a state read that fails in the file lock's guard: the job stays downloading and is stored by a later pass", async () => {
    const clock = { t: Date.now() };
    const t = await start({
      clock,
      server: fakeServer({ poll: (id) => Response.json({ id, status: "completed", usage: { cost: 0.8 } }) }),
    });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    const approved = clock.t;
    const store = t.app.files!;
    const add = store.addGenerated.bind(store);
    const spy = vi.spyOn(store, "addGenerated").mockImplementationOnce((input) =>
      add({
        ...input,
        guard: () => {
          const once = vi.spyOn(t.video, "get").mockImplementationOnce(() => {
            throw new Error("temporary DB read failure in file guard");
          });
          try {
            return input.guard!();
          } finally {
            once.mockRestore();
          }
        },
      }),
    );
    clock.t = approved + 45 * 60_000;
    await t.video.tick();
    await t.video.idle();
    spy.mockRestore();
    expect(t.job(jobId)).toMatchObject({ status: "downloading", fileId: null });
    // A short backoff, not the lease.
    expect(t.due(jobId).at - clock.t).toBeLessThanOrEqual(5 * 60_000);
    for (let i = 0; i < 80 && t.job(jobId).status === "downloading"; i++) {
      clock.t += 5_000;
      await t.video.tick();
      await t.video.idle();
    }
    expect(t.job(jobId)).toMatchObject({ status: "done", costMicros: 800_000 });
    // This process's own lease with no work of it under way (its work ended without clearing it) is taken at once.
    const other = await t.card();
    await t.approve(other.jobId, 0);
    t.db.$client
      .prepare("UPDATE video_jobs SET next_at = ?, lease_boot = ?, lease_until = ? WHERE id = ?")
      .run(clock.t + 60_000, t.video.boot, clock.t + 17 * 60_000, other.jobId);
    await t.video.tick();
    await t.video.idle();
    expect(t.job(other.jobId).status).not.toBe("pending");
  });

  it("4: a terminal answer handled at the deadline ends as video_timeout", async () => {
    const clock = { t: Date.now() };
    const deadline = clock.t + 3_600_000;
    const t = await start({
      clock,
      server: fakeServer({
        poll: (id) => {
          clock.t = deadline;
          return Response.json({ id, status: "expired" });
        },
      }),
    });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    clock.t = deadline - 1;
    t.dueNow();
    await t.video.tick();
    await t.video.idle();
    expect(t.job(jobId)).toMatchObject({ status: "failed", errorCode: "video_timeout" });
    expect(t.usage()[0]?.s).toBe("unconfirmed");
  });

  it("5: a retried sweep never removes a readiness check's folder under way", async () => {
    const slot: { probe?: VideoProbe } = {};
    const t = await start({ engine: false, probe: () => slot.probe });
    const root = path.join(t.dataDir, "video-scratch");
    fs.mkdirSync(root, { recursive: true });
    const original = fs.readdirSync;
    const spy = vi.spyOn(fs, "readdirSync").mockImplementation(function (p: fs.PathLike, ...args: unknown[]) {
      if (p === root) throw new Error("temporary scratch error");
      return (original as (...a: unknown[]) => unknown)(p, ...args);
    } as typeof fs.readdirSync);
    try {
      t.video.start();
    } finally {
      spy.mockRestore();
    }
    const probe = fixtureVideoProbe(t.dataDir);
    slot.probe = probe;
    const check = probe.check.bind(probe);
    let readyFile: string | undefined;
    let proceed!: () => void;
    probe.check = async (file, signal) => {
      readyFile = file;
      await new Promise<void>((r) => (proceed = r));
      return check(file, signal);
    };
    const { jobId } = await t.card();
    const approval = t.approve(jobId, 0);
    await vi.waitFor(() => expect(readyFile).toBeTruthy());
    await t.video.tick();
    expect(fs.existsSync(readyFile!)).toBe(true);
    proceed();
    expect((await approval).json()).toMatchObject({ status: "pending" });
  });

  it("6: a working folder whose removal failed is swept by a later pass", async () => {
    const base = fakeServer({
      poll: (id) => Response.json({ id, status: "completed", usage: { cost: 0.8 } }),
    });
    const t = await start({
      server: base,
      probe: () => ({ ready: async () => true, check: async () => "failed" }),
    });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    const root = path.join(t.dataDir, "video-scratch");
    const rm = fs.rmSync;
    const spy = vi.spyOn(fs, "rmSync").mockImplementation((file, ...args) => {
      if (typeof file === "string" && path.dirname(file) === root) throw new Error("transient cleanup error");
      return rm(file, ...args);
    });
    try {
      await t.drive(jobId);
    } finally {
      spy.mockRestore();
    }
    expect(fs.readdirSync(root)).toHaveLength(1);
    await t.video.tick();
    expect(fs.readdirSync(root)).toEqual([]);
  });
});

// ---------------------------------------------------------------- review round 6 (#255)

describe("video jobs — review r6 regressions (explicit leases, one end judgement)", () => {
  const completed = (id: string) => Response.json({ id, status: "completed", usage: { cost: 0.8 } });
  const mp4 = () => new Response(new Uint8Array(fixtureMp4()), { headers: { "content-type": "video/mp4" } });
  const contents = (server: ReturnType<typeof fakeServer>) =>
    server.requests.filter((r) => r.url.includes("/content?")).length;

  it("A: a lease of this process whose work ended without clearing it is taken by the next pass, whatever its time left", async () => {
    const base = Date.now();
    const min = 60_000;
    const clock = { t: base };
    const server = fakeServer({
      poll: (id) => completed(id),
      content: () => {
        clock.t = base + 56 * min;
        return mp4();
      },
    });
    const t = await start({ clock, server });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    t.db.$client.exec(`
      CREATE TRIGGER r6_commit BEFORE UPDATE OF status ON video_jobs WHEN NEW.status='done' BEGIN SELECT RAISE(ABORT,'temporary commit failure'); END;
      CREATE TRIGGER r6_backoff BEFORE UPDATE OF failures ON video_jobs WHEN NEW.failures>0 BEGIN SELECT RAISE(ABORT,'temporary schedule write failure'); END;
    `);
    clock.t = base + 43 * min;
    t.dueNow();
    await t.video.tick();
    await t.video.idle();
    t.db.$client.exec("DROP TRIGGER r6_commit; DROP TRIGGER r6_backoff");
    expect(t.job(jobId)).toMatchObject({ status: "downloading", leaseBoot: t.video.boot, fileId: null });
    clock.t += 5000;
    await t.video.tick();
    await t.video.idle();
    expect(t.job(jobId)).toMatchObject({ status: "done", costMicros: 800_000, leaseBoot: null });
    expect(contents(server)).toBe(2);
    expect(server.posts()).toHaveLength(1);
  });

  it("B: a held refusal wins over the deadline — released, its own code, never charged", async () => {
    const base = Date.now();
    const clock = { t: base };
    const t = await start({
      clock,
      server: fakeServer({ submit: () => new Response(null, { status: 402 }) }),
      limits: { retryMs: 60_000 },
    });
    const { jobId, scope } = await t.card();
    t.db.$client.exec(
      "CREATE TRIGGER r6_refusal BEFORE UPDATE OF status ON video_jobs WHEN NEW.error_code='video_payment' BEGIN SELECT RAISE(ABORT,'transient write'); END",
    );
    expect((await t.approve(jobId, 0)).json().status).toBe("submitting");
    t.db.$client.exec("DROP TRIGGER r6_refusal");
    clock.t = base + 3_600_000;
    await t.video.tick();
    expect(t.job(jobId)).toMatchObject({ status: "failed", errorCode: "video_payment" });
    expect(t.usage()).toEqual([]);
    t.app.conversations!.delete(scope.conversationId);
    expect(t.usage()).toEqual([]);
  });

  it("B: a submit still without its answer when the conversation goes keeps its bound", async () => {
    let deliver!: (r: Response) => void;
    const t = await start({
      server: fakeServer({ submit: () => new Promise<Response>((r) => (deliver = r)) }),
    });
    const { jobId, scope } = await t.card();
    const sending = t.approve(jobId, 0);
    await vi.waitFor(() => expect(deliver).toBeDefined());
    t.app.conversations!.delete(scope.conversationId);
    deliver(Response.json({ id: rid(1) }, { status: 202 }));
    await sending;
    await t.video.idle();
    await t.video.tick();
    expect(t.usage()).toEqual([expect.objectContaining({ s: "unconfirmed", e: VEO_8S_MICROS })]);
    expect(t.server.posts()).toHaveLength(1);
  });

  it("B: an HTTP 410 handled at the deadline ends as video_timeout", async () => {
    const base = Date.now();
    const clock = { t: base };
    const t = await start({
      clock,
      server: fakeServer({
        poll: () => {
          clock.t = base + 3_600_000;
          return new Response(null, { status: 410 });
        },
      }),
    });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    clock.t = base + 3_600_000 - 1;
    t.dueNow();
    await t.video.tick();
    await t.video.idle();
    expect(t.job(jobId)).toMatchObject({ status: "failed", errorCode: "video_timeout" });
    expect(t.usage()[0]?.s).toBe("unconfirmed");
  });

  it("C: an event that cannot be built closes its stream (never left open behind the job)", async () => {
    const clock = { t: Date.now() };
    const t = await start({ clock, server: fakeServer({ poll: (id) => completed(id) }) });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    const watching = vi.spyOn(t.video, "subscribe");
    let ended = false;
    const sse = t.api(t.f.cookies.owner, "GET", `/api/video-jobs/${jobId}/events`).then((r) => {
      ended = true;
      return r;
    });
    await vi.waitFor(() => expect(watching).toHaveBeenCalled());
    const get = vi.spyOn(t.app.files!, "get").mockImplementationOnce(() => {
      throw new Error("temporary file lookup failure");
    });
    t.dueNow();
    await t.video.tick();
    await t.video.idle();
    get.mockRestore();
    expect(t.job(jobId).status).toBe("done");
    await vi.waitFor(() => expect(ended).toBe(true));
    const frames = (await sse).body
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => (JSON.parse(l.slice(6)) as { status: string }).status);
    expect(frames[0]).toBe("pending");
    // A new read (the card's fallback) has the end.
    expect((await t.api(t.f.cookies.owner, "GET", `/api/video-jobs/${jobId}`)).json().status).toBe("done");
  });

  it("D: a readiness check's folder whose removal failed is swept by a later pass", async () => {
    const slot = { dir: "" };
    const t = await start({ probe: () => fixtureVideoProbe(slot.dir) });
    slot.dir = t.dataDir;
    const { jobId } = await t.card();
    const root = path.join(t.dataDir, "video-scratch");
    const rm = fs.rmSync;
    const spy = vi.spyOn(fs, "rmSync").mockImplementation((f, ...args) => {
      if (typeof f === "string" && path.dirname(f) === root) throw new Error("temporary cleanup error");
      return rm(f, ...args);
    });
    try {
      expect((await t.approve(jobId, 0)).json().status).toBe("pending");
    } finally {
      spy.mockRestore();
    }
    expect(fs.readdirSync(root)).toHaveLength(1);
    await t.video.tick();
    expect(fs.readdirSync(root)).toEqual([]);
  });
});

// ---------------------------------------------------------------- review round 7 (#255)

describe("video jobs — review r7 regressions (held outcomes)", () => {
  const completed = (id: string) => Response.json({ id, status: "completed", usage: { cost: 0.8 } });
  const restart = (t: Awaited<ReturnType<typeof start>>, server: ReturnType<typeof fakeServer>) => {
    const next = new VideoJobs({
      db: t.db,
      files: () => t.app.files,
      conversations: t.app.conversations!,
      keys: t.app.media!.keys,
      settings: t.app.media!.settings,
      budget: t.app.media!.budget,
      usage: t.app.usageStore,
      users: t.app.users!,
      notifications: () => t.app.notifications,
      probe: () => fixtureVideoProbe(),
      dataDir: t.dataDir,
      fetchImpl: server.fetchImpl,
      limits: { tickMs: 3_600_000 },
    });
    next.start();
    closers.push(() => next.stop());
    return next;
  };

  it("1: a reported cost whose write fails once is recorded by its own retry — not lost to the deadline", async () => {
    const clock = { t: Date.now() };
    const server = fakeServer({ poll: (id) => completed(id) });
    const t = await start({ server, clock, limits: { retryMs: 20 } });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    const deadline = t.job(jobId).deadlineAt!;
    clock.t = deadline - 25_000;
    const settle = vi.spyOn(t.app.usageStore!, "settleMedia").mockImplementationOnce(() => {
      throw new Error("temporary write");
    });
    t.dueNow();
    await t.video.tick();
    settle.mockRestore();
    await vi.waitFor(() => expect(t.job(jobId).costMicros).toBe(800_000), { timeout: 5000 });
    expect(t.usage()).toEqual([expect.objectContaining({ s: "settled", p: 800_000 })]);
    // The status was asked once for it: the cost was not asked again.
    expect(server.requests.filter((x) => x.url === videoStatusUrl(rid(1)))).toHaveLength(1);
  });

  it("1: a cost still held at the deadline is recorded with the timeout", async () => {
    const clock = { t: Date.now() };
    const server = fakeServer({ poll: (id) => completed(id) });
    const t = await start({ server, clock, limits: { retryMs: 60_000 } });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    const settle = vi.spyOn(t.app.usageStore!, "settleMedia").mockImplementationOnce(() => {
      throw new Error("temporary write");
    });
    t.dueNow();
    await t.video.tick();
    settle.mockRestore();
    clock.t = t.job(jobId).deadlineAt!;
    await t.video.tick();
    expect(t.job(jobId)).toMatchObject({ status: "failed", errorCode: "video_timeout", costMicros: 800_000 });
    expect(t.usage()).toEqual([expect.objectContaining({ s: "settled", p: 800_000 })]);
  });

  it("1: a completed answer handled exactly at the deadline records its cost", async () => {
    const base = Date.now();
    const clock = { t: base };
    const server = fakeServer({
      poll: (id) => {
        clock.t = base + 3_600_000;
        return completed(id);
      },
    });
    const t = await start({ server, clock });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    clock.t = base + 3_600_000 - 1;
    t.dueNow();
    await t.video.tick();
    await t.video.idle();
    expect(t.job(jobId)).toMatchObject({ status: "failed", errorCode: "video_timeout", costMicros: 800_000 });
    expect(t.usage()).toEqual([expect.objectContaining({ s: "settled", p: 800_000 })]);
    expect(server.requests.filter((x) => x.url.includes("/content?"))).toHaveLength(0);
  });

  for (const kind of ["402", "202"] as const)
    it(`2: a graceful stop records a held ${kind} before the database goes`, async () => {
      const server = fakeServer({
        submit: () =>
          kind === "402"
            ? new Response(null, { status: 402 })
            : Response.json({ id: rid(1) }, { status: 202 }),
      });
      const t = await start({ server, limits: { retryMs: 30_000 } });
      const { jobId } = await t.card();
      const condition = kind === "402" ? "NEW.error_code='video_payment'" : "NEW.status='pending'";
      t.db.$client.exec(
        `CREATE TRIGGER r7_block BEFORE UPDATE OF status ON video_jobs WHEN ${condition} BEGIN SELECT RAISE(ABORT,'temporary'); END`,
      );
      expect((await t.approve(jobId, 0)).json().status).toBe("submitting");
      t.db.$client.exec("DROP TRIGGER r7_block");
      await t.video.stop();
      if (kind === "402") {
        expect(t.job(jobId)).toMatchObject({ status: "failed", errorCode: "video_payment" });
        expect(t.usage()).toEqual([]);
      } else {
        expect(t.job(jobId)).toMatchObject({ status: "pending", remoteId: rid(1) });
        const next = restart(t, server);
        for (let i = 0; i < 5 && next.get(jobId)!.status !== "done"; i++) {
          t.dueNow();
          await next.tick();
          await next.idle();
        }
        expect(next.get(jobId)!.status).toBe("done");
      }
      expect(server.posts()).toHaveLength(1);
    });

  it("3: the engine stopping while the model is looked up: nothing reserved or sent", async () => {
    const base = fakeServer();
    let hold = false;
    let resume!: () => void;
    const fetchImpl: typeof fetch = async (url, opts) => {
      if (hold && String(url) === MEDIA_CATALOG_URLS.video) await new Promise<void>((r) => (resume = r));
      return base.fetchImpl(url, opts);
    };
    const t = await start({ server: { ...base, fetchImpl } });
    const { jobId } = await t.card();
    hold = true;
    const request = t.approve(jobId, 0);
    await vi.waitFor(() => expect(resume).toBeDefined());
    await t.video.stop();
    resume();
    expect((await request).json()).toMatchObject({ error: "video_engine_unavailable" });
    expect(base.posts()).toHaveLength(0);
    expect(t.usage()).toEqual([]);
    expect(t.job(jobId).status).toBe("awaiting_approval");
  });

  it("4: a long retry leaves no abort listeners behind its waits", async () => {
    const { getEventListeners } = (await import("node:events")) as unknown as Pick<
      typeof EventEmitter,
      "getEventListeners"
    >;
    const t = await start({
      limits: { retryMs: 10 },
      server: fakeServer({ submit: () => new Response(null, { status: 402 }) }),
    });
    const { jobId } = await t.card();
    t.db.$client.exec(
      "CREATE TRIGGER r7_refuse BEFORE UPDATE OF status ON video_jobs WHEN NEW.error_code='video_payment' BEGIN SELECT RAISE(ABORT,'temporary'); END",
    );
    expect((await t.approve(jobId, 0)).json().status).toBe("submitting");
    const { stop } = (
      t.video as unknown as { inflight: Map<string, { stop: AbortController }> }
    ).inflight.get(jobId)!;
    await new Promise((r) => setTimeout(r, 400));
    expect(getEventListeners(stop.signal, "abort").length).toBeLessThanOrEqual(1);
    t.db.$client.exec("DROP TRIGGER r7_refuse");
    await vi.waitFor(() => expect(t.job(jobId).errorCode).toBe("video_payment"), { timeout: 5000 });
    expect(t.usage()).toEqual([]);
  });

  it("5: a provenance read that fails before the inline file is opened leaves no descriptor", async () => {
    const t = await start();
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    const row = await t.drive(jobId);
    const store = t.app.files!;
    const open = vi.spyOn(store, "open");
    const fail = vi.spyOn(store, "isVerifiedVideo").mockImplementationOnce(() => {
      throw new Error("transient read failure");
    });
    try {
      const url = `/api/files/${row.fileId}/content?inline=1`;
      expect((await t.api(t.f.cookies.owner, "GET", url)).statusCode).toBe(500);
      expect(open).not.toHaveBeenCalled();
      expect((await t.api(t.f.cookies.owner, "GET", url)).statusCode).toBe(200);
    } finally {
      fail.mockRestore();
      open.mockRestore();
    }
  });
});

// ---------------------------------------------------------------- review round 8 (#255)

describe("video jobs — review r8 regressions (a held outcome is dropped only once its row reflects it)", () => {
  const completed = (id: string, usd = 0.8) =>
    Response.json({ id, status: "completed", usage: { cost: usd } });
  const noWrite = () => {
    throw new Error("temporary write");
  };
  const restart = (t: Awaited<ReturnType<typeof start>>) => {
    const next = new VideoJobs({
      db: t.db,
      files: () => t.app.files,
      conversations: t.app.conversations!,
      keys: t.app.media!.keys,
      settings: t.app.media!.settings,
      budget: t.app.media!.budget,
      usage: t.app.usageStore,
      users: t.app.users!,
      notifications: () => t.app.notifications,
      probe: () => fixtureVideoProbe(),
      dataDir: t.dataDir,
      fetchImpl: t.server.fetchImpl,
      limits: { tickMs: 3_600_000 },
    });
    next.start();
    closers.push(() => next.stop());
    return next;
  };

  it("1: an accepted id whose commit's read-back failed is recorded — polling resumes", async () => {
    const clock = { t: Date.now() };
    const t = await start({ clock, limits: { retryMs: 10 } });
    const { jobId } = await t.card();
    const read = t.video.get.bind(t.video);
    let injected = 0;
    const spy = vi.spyOn(t.video, "get").mockImplementation((id) => {
      const row = read(id);
      if (row?.status === "pending" && injected === 0) {
        injected++;
        noWrite();
      }
      return row;
    });
    await t.approve(jobId, 0);
    expect(injected).toBe(1);
    spy.mockRestore();
    await t.video.idle();
    expect(await t.drive(jobId)).toMatchObject({ status: "done" });
    expect(t.server.requests.filter((r) => r.url === videoStatusUrl(rid(1))).length).toBeGreaterThan(0);
    expect(t.server.posts()).toHaveLength(1);
  });

  it("2: a conversation deleted while a reported cost is held: the delete settles it first", async () => {
    const server = fakeServer({ poll: (id) => completed(id) });
    const t = await start({ server, limits: { retryMs: 30_000 } });
    const { jobId, scope } = await t.card();
    await t.approve(jobId, 0);
    const settle = vi.spyOn(t.app.usageStore!, "settleMedia").mockImplementationOnce(noWrite);
    t.dueNow();
    await t.video.tick();
    settle.mockRestore();
    expect(t.usage()[0]).toMatchObject({ s: "video_job", p: null });
    const res = await t.app.inject({
      method: "DELETE",
      url: `/api/conversations/${scope.conversationId}`,
      headers: { ...WRITE, cookie: t.f.cookies.owner },
    });
    expect(res.statusCode).toBeLessThan(300);
    await t.video.idle();
    expect(t.video.get(jobId)).toBeUndefined();
    expect(t.usage()).toEqual([expect.objectContaining({ s: "settled", p: 800_000 })]);
  });

  it("2: a delete whose settling of a held cost fails rolls back (the job and its cost stay)", async () => {
    const server = fakeServer({ poll: (id) => completed(id) });
    const t = await start({ server, limits: { retryMs: 30_000 } });
    const { jobId, scope } = await t.card();
    await t.approve(jobId, 0);
    const settle = vi.spyOn(t.app.usageStore!, "settleMedia").mockImplementation(noWrite);
    t.dueNow();
    await t.video.tick();
    expect(() => t.app.conversations!.delete(scope.conversationId)).toThrow();
    settle.mockRestore();
    expect(t.video.get(jobId)).toBeDefined();
  });

  it("3: a cost parsed from a completed answer is held before any further read", async () => {
    const clock = { t: Date.now() };
    let failNext = false;
    const server = fakeServer({
      poll: (id) => {
        failNext = true;
        return completed(id);
      },
    });
    const t = await start({ clock, server, limits: { retryMs: 20 } });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    const deadline = t.job(jobId).deadlineAt!;
    const read = t.video.get.bind(t.video);
    const spy = vi.spyOn(t.video, "get").mockImplementation((id) => {
      if (failNext) {
        failNext = false;
        noWrite();
      }
      return read(id);
    });
    clock.t = deadline - 25_000;
    t.dueNow();
    await t.video.tick();
    spy.mockRestore();
    await vi.waitFor(() => expect(t.job(jobId).costMicros).toBe(800_000), { timeout: 5000 });
    expect(t.usage()[0]).toMatchObject({ s: "settled", p: 800_000 });
    expect(server.requests.filter((r) => r.url === videoStatusUrl(rid(1)))).toHaveLength(1);
  });

  it("4: a stop waits for a submit's answer and records the refusal it got meanwhile", async () => {
    let finishCancel: (() => void) | undefined;
    const server = fakeServer({
      submit: () =>
        new Response(
          new ReadableStream({
            cancel() {
              return new Promise<void>((resolve) => (finishCancel = resolve));
            },
          }),
          { status: 402 },
        ),
    });
    const t = await start({ server, limits: { retryMs: 15 } });
    const { jobId } = await t.card();
    const release = vi
      .spyOn(t.app.usageStore!, "releaseVideoMedia")
      .mockImplementationOnce(noWrite)
      .mockImplementationOnce(noWrite);
    const approval = t.approve(jobId, 0);
    await vi.waitFor(() => expect(finishCancel).toBeDefined());
    const stopped = t.video.stop();
    finishCancel!();
    await Promise.all([approval, stopped]);
    release.mockRestore();
    expect(t.job(jobId)).toMatchObject({ status: "failed", errorCode: "video_payment" });
    expect(t.usage()).toEqual([]);
    const next = restart(t);
    await next.tick();
    expect(next.get(jobId)).toMatchObject({ errorCode: "video_payment" });
    expect(server.posts()).toHaveLength(1);
  });

  it("4: a retry's held cost is recorded by the stop's final flush", async () => {
    const server = fakeServer({ poll: (id, n) => completed(id, n === 1 ? 0.8 : 0.99) });
    const t = await start({ server, limits: { retryMs: 30_000 } });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    const settle = vi.spyOn(t.app.usageStore!, "settleMedia").mockImplementationOnce(noWrite);
    t.dueNow();
    await t.video.tick();
    await t.video.stop();
    settle.mockRestore();
    expect(t.job(jobId).costMicros).toBe(800_000);
    expect(t.usage()).toEqual([expect.objectContaining({ s: "settled", p: 800_000 })]);
  });

  it("5: a cost recorded by its retry is a new version the open card hears", async () => {
    const t = await start({ server: fakeServer({ poll: (id) => completed(id) }), limits: { retryMs: 20 } });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    const seen: (number | null)[] = [];
    const off = t.video.subscribe(jobId, () => seen.push(t.video.view(t.job(jobId)).costUsd));
    const settle = vi.spyOn(t.app.usageStore!, "settleMedia").mockImplementationOnce(noWrite);
    const before = t.job(jobId).version;
    t.dueNow();
    await t.video.tick();
    settle.mockRestore();
    await vi.waitFor(() => expect(t.job(jobId).costMicros).toBe(800_000), { timeout: 5000 });
    off();
    expect(t.job(jobId).version).toBeGreaterThan(before);
    expect(seen).toContain(0.8);
  });
});

// ---------------------------------------------------------------- review round 9 (#255)

describe("video jobs — review r9 regressions (outcomes held at once; one stop budget)", () => {
  const completed = (id: string, usd = 0.8) =>
    Response.json({ id, status: "completed", usage: { cost: usd } });
  const noWrite = () => {
    throw new Error("temporary write");
  };

  it("1: the stop's flush keeps trying an outcome until the row reflects it (an accepted id)", async () => {
    const t = await start({ limits: { retryMs: 30_000 } });
    const { jobId } = await t.card();
    let failed = 0;
    t.db.$client.function("r9_fail", () => {
      if (++failed <= 2) throw new Error("temporary");
      return 0;
    });
    t.db.$client.exec(
      "CREATE TRIGGER r9_accept BEFORE UPDATE OF remote_id ON video_jobs WHEN NEW.remote_id IS NOT NULL BEGIN SELECT r9_fail(); END",
    );
    await t.approve(jobId, 0);
    expect(t.job(jobId)).toMatchObject({ status: "submitting", remoteId: null });
    await t.video.stop();
    expect(failed).toBeGreaterThanOrEqual(3);
    expect(t.job(jobId)).toMatchObject({ status: "pending", remoteId: rid(1) });
    t.db.$client.exec("DROP TRIGGER r9_accept");
  });

  it("1: … and a reported cost", async () => {
    const t = await start({
      server: fakeServer({ poll: (id) => completed(id) }),
      limits: { retryMs: 30_000 },
    });
    const { jobId } = await t.card();
    await t.approve(jobId, 0);
    const settle = vi
      .spyOn(t.app.usageStore!, "settleMedia")
      .mockImplementationOnce(noWrite)
      .mockImplementationOnce(noWrite);
    t.dueNow();
    await t.video.tick();
    await t.video.stop();
    settle.mockRestore();
    expect(t.job(jobId).costMicros).toBe(800_000);
    expect(t.usage()).toEqual([expect.objectContaining({ s: "settled", p: 800_000 })]);
  });

  it("1: an outcome the database never takes within the budget is logged (video.held_lost) — the stop still returns", async () => {
    const t = await start({ limits: { retryMs: 30_000 } });
    const { jobId } = await t.card();
    t.db.$client.exec(
      "CREATE TRIGGER r9_never BEFORE UPDATE OF remote_id ON video_jobs WHEN NEW.remote_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'unwritable'); END",
    );
    await t.approve(jobId, 0);
    const lines: unknown[] = [];
    const log = vi
      .spyOn(t.app.log, "warn")
      .mockImplementation(((...a: unknown[]) => void lines.push(a)) as never);
    try {
      const before = Date.now();
      await t.video.stop();
      expect(Date.now() - before).toBeLessThan(12_000);
      expect(JSON.stringify(lines)).toContain("video.held_lost");
    } finally {
      log.mockRestore();
      t.db.$client.exec("DROP TRIGGER r9_never");
    }
  }, 30_000);

  it("2: a 402 is known the moment its headers come — a delete before its body is let go releases the bound", async () => {
    let finishCancel: (() => void) | undefined;
    const server = fakeServer({
      submit: () =>
        new Response(
          new ReadableStream({
            cancel() {
              return new Promise<void>((resolve) => (finishCancel = resolve));
            },
          }),
          { status: 402 },
        ),
    });
    const t = await start({ server, limits: { retryMs: 5 } });
    const { jobId, scope } = await t.card();
    const approval = t.approve(jobId, 0);
    await vi.waitFor(() => expect(finishCancel).toBeDefined());
    try {
      const del = await t.app.inject({
        method: "DELETE",
        url: `/api/conversations/${scope.conversationId}`,
        headers: { ...WRITE, cookie: t.f.cookies.owner },
      });
      expect(del.statusCode).toBe(200);
    } finally {
      finishCancel!();
    }
    await approval;
    await t.video.idle();
    expect(t.video.get(jobId)).toBeUndefined();
    expect(t.usage()).toEqual([]);
    expect(server.posts()).toHaveLength(1);
  });

  it("3 (memory): a stop with a submit still waiting returns within its one budget and records a held id", async () => {
    let unblock: ((r: Response) => void) | undefined;
    const server = fakeServer({
      submit: (_b, n) =>
        n === 1
          ? new Promise<Response>((resolve) => (unblock = resolve))
          : Response.json({ id: rid(n) }, { status: 202 }),
    });
    const t = await start({ server, limits: { retryMs: 30_000 } });
    const first = await t.card();
    const second = await t.card();
    const a = t.approve(first.jobId, 0);
    await vi.waitFor(() => expect(unblock).toBeDefined());
    t.db.$client.exec(
      "CREATE TRIGGER r9_once BEFORE UPDATE OF remote_id ON video_jobs BEGIN SELECT RAISE(ABORT,'temporary'); END",
    );
    await t.approve(second.jobId, 0);
    t.db.$client.exec("DROP TRIGGER r9_once");
    const before = Date.now();
    await t.video.stop();
    expect(Date.now() - before).toBeLessThan(11_500);
    expect(t.job(second.jobId)).toMatchObject({ status: "pending", remoteId: rid(2) });
    unblock!(new Response(null, { status: 503 }));
    await a;
  }, 30_000);
});

// ---------------------------------------------------------------- review round 10 (#255)

describe("video jobs — review r10 regressions (a closed shutdown path)", () => {
  const lockWith = async (t: Awaited<ReturnType<typeof start>>) => {
    const DatabaseCtor = (await import("better-sqlite3")).default;
    const writer = new DatabaseCtor(t.db.$client.name);
    writer.exec("BEGIN IMMEDIATE");
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        writer.exec("ROLLBACK");
        writer.close();
      },
    };
  };
  const restart = (t: Awaited<ReturnType<typeof start>>) => {
    const next = new VideoJobs({
      db: t.db,
      files: () => t.app.files,
      conversations: t.app.conversations!,
      keys: t.app.media!.keys,
      settings: t.app.media!.settings,
      budget: t.app.media!.budget,
      usage: t.app.usageStore,
      users: t.app.users!,
      notifications: () => t.app.notifications,
      probe: () => fixtureVideoProbe(),
      dataDir: t.dataDir,
      fetchImpl: t.server.fetchImpl,
      limits: { tickMs: 3_600_000 },
    });
    next.start();
    closers.push(() => next.stop());
    return next;
  };

  it("1: an accepted id that arrives during the flush is collected again and recorded", async () => {
    let sendLate!: (res: Response) => void;
    const server = fakeServer({
      submit: (_, n) =>
        n === 1
          ? Response.json({ id: rid(1) }, { status: 202 })
          : new Promise<Response>((resolve) => (sendLate = resolve)),
    });
    const t = await start({ server, limits: { retryMs: 30_000 } });
    const a = await t.card();
    const b = await t.card();
    let triesA = 0;
    let triesB = 0;
    t.db.$client.function("r10_fault", (id: unknown) => {
      if (id === a.jobId) {
        triesA++;
        if (triesA === 2) queueMicrotask(() => sendLate(Response.json({ id: rid(2) }, { status: 202 })));
        if (triesA <= 2) throw new Error("transient A");
      }
      if (id === b.jobId && ++triesB === 1) throw new Error("transient B");
      return 0;
    });
    t.db.$client.exec(
      "CREATE TRIGGER r10_few BEFORE UPDATE OF remote_id ON video_jobs BEGIN SELECT r10_fault(NEW.id); END",
    );
    await t.approve(a.jobId, 0);
    const second = t.approve(b.jobId, 0);
    await vi.waitFor(() => expect(sendLate).toBeDefined());
    const before = t.db.$client.pragma("busy_timeout", { simple: true });
    await Promise.all([t.video.stop(), second]);
    t.db.$client.exec("DROP TRIGGER r10_few");
    expect(t.job(a.jobId).remoteId).toBe(rid(1));
    expect(t.job(b.jobId)).toMatchObject({ status: "pending", remoteId: rid(2) });
    expect(triesB).toBeGreaterThanOrEqual(2);
    expect(t.db.$client.pragma("busy_timeout", { simple: true })).toBe(before);
  });

  it("2: answers that arrive while stopping are written by the flush only — the budget holds under a held lock", async () => {
    let sendA!: (r: Response) => void;
    let sendB!: (r: Response) => void;
    let n = 0;
    const server = fakeServer({
      submit: () => new Promise<Response>((r) => (++n === 1 ? (sendA = r) : (sendB = r))),
    });
    const t = await start({ server, dbFile: true, limits: { retryMs: 30_000 } });
    const a = await t.card();
    const b = await t.card();
    const first = t.approve(a.jobId, 0);
    await vi.waitFor(() => expect(sendA).toBeDefined());
    const second = t.approve(b.jobId, 0);
    await vi.waitFor(() => expect(sendB).toBeDefined());
    const lock = await lockWith(t);
    try {
      const started = Date.now();
      const stop = t.video.stop();
      setTimeout(() => {
        sendA(Response.json({ id: rid(1) }, { status: 202 }));
        sendB(Response.json({ id: rid(2) }, { status: 202 }));
      }, 6300);
      await stop;
      expect(Date.now() - started).toBeLessThan(11_500);
    } finally {
      lock.release();
      await Promise.all([first, second]);
    }
  }, 30_000);

  it("3: the shortened lock wait is put back after each write — never across the flush's waits", async () => {
    const t = await start({ dbFile: true, limits: { retryMs: 30_000 } });
    const { jobId } = await t.card();
    t.db.$client.exec(
      "CREATE TRIGGER r10_block BEFORE UPDATE OF remote_id ON video_jobs WHEN NEW.remote_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'temporary'); END",
    );
    await t.approve(jobId, 0);
    const original = t.db.$client.pragma("busy_timeout", { simple: true });
    const seen: unknown[] = [];
    const probe = setInterval(() => seen.push(t.db.$client.pragma("busy_timeout", { simple: true })), 150);
    try {
      await t.video.stop();
    } finally {
      clearInterval(probe);
      t.db.$client.exec("DROP TRIGGER r10_block");
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set([original]));
  }, 30_000);

  it("4 (file): a lock released within the budget lets the flush record the held id", async () => {
    let unblock: ((r: Response) => void) | undefined;
    const server = fakeServer({
      submit: (_b, n) =>
        n === 1
          ? new Promise<Response>((resolve) => (unblock = resolve))
          : Response.json({ id: rid(n) }, { status: 202 }),
    });
    const t = await start({ server, dbFile: true, limits: { retryMs: 30_000 } });
    const first = await t.card();
    const second = await t.card();
    const a = t.approve(first.jobId, 0);
    await vi.waitFor(() => expect(unblock).toBeDefined());
    t.db.$client.exec(
      "CREATE TRIGGER r10_once BEFORE UPDATE OF remote_id ON video_jobs BEGIN SELECT RAISE(ABORT,'temporary'); END",
    );
    await t.approve(second.jobId, 0);
    t.db.$client.exec("DROP TRIGGER r10_once");
    const lock = await lockWith(t);
    // Released within the budget, while the stop waits for the submit still under way (the lock's holder is in this
    // process here: a synchronous write waiting on it would also hold up its release).
    setTimeout(() => lock.release(), 4000);
    try {
      const before = Date.now();
      await t.video.stop();
      expect(Date.now() - before).toBeLessThan(11_500);
      expect(t.job(second.jobId)).toMatchObject({ status: "pending", remoteId: rid(2) });
    } finally {
      lock.release();
      unblock!(new Response(null, { status: 503 }));
      await a;
    }
  }, 30_000);

  it("4 (file): a lock held throughout: the stop keeps its budget, says so, and the next start ends the job (bound kept)", async () => {
    let unblock: ((r: Response) => void) | undefined;
    const server = fakeServer({
      submit: (_b, n) =>
        n === 1
          ? new Promise<Response>((resolve) => (unblock = resolve))
          : Response.json({ id: rid(n) }, { status: 202 }),
    });
    const t = await start({ server, dbFile: true, limits: { retryMs: 30_000 } });
    const first = await t.card();
    const second = await t.card();
    const a = t.approve(first.jobId, 0);
    await vi.waitFor(() => expect(unblock).toBeDefined());
    t.db.$client.exec(
      "CREATE TRIGGER r10_once BEFORE UPDATE OF remote_id ON video_jobs BEGIN SELECT RAISE(ABORT,'temporary'); END",
    );
    await t.approve(second.jobId, 0);
    t.db.$client.exec("DROP TRIGGER r10_once");
    const lines: unknown[] = [];
    const log = vi
      .spyOn(t.app.log, "warn")
      .mockImplementation(((...x: unknown[]) => void lines.push(x)) as never);
    const lock = await lockWith(t);
    try {
      const before = Date.now();
      await t.video.stop();
      expect(Date.now() - before).toBeLessThan(11_500);
      expect(JSON.stringify(lines)).toContain("video.held_lost");
    } finally {
      log.mockRestore();
      lock.release();
      unblock!(new Response(null, { status: 503 }));
      await a;
    }
    expect(t.job(second.jobId)).toMatchObject({ status: "submitting", remoteId: null });
    const next = restart(t);
    await next.tick();
    expect(next.get(second.jobId)).toMatchObject({ status: "failed", errorCode: "video_unconfirmed" });
    expect(t.usage().find((u) => u.run_id === t.job(second.jobId).usageKey)).toMatchObject({
      s: "unconfirmed",
    });
  }, 40_000);
});

// ---------------------------------------------------------------- review round 11 (#255)

describe("video jobs — review r11 regressions (the stop records from its first moment)", () => {
  it("an accepted id that came early in the stop is stored before a lock taken later; a sibling submit still waits", async () => {
    const DatabaseCtor = (await import("better-sqlite3")).default;
    const pending: ((x: Response) => void)[] = [];
    const server = fakeServer({ submit: () => new Promise<Response>((resolve) => pending.push(resolve)) });
    const t = await start({ server, dbFile: true });
    const a = await t.card();
    const b = await t.card();
    const first = t.approve(a.jobId, 0);
    await vi.waitFor(() => expect(pending.length).toBe(1));
    const second = t.approve(b.jobId, 0);
    await vi.waitFor(() => expect(pending.length).toBe(2));
    const writer = new DatabaseCtor(t.db.$client.name);
    const begin = Date.now();
    const stop = t.video.stop();
    pending[0]!(Response.json({ id: rid(1) }, { status: 202 }));
    await first;
    // Well before the lock below: the flush has written it already.
    await new Promise((r) => setTimeout(r, 1500));
    expect(t.job(a.jobId)).toMatchObject({ status: "pending", remoteId: rid(1) });
    await new Promise((r) => setTimeout(r, 4400));
    writer.exec("BEGIN IMMEDIATE");
    try {
      await stop;
    } finally {
      writer.exec("ROLLBACK");
      writer.close();
    }
    expect(Date.now() - begin).toBeLessThan(11_500);
    pending[1]!(new Response(null, { status: 503 }));
    await second;
    expect(t.job(a.jobId)).toMatchObject({ status: "pending", remoteId: rid(1) });
    expect(server.posts()).toHaveLength(2);
  }, 30_000);
});

// ---------------------------------------------------------------- review round 12 (#255)

describe("video jobs — review r12 regressions (the stop ends only once every work settled)", () => {
  for (const minutes of [0, 61])
    it(`a cost an aborted poll had already read is recorded by the stop (restart after ${minutes} min keeps it)`, async () => {
      let ctrl!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          ctrl = c;
        },
      });
      const clock = { t: Date.now() };
      const res = new Response(body, { headers: { "content-type": "application/json" } });
      const server = fakeServer({
        poll: (id, n) => (n === 1 ? res : Response.json({ id, status: "completed", usage: { cost: 0.8 } })),
      });
      const inner = server.fetchImpl;
      server.fetchImpl = (async (u: string | URL | Request, init?: RequestInit) => {
        if (String(u) === videoStatusUrl(rid(1)))
          init?.signal?.addEventListener(
            "abort",
            () => ctrl.error(new DOMException("aborted", "AbortError")),
            { once: true },
          );
        return inner(u, init);
      }) as typeof fetch;
      const t = await start({ server, clock, dbFile: true });
      const { jobId } = await t.card();
      await t.approve(jobId, 0);
      t.dueNow();
      const work = t.video.tick();
      await vi.waitFor(() => expect(body.locked).toBe(true));
      ctrl.enqueue(
        new TextEncoder().encode(JSON.stringify({ id: rid(1), status: "completed", usage: { cost: 0.8 } })),
      );
      ctrl.close();
      await t.video.stop();
      await work;
      expect(t.job(jobId).costMicros).toBe(800_000);
      clock.t += minutes * 60_000;
      const next = new VideoJobs({
        db: t.db,
        files: () => t.app.files,
        conversations: t.app.conversations!,
        keys: t.app.media!.keys,
        settings: t.app.media!.settings,
        budget: t.app.media!.budget,
        usage: t.app.usageStore,
        users: t.app.users!,
        notifications: () => t.app.notifications,
        probe: () => fixtureVideoProbe(),
        dataDir: t.dataDir,
        fetchImpl: server.fetchImpl,
        now: () => clock.t,
        limits: { tickMs: 3_600_000 },
      });
      next.start();
      closers.push(() => next.stop());
      for (let i = 0; i < 5; i++) {
        await next.tick();
        await next.idle();
      }
      expect(t.job(jobId).costMicros).toBe(800_000);
      expect(t.usage()[0]).toMatchObject({ s: "settled", p: 800_000 });
    }, 30_000);
});

// ---------------------------------------------------------------- review round 13 (#255)

describe("video jobs — review r13 regressions (a hand-over wakes the stop's flush)", () => {
  it("a 402 received while the flush waits near the budget's end is recorded (bound released)", async () => {
    let deliver!: (answer: Response) => void;
    const server = fakeServer({ submit: () => new Promise<Response>((resolve) => (deliver = resolve)) });
    const t = await start({ server, dbFile: true });
    const card = await t.card();
    const approval = t.approve(card.jobId, 0);
    await vi.waitFor(() => expect(deliver).toBeDefined());
    // A controlled clock for the stop (the engine's own clock is unaffected): frozen at the stop's start, then moved
    // to 127 ms before the budget's end — the flush's next wait is then exactly 127 ms, its final wait. The 402 is
    // delivered once that wait is entered (a hook on its timer, not a real-time window), and that timer is stretched
    // to 5 s: only the hand-over's wake can end it early — no event-loop delay can skip or pass the moment.
    const T = Date.now();
    let clock = T;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const timer = globalThis.setTimeout;
    let finalWait = false;
    let finalWaitFired = false;
    let recordedBeforeEnd: boolean;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms: number,
      ...args: unknown[]
    ) => {
      if (finalWait || ms !== 127 || clock !== T + 9_873) return timer(fn, ms, ...args);
      finalWait = true;
      setImmediate(() => deliver(new Response(null, { status: 402 })));
      return timer(
        (...a: unknown[]) => {
          finalWaitFired = true;
          clock = T + 10_000;
          fn(...a);
        },
        5_000,
        ...args,
      );
    }) as typeof setTimeout);
    try {
      const stopping = t.video.stop();
      clock = T + 9_873;
      await Promise.all([approval, stopping]);
      recordedBeforeEnd = clock < T + 10_000;
    } finally {
      spy.mockRestore();
      nowSpy.mockRestore();
    }
    expect(finalWait).toBe(true);
    expect(finalWaitFired).toBe(false);
    expect(recordedBeforeEnd).toBe(true);
    expect(t.job(card.jobId)).toMatchObject({ status: "failed", errorCode: "video_payment" });
    expect(t.usage()).toHaveLength(0);
    expect(server.posts()).toHaveLength(1);
  }, 25_000);
});

// ---------------------------------------------------------------- from a picture (#238, the first frame)

/** VEO, taking a first frame. */
const PICTURED = { ...VEO, supported_frame_images: ["first_frame", "last_frame"] };

describe("video cost and shape with a first frame (#238)", () => {
  const at = { resolution: "720p", durationSec: 4 };

  it("a per-picture price counts once per name, only with a first frame, before the minimum and the margin", () => {
    const perSec = { cents_per_video_output_second_720p: "3" };
    const bound = (more: Record<string, unknown>, firstFrame = true) =>
      videoCostBound({ ...perSec, ...more }, { ...at, firstFrame });
    expect(bound({ cents_per_image_input: "1" }, false)).toBeCloseTo(0.12 * 1.2);
    expect(videoCostBound({ ...perSec, cents_per_image_input: "1" }, at)).toBeCloseTo(0.12 * 1.2);
    expect(bound({})).toBeCloseTo(0.12 * 1.2);
    expect(bound({ cents_per_image_input: "1" })).toBeCloseTo(0.13 * 1.2);
    expect(bound({ reference_images: "0.02" })).toBeCloseTo(0.14 * 1.2);
    expect(bound({ reference_input_images: "0.04" })).toBeCloseTo(0.16 * 1.2);
    expect(
      bound({ cents_per_image_input: "1", reference_images: "0.02", reference_input_images: "0.04" }),
    ).toBeCloseTo(0.19 * 1.2);
    // The minimum is compared with the sum.
    const min = { cents_per_image_input: "1", minimum_cents_per_generation: "12.5" };
    expect(bound(min)).toBeCloseTo(0.13 * 1.2);
    expect(bound({ ...min, minimum_cents_per_generation: "56" })).toBeCloseTo(0.56 * 1.2);
  });

  it("a per-picture price that cannot be read: no bound with a first frame, the same as before without one", () => {
    for (const bad of ["?", "-1", null]) {
      const skus = { duration_seconds: "0.1", cents_per_image_input: bad };
      expect(videoCostBound(skus, { ...at, firstFrame: true })).toBeNull();
      expect(videoCostBound(skus, at)).toBeCloseTo(0.4 * 1.2);
    }
  });

  it("no shape asked: the listed one closest to the picture, the first of two equally close; an asked one stands", () => {
    const shape = (ratios: string[] | null, width: number, height: number, aspectRatio?: string) =>
      planVideo(
        videoRecordOf({ data: [{ ...PICTURED, supported_aspect_ratios: ratios }] }, "test/veo")!,
        { firstFrame: { width, height }, aspectRatio },
        8,
      );
    const all = ["16:9", "9:16", "1:1", "4:3", "21:9"];
    expect(shape(all, 900, 1600)).toMatchObject({ aspectRatio: "9:16" });
    expect(shape(all, 1000, 980)).toMatchObject({ aspectRatio: "1:1" });
    expect(shape(all, 1200, 900)).toMatchObject({ aspectRatio: "4:3" });
    expect(shape(["16:9", "9:16"], 1024, 1024)).toMatchObject({ aspectRatio: "16:9" });
    expect(shape(["9:16", "16:9"], 1024, 1024)).toMatchObject({ aspectRatio: "9:16" });
    expect(shape(["16:9", "9:16"], 900, 1600, "16:9")).toMatchObject({ aspectRatio: "16:9" });
    expect(shape(null, 900, 1600)).toMatchObject({ aspectRatio: null });
  });

  it("at approval the model must still take a first frame — asked only for a card with a picture", () => {
    const c = { durationSec: 8, resolution: "720p", aspectRatio: "16:9" };
    const rec = (m: Record<string, unknown>) => videoRecordOf({ data: [m] }, "test/veo")!;
    expect(replanVideo(rec(PICTURED), { ...c, firstFrame: true })).toMatchObject({ micros: VEO_8S_MICROS });
    expect(replanVideo(rec(VEO), { ...c, firstFrame: true })).toBeNull();
    expect(
      replanVideo(rec({ ...VEO, supported_frame_images: ["last_frame"] }), { ...c, firstFrame: true }),
    ).toBeNull();
    expect(replanVideo(rec(VEO), c)).toMatchObject({ micros: VEO_8S_MICROS });
  });
});

describe("video_generate from a picture (#238, the first frame)", () => {
  afterEach(() => void vi.restoreAllMocks());

  const chunk = (type: string, data: Buffer) => {
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const n = (v: number) => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(v >>> 0);
      return b;
    };
    return Buffer.concat([n(data.length), td, n(zlib.crc32(td))]);
  };
  /** A small PNG with these chunks after its header. */
  const png = (...chunks: Buffer[]) =>
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", Buffer.from([0, 0, 0, 4, 0, 0, 0, 4, 8, 2, 0, 0, 0])),
      ...chunks,
      chunk("IDAT", zlib.deflateSync(Buffer.alloc(4 * 13))),
      chunk("IEND", Buffer.alloc(0)),
    ]);
  const noise = (bytes: number) => chunk("IDAT", crypto.randomBytes(bytes));

  /** A server of its own with a model that takes a first frame, its catalog and its next picture replaceable. */
  const begin = async (
    o: Parameters<typeof fakeServer>[0] &
      Pick<Parameters<typeof start>[0] & object, "limits" | "clock" | "upright"> = {},
  ) => {
    const now = { model: PICTURED as Record<string, unknown>, image: undefined as Buffer | undefined };
    const server = fakeServer({ catalog: () => [now.model], image: () => now.image, ...o });
    const t = await start({ ...o, server });
    t.app.media!.settings.set(
      videoOn({
        kinds: { ...videoOn().kinds, image: { enabled: true, model: "fixture/image-one" } },
        perRunLimits: { ...DEFAULT_MEDIA_SETTINGS.perRunLimits, video: 20 },
      }),
    );
    const conv = t.app.conversations!.create(t.f.users.owner.id).id;
    /** A picture made in a conversation by the image tool; its file id. */
    const picture = async (data?: Buffer, conversationId = conv) => {
      now.image = data;
      const r = await t.app.media!.tools.run("image", await t.scopeOf(conversationId), { prompt: "첫 그림" });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      return String((r as { output: { fileId: string } }).output.fileId);
    };
    const card = async (fileId: string) =>
      (await t.card({ prompt: "천천히 다가간다", firstFrameFileId: fileId }, conv)).jobId;
    /** A card without a picture. */
    const card0 = () => t.card({ prompt: "노을 진 바다" }, conv);
    const propose = async (firstFrameFileId: string, conversationId = conv) =>
      t.app.media!.tools.run("video", await t.scopeOf(conversationId), { prompt: "x", firstFrameFileId });
    const say = (id: string, fileId: string, version = 0) => t.approve(id, version, undefined, fileId);
    const hide = (fileId: string) =>
      t.db.$client
        .prepare("UPDATE messages SET active = 0 WHERE id = (SELECT message_id FROM files WHERE id = ?)")
        .run(fileId);
    const lose = (fileId: string) => fs.rmSync(t.app.files!.pathOf(t.app.files!.get(fileId)!));
    /** Nothing went out and nothing was reserved (the image calls' own records aside). */
    const unsent = () => {
      expect(server.posts()).toHaveLength(0);
      expect(t.usage().filter((u) => u.s !== "settled")).toEqual([]);
      expect(t.db.$client.prepare("SELECT 1 FROM video_jobs WHERE usage_key IS NOT NULL").all()).toEqual([]);
    };
    const cards = () => t.db.$client.prepare("SELECT 1 FROM video_jobs").all().length;
    const sentPicture = (n = 0) => {
      const frames = server.posts()[n]!.body!.frame_images as { image_url: { url: string } }[];
      return Buffer.from(frames[0]!.image_url.url.split(",")[1]!, "base64");
    };
    return {
      ...t,
      server,
      now,
      conv,
      picture,
      card,
      card0,
      propose,
      say,
      hide,
      lose,
      unsent,
      cards,
      sentPicture,
    };
  };
  /** Runs `act` during the next check of a picture. */
  const whileChecking = (act: () => void) => {
    const proto = VideoJobs.prototype as unknown as { checkPicture: (...a: unknown[]) => Promise<unknown> };
    const real = proto.checkPicture;
    const spy = vi.spyOn(proto, "checkPicture").mockImplementationOnce(function (this: unknown, ...a) {
      const checking = real.apply(this, a);
      act();
      return checking;
    });
    return spy;
  };
  const synthetic = () => `skSYNTHETIC${crypto.randomBytes(18).toString("hex")}0`; // 48 characters
  const FRAME_GONE = { status: "failed", errorCode: "video_frame_unavailable" };
  const BLOCKED = { status: "failed", errorCode: "video_blocked" };
  const FORBIDDEN = [403, { error: "forbidden" }];

  it("the card names its picture and sends nothing; approved, the picture goes as the first frame, as a data URL", async () => {
    const t = await begin();
    const up = await t.picture();
    const made = (await t.propose(up)) as { output: { jobId: string } };
    const { jobId } = made.output;
    expect(made.output).toMatchObject({ firstFrameFileId: up, status: "awaiting_approval" });
    t.unsent();
    const shown = (await t.api(t.f.cookies.owner, "GET", `/api/video-jobs/${jobId}`)).json();
    expect(shown).toMatchObject({ status: "awaiting_approval", firstFrameFileId: up });
    expect((await t.say(jobId, up)).json()).toMatchObject({ status: "pending", firstFrameFileId: up });
    expect(t.server.posts()).toHaveLength(1);
    const body = t.server.posts()[0]!.body!;
    expect(body.frame_images).toEqual([
      {
        type: "image_url",
        image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) },
        frame_type: "first_frame",
      },
    ]);
    expect(body).not.toHaveProperty("input_references");
    expect(await t.drive(jobId)).toMatchObject({ status: "done" });
  });

  it("what goes is the picture the page gets, only its added information (a place) taken off", async () => {
    const seg = (m: number, data: Buffer) =>
      Buffer.concat([Buffer.from([0xff, m, (data.length + 2) >> 8, (data.length + 2) & 255]), data]);
    const jpg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      seg(0xe1, Buffer.from("Exif\0\0GPSLatitude 1.2345", "latin1")),
      seg(0xdb, Buffer.alloc(65)),
      seg(0xc0, Buffer.from([8, 0, 4, 0, 4, 1, 1, 0x11, 0])),
      seg(0xda, Buffer.alloc(8)),
      Buffer.from([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd9]),
    ]);
    const t = await begin();
    const up = await t.picture(jpg);
    const id = await t.card(up);
    await t.say(id, up);
    const seen = (await t.api(t.f.cookies.owner, "GET", `/api/files/${up}/content?inline=1`)).rawPayload;
    expect(seen.equals(jpg)).toBe(true);
    expect(t.sentPicture().equals(stripImage(seen, "jpg")!)).toBe(true);
    expect(t.sentPicture().includes("GPSLatitude")).toBe(false);
  });

  it("an approval that does not name the picture, or names another, is refused: the card stays and can be approved", async () => {
    const t = await begin();
    const up = await t.picture();
    const other = await t.picture();
    const id = await t.card(up);
    for (const seen of [undefined, other]) {
      const r = await t.approve(id, 0, undefined, seen);
      expect([r.statusCode, r.json()]).toMatchObject([
        409,
        {
          error: "video_frame_unseen",
          job: { status: "awaiting_approval", version: 0, firstFrameFileId: up },
        },
      ]);
    }
    t.unsent();
    expect((await t.say(id, up)).json()).toMatchObject({ status: "pending" });
    // A card without a picture: its version alone, as before — never with a picture it does not have.
    const plainId = (await t.card0()).jobId;
    expect(t.job(plainId).firstFrameFileId).toBeNull();
    expect((await t.say(plainId, up)).json()).toMatchObject({ error: "video_frame_unseen" });
    expect((await t.approve(plainId, 0)).json()).toMatchObject({ status: "pending", firstFrameFileId: null });
    expect(t.server.posts().at(-1)!.body).not.toHaveProperty("frame_images");
  });

  it("no card: another conversation's, another person's, a hidden or a web picture — told like one that is not there", async () => {
    const t = await begin();
    const missing = await t.propose(crypto.randomUUID());
    expect(missing).toMatchObject({ ok: false, code: "media_reference_invalid" });
    expect((missing as { hint: string }).hint).toContain("첫 장면은 이 대화의");
    const elsewhere = await t.picture(undefined, t.app.conversations!.create(t.f.users.owner.id).id);
    expect(await t.propose(elsewhere), "the same person's other conversation").toEqual(missing);
    const theirs = t.app.conversations!.create(t.f.users.stranger.id).id;
    const sent = await t.api(t.f.cookies.stranger, "POST", `/api/conversations/${theirs}/messages`, {
      text: "안녕",
    });
    const runId = (sent.json() as { run: Run }).run.id;
    await vi.waitFor(() => expect(t.app.runs!.get(runId)!.endedAt).not.toBeNull());
    t.db.$client.prepare("UPDATE runs SET ended_at = NULL WHERE id = ?").run(runId);
    const scope = { userId: t.f.users.stranger.id, conversationId: theirs, runId };
    const made = await t.app.media!.tools.run("image", scope, { prompt: "남의 그림" });
    expect(
      await t.propose((made as { output: { fileId: string } }).output.fileId),
      "another person's",
    ).toEqual(missing);
    const hidden = await t.picture();
    t.hide(hidden);
    expect(await t.propose(hidden), "a hidden message's").toEqual(missing);
    const web = await t.picture();
    t.db.$client
      .prepare(
        "INSERT INTO web_images (file_id, figure, caption, site, page_url, width, height, created_at) VALUES (?, 1, 'c', 'example.org', 'https://example.org/', 8, 8, 0)",
      )
      .run(web);
    expect(await t.propose(web), "a web picture").toEqual(missing);
    expect(t.cards()).toBe(0);
    t.unsent();
  });

  it("no card: a picture over 4 MB, a file that is not what its kind says, a model that takes no first frame", async () => {
    const t = await begin();
    const invalid = { ok: false, code: "media_reference_invalid" };
    const big = await t.picture(png(noise(4 * 1024 * 1024)));
    expect(await t.propose(big)).toMatchObject(invalid);
    const up = await t.picture();
    t.db.$client.prepare("UPDATE files SET kind = 'jpg', media_type = 'image/jpeg' WHERE id = ?").run(up);
    expect(await t.propose(up)).toMatchObject(invalid);
    t.now.model = VEO;
    const none = await t.propose(await t.picture());
    expect(none).toMatchObject({ ok: false, code: "media_bad_option" });
    expect((none as { hint: string }).hint).toContain("첫 장면 그림을 받지 않아요");
    expect(t.cards()).toBe(0);
    t.unsent();
  });

  it("the picture gone or hidden before the approval: the card ends unpaid, never a video without it", async () => {
    const t = await begin();
    for (const lose of [
      (id: string) => void t.db.$client.prepare("DELETE FROM files WHERE id = ?").run(id),
      (id: string) => void t.hide(id),
    ]) {
      const up = await t.picture();
      const id = await t.card(up);
      lose(up);
      const r = await t.say(id, up);
      expect([r.statusCode, r.json()]).toMatchObject([
        200,
        { ...FRAME_GONE, firstFrameFileId: up, version: 1 },
      ]);
    }
    t.unsent();
  });

  it("dearer, or another default for sound, and the picture gone: the card ends — it is not shown anew", async () => {
    const t = await begin();
    for (const change of [{ pricing_skus: { duration_seconds: "0.9" } }, { generate_audio: false }]) {
      t.now.model = PICTURED;
      const up = await t.picture();
      const id = await t.card(up);
      const { estimateMicros, audio } = t.job(id);
      t.now.model = { ...PICTURED, ...change };
      t.hide(up);
      expect((await t.say(id, up)).json()).toMatchObject({ ...FRAME_GONE, version: 1 });
      expect(t.job(id)).toMatchObject({ estimateMicros, audio });
    }
    t.unsent();
  });

  it("the model takes no first frame any more: the card expires — also when the picture is gone too", async () => {
    const t = await begin();
    for (const gone of [false, true]) {
      t.now.model = PICTURED;
      const up = await t.picture();
      const id = await t.card(up);
      t.now.model = VEO;
      if (gone) t.hide(up);
      expect((await t.say(id, up)).json()).toMatchObject({
        error: "video_job_expired",
        job: { status: "expired", errorCode: "video_options_changed" },
      });
    }
    t.unsent();
  });

  it("dearer by its picture's price: the card shows the new bound with the same picture and is approved again", async () => {
    const t = await begin();
    t.now.model = { ...PICTURED, pricing_skus: { duration_seconds: "0.1", reference_images: "0.01" } };
    const up = await t.picture();
    const id = await t.card(up);
    expect(t.job(id).estimateMicros).toBe(972_000); // (8 × 0.1 + 0.01) × 1.2
    t.now.model = { ...PICTURED, pricing_skus: { duration_seconds: "0.1", reference_images: "0.05" } };
    expect((await t.say(id, up)).json()).toMatchObject({
      error: "video_estimate_changed",
      job: { status: "awaiting_approval", version: 1, estimateUsd: 1.02, firstFrameFileId: up },
    });
    t.unsent();
    expect((await t.say(id, up, 1)).json()).toMatchObject({ status: "pending" });
    expect(
      t
        .usage()
        .filter((u) => u.s === "video_job")
        .map((u) => u.e),
    ).toEqual([1_020_000]);
  });

  it("what is left today covers the video but not its picture: no card", async () => {
    const t = await begin();
    t.now.model = { ...PICTURED, pricing_skus: { duration_seconds: "0.1", reference_images: "0.2" } };
    const up = await t.picture(); // $0.04 of today
    t.app.media!.settings.set({ ...t.app.media!.settings.get(), dailyCostLimitUsd: 1.1 });
    expect(await t.propose(up)).toMatchObject({ ok: false, code: "media_budget" });
    expect((await t.app.media!.tools.run("video", await t.scopeOf(t.conv), { prompt: "x" })).ok).toBe(true);
    t.unsent();
  });

  it("a picture that may not go makes no card; one that may not go any more ends its card, whatever else changed", async () => {
    const pictures: ((v: string) => Buffer)[] = [
      (v) => png(chunk("tEXt", Buffer.from(`Comment\0${v}`))),
      (v) => png(noise(120_000), chunk("IDAT", Buffer.from(`\0${v}\0`))),
      // 41 bytes stand before the data of the first chunk after the header: one more makes whole groups of three.
      (v) => png(chunk("IDAT", Buffer.concat([Buffer.alloc(1), Buffer.from(v, "base64")]))),
    ];
    for (const [n, make] of pictures.entries())
      for (const dearer of [false, true]) {
        const t = await begin();
        const value = synthetic();
        const up = await t.picture(make(value));
        const id = await t.card(up);
        knownSecrets.add(value, { fresh: true });
        if (dearer) t.now.model = { ...PICTURED, pricing_skus: { duration_seconds: "0.9" } };
        const label = `${n} ${dearer}`;
        const r = await t.say(id, up);
        expect(r.json(), label).toMatchObject({ ...BLOCKED, version: 1 });
        const refused = await t.propose(up);
        expect(refused, label).toMatchObject({ ok: false, code: "media_secret_blocked" });
        expect(JSON.stringify(refused) + r.body).not.toContain(value);
        expect(t.cards()).toBe(1);
        t.unsent();
        // The image tool judges a reference as it did.
        t.now.image = undefined;
        const edit = await t.app.media!.tools.run("image", await t.scopeOf(t.conv), {
          prompt: "밝게",
          referenceFileIds: [up],
        });
        if (n === 0) expect(edit.ok, label).toBe(true);
      }
    // A configured value, too short for the registry.
    const t = await begin();
    const up = await t.picture(png(chunk("tEXt", Buffer.from("Comment\0 q7#Zk "))));
    const id = await t.card(up);
    (t.video as unknown as { o: { secrets: Record<string, string> } }).o.secrets = { SYNTHETIC: "q7#Zk" };
    expect((await t.say(id, up)).json()).toMatchObject(BLOCKED);
    expect(await t.propose(up)).toMatchObject({ ok: false, code: "media_secret_blocked" });
    t.unsent();
  });

  it("a picture that cannot be checked to the end: no card, and a card made before ends unpaid", async () => {
    const t = await begin();
    const up = await t.picture(png(noise(300_000)));
    const id = await t.card(up);
    const long = "가".repeat(16_384);
    knownSecrets.add(long, { fresh: true });
    try {
      expect((await t.say(id, up)).json()).toMatchObject(FRAME_GONE);
      const r = await t.propose(up);
      expect(r).toMatchObject({ ok: false, code: "media_reference_invalid" });
      expect((r as { hint: string }).hint).toContain("끝까지 확인하지 못해");
    } finally {
      knownSecrets.remove(long);
    }
    t.unsent();
  });

  it("C4-5: asked to approve once more: the card stays, nothing goes, the next approval is checked anew", async () => {
    const wholeGroup = (v: string) =>
      chunk("IDAT", Buffer.concat([Buffer.alloc(1), Buffer.from(v, "base64")]));
    const tail = (v: string) => {
      // Near the end of a large picture: 41 bytes, this chunk's 12 and its data stand before.
      const fill = 120_001;
      return png(noise(fill - ((41 + 12 + fill) % 3)), chunk("IDAT", Buffer.from(v, "base64")));
    };
    for (const [make, end] of [
      [(v: string) => png(wholeGroup(v)), BLOCKED],
      [tail, BLOCKED],
      [() => png(noise(120_000)), { status: "pending" }],
    ] as const) {
      const t = await begin();
      const value = synthetic();
      const up = await t.picture(make(value));
      const id = await t.card(up);
      whileChecking(() => knownSecrets.add(value, { fresh: true }));
      const r = await t.say(id, up);
      expect([r.statusCode, r.json()]).toMatchObject([
        409,
        { error: "video_frame_recheck", job: { status: "awaiting_approval", version: 0 } },
      ]);
      t.unsent();
      expect((await t.say(id, up)).json()).toMatchObject(end);
    }
    const t = await begin();
    const value = synthetic();
    const up = await t.picture(png(wholeGroup(value)));
    const id = await t.card(up);
    knownSecrets.add(value, { fresh: true });
    whileChecking(() => knownSecrets.add(synthetic(), { fresh: true }));
    expect((await t.say(id, up)).json()).toMatchObject({ error: "video_frame_recheck", job: { version: 0 } });
    expect((await t.say(id, up)).json()).toMatchObject(BLOCKED);
    t.unsent();
  });

  it("C4-5: no second approval is asked for without need", async () => {
    const t = await begin();
    const value = synthetic();
    knownSecrets.add(value, { fresh: true });
    const up = await t.picture();
    const id = await t.card(up);
    whileChecking(() => knownSecrets.remove(value));
    expect((await t.say(id, up)).json()).toMatchObject({ status: "pending" });
  });

  it("C3, C4-5: while a card is being made — a list that only grew: a card (#763); the picture gone: no card", async () => {
    const t = await begin();
    const up = await t.picture();
    // #763: the list alone grew — the picture is checked again with the new one, and the card is made.
    whileChecking(() => knownSecrets.add(synthetic(), { fresh: true }));
    expect(await t.propose(up)).toMatchObject({ ok: true });
    expect(t.cards()).toBe(1);
    t.db.$client.prepare("DELETE FROM video_jobs").run();
    whileChecking(() => void t.hide(up));
    expect(await t.propose(up)).toMatchObject({ ok: false, code: "media_reference_invalid" });
    const lost = await t.picture();
    whileChecking(() => t.lose(lost));
    expect(await t.propose(lost)).toMatchObject({ ok: false, code: "media_reference_invalid" });
    expect(t.cards()).toBe(0);
  });

  describe("#763: the list grows while a card is being made — checked again with the new one", () => {
    /** Runs `act` during every check of a picture, with its number (1 is the first); the spy counts them. */
    const eachCheck = (act: (n: number) => void) => {
      const proto = VideoJobs.prototype as unknown as { checkPicture: (...a: unknown[]) => Promise<unknown> };
      const real = proto.checkPicture;
      let n = 0;
      return vi.spyOn(proto, "checkPicture").mockImplementation(function (this: unknown, ...a) {
        const checking = real.apply(this, a); // its list is taken here
        act(++n);
        return checking;
      });
    };
    const grown: string[] = [];
    const grow = () => {
      grown.push(synthetic());
      knownSecrets.add(grown.at(-1)!, { fresh: true });
    };
    afterEach(() => grown.splice(0).forEach((v) => knownSecrets.remove(v)));
    /** Whole groups of three before the data: there only once the picture is written as text for the request. */
    const grouped = (v: string) =>
      png(chunk("IDAT", Buffer.concat([Buffer.alloc(1), Buffer.from(v, "base64")])));
    const BUSY = {
      ok: false,
      code: "media_changed",
      hint: expect.stringContaining("잠시 뒤 다시 부탁해 주세요"),
    };
    const SECRET = { ok: false, code: "media_secret_blocked" };

    it("C1: grown in the first check, or in the first two: a card, after one check more than that", async () => {
      const t = await begin();
      const up = await t.picture();
      for (const times of [0, 1, 2]) {
        const checks = eachCheck((n) => n <= times && grow());
        const made = await t.propose(up);
        expect(made, `grown ${times} times`).toMatchObject({
          ok: true,
          output: { status: "awaiting_approval", firstFrameFileId: up },
        });
        expect(checks).toHaveBeenCalledTimes(times + 1);
        checks.mockRestore();
        expect(t.cards()).toBe(times + 1);
      }
      t.unsent();
    });

    it("C2: grown in all three: no card, why, and the answer's count of videos as it was", async () => {
      const t = await begin();
      const { settings } = t.app.media!;
      settings.set({ ...settings.get(), perRunLimits: { ...settings.get().perRunLimits, video: 1 } });
      const up = await t.picture();
      const scope = await t.scopeOf(t.conv);
      const ask = () => t.app.media!.tools.run("video", scope, { prompt: "x", firstFrameFileId: up });
      const checks = eachCheck(grow);
      const refused = await ask();
      expect(refused).toMatchObject(BUSY);
      expect((refused as { hint: string }).hint).not.toContain("관리자");
      expect(checks).toHaveBeenCalledTimes(3);
      expect(t.cards()).toBe(0);
      t.unsent();
      checks.mockRestore();
      // The same answer's one video is still there, and is the only one.
      expect(await ask()).toMatchObject({ ok: true });
      expect(await ask()).toMatchObject({ ok: false, code: "media_quota" });
      expect(t.cards()).toBe(1);
    });

    it("C3: what came meanwhile is in the picture or the prompt: refused, in whichever check it is seen", async () => {
      const t = await begin();
      for (const at of [1, 2]) {
        const v = synthetic();
        const inBytes = await t.picture(png(chunk("tEXt", Buffer.from(`Comment\0${v}`))));
        const inRequest = await t.picture(grouped(v));
        const plain = await t.picture();
        for (const [fileId, prompt] of [
          [inBytes, "x"],
          [inRequest, "x"],
          [plain, `글 ${v}`],
        ] as const) {
          const checks = eachCheck((n) => {
            if (n < at) grow();
            if (n === at) knownSecrets.add(v, { fresh: true });
          });
          const input = { prompt, firstFrameFileId: fileId };
          const refused = await t.app.media!.tools.run("video", await t.scopeOf(t.conv), input);
          expect(refused, `${at} ${prompt === "x"}`).toMatchObject(SECRET);
          expect(JSON.stringify(refused)).not.toContain(v);
          expect(checks).toHaveBeenCalledTimes(at + 1);
          checks.mockRestore();
          knownSecrets.remove(v);
        }
      }
      expect(t.cards()).toBe(0);
      t.unsent();
    });

    it("C3: a refusal ends it there, whatever the list is by then: no second check", async () => {
      const t = await begin();
      const v = synthetic();
      const marked = await t.picture(grouped(v));
      const noisy = await t.picture(png(noise(300_000)));
      const long = "가".repeat(16_384);
      for (const [fileId, value, told] of [
        [marked, v, SECRET],
        [
          noisy,
          long,
          { code: "media_reference_invalid", hint: expect.stringContaining("끝까지 확인하지 못해") },
        ],
      ] as const) {
        knownSecrets.add(value, { fresh: true });
        const checks = eachCheck(() => {
          grow();
          knownSecrets.remove(value);
        });
        try {
          expect(await t.propose(fileId)).toMatchObject(told);
        } finally {
          knownSecrets.remove(value);
        }
        expect(checks).toHaveBeenCalledTimes(1);
        checks.mockRestore();
      }
      expect(t.cards()).toBe(0);
    });

    it("C4: stopped while it is checked: no card, and no check after that", async () => {
      const t = await begin();
      const up = await t.picture();
      for (const at of [1, 2, 3]) {
        const stop = new AbortController();
        const checks = eachCheck((n) => {
          grow();
          if (n === at) stop.abort();
        });
        const input = { prompt: "x", firstFrameFileId: up };
        const stopped = await t.app.media!.tools.run("video", await t.scopeOf(t.conv), input, {
          signal: stop.signal,
        });
        expect(stopped, `in check ${at}`).toMatchObject({ ok: false, code: "media_cancelled" });
        expect(checks).toHaveBeenCalledTimes(at);
        checks.mockRestore();
      }
      // In the last check, the list as it was.
      const stop = new AbortController();
      eachCheck((n) => (n === 1 ? grow() : stop.abort()));
      const input = { prompt: "x", firstFrameFileId: up };
      expect(
        await t.app.media!.tools.run("video", await t.scopeOf(t.conv), input, { signal: stop.signal }),
      ).toMatchObject({ ok: false, code: "media_cancelled" });
      expect(t.cards()).toBe(0);
    });

    it("C4: the prompt is looked at last of all, for a card without a picture too", async () => {
      let onLookup = () => {};
      const t = await begin({ catalog: () => (onLookup(), [PICTURED]) });
      const v = synthetic();
      onLookup = () => knownSecrets.add(v, { fresh: true });
      const scope = await t.scopeOf(t.conv);
      expect(await t.app.media!.tools.run("video", scope, { prompt: `글 ${v}` })).toMatchObject(SECRET);
      expect(t.cards()).toBe(0);
    });

    it("C4: the settings, the key or the picture changed in any check: no card, told as before", async () => {
      const t = await begin();
      const { settings, keys } = t.app.media!;
      const mark = keys.mark.bind(keys);
      let another = false;
      vi.spyOn(keys, "mark").mockImplementation(() => (another ? "another" : mark()));
      const ADMIN = { ok: false, code: "media_changed", hint: expect.stringContaining("관리자") };
      const GONE = { ok: false, code: "media_reference_invalid" };
      for (const at of [1, 2, 3])
        for (const [what, told, change] of [
          ["saved", ADMIN, () => settings.set({ ...settings.get() })],
          ["another key", ADMIN, () => (another = true)],
          ["hidden", GONE, (id: string) => t.hide(id)],
          ["file gone", GONE, (id: string) => t.lose(id)],
        ] as const) {
          const up = await t.picture();
          const scope = await t.scopeOf(t.conv);
          const checks = eachCheck((n) => {
            if (n < 3) grow();
            if (n === at) change(up);
          });
          const r = await t.app.media!.tools.run("video", scope, { prompt: "x", firstFrameFileId: up });
          expect(r, `${what} in check ${at}`).toMatchObject(told);
          expect(checks).toHaveBeenCalledTimes(3);
          checks.mockRestore();
          another = false;
          t.db.$client.prepare("UPDATE messages SET active = 1").run();
        }
      expect(t.cards()).toBe(0);
      t.unsent();
    });
  });

  it("#772: the length changed while an approval looks at the picture: refused, nothing sent; each length's bound counts the picture", async () => {
    const t = await begin();
    t.now.model = { ...PICTURED, pricing_skus: { duration_seconds: "0.125", cents_per_image_input: "12.5" } };
    const up = await t.picture();
    const id = await t.card(up);
    // ($0.125 × seconds + $0.125 for the picture) × 1.2.
    expect(t.job(id).lengths).toEqual([
      { durationSec: 4, micros: 750_000 },
      { durationSec: 6, micros: 1_050_000 },
      { durationSec: 8, micros: 1_350_000 },
    ]);
    whileChecking(() => void t.video.setLength(id, t.f.users.owner.id, 0, 4));
    const r = await t.say(id, up);
    expect([r.statusCode, r.json()]).toMatchObject([
      409,
      { error: "video_job_changed", job: { status: "awaiting_approval", version: 1, durationSec: 4 } },
    ]);
    t.unsent();
    expect((await t.say(id, up, 1)).json()).toMatchObject({ status: "pending", durationSec: 4 });
    expect(t.server.posts().map((p) => p.body!.duration)).toEqual([4]);
  });

  it("C4-5: the picture and the card are looked at once more at the approval: nothing is sent", async () => {
    const t = await begin();
    const up = await t.picture();
    const closed = await t.card(up);
    whileChecking(() => {
      t.video.dismiss(closed, t.f.users.owner.id, 0);
      knownSecrets.add(synthetic(), { fresh: true });
    });
    const r = await t.say(closed, up);
    expect([r.statusCode, r.json()]).toMatchObject([
      409,
      { error: "video_job_changed", job: { status: "dismissed", version: 1 } },
    ]);
    const hidden = await t.card(up);
    whileChecking(() => void t.hide(up));
    expect((await t.say(hidden, up)).json()).toMatchObject(FRAME_GONE);
    // Its stored file gone, its row still there.
    const other = await t.picture();
    const lost = await t.card(other);
    whileChecking(() => t.lose(other));
    expect((await t.say(lost, other)).json()).toMatchObject(FRAME_GONE);
    t.unsent();
  });

  it(
    "a 1 MB picture (too long to ask about at once) gets through the card and the approval; others are answered meanwhile",
    { tags: ["slow"], timeout: 60_000 },
    async () => {
      const t = await begin();
      const up = await t.picture(
        png(noise(1024 * 1024), chunk("tEXt", Buffer.from(`Comment\0${"A".repeat(300_000)}`))),
      );
      const id = await t.card(up);
      let answered = 0;
      let on = true;
      const others = (async () => {
        while (on) {
          expect((await t.api(t.f.cookies.owner, "GET", `/api/video-jobs/${id}`)).statusCode).toBe(200);
          answered++;
          await new Promise((r) => setTimeout(r, 20));
        }
      })();
      const r = await t.say(id, up).finally(() => (on = false));
      await others;
      expect(r.json()).toMatchObject({ status: "pending" });
      expect(answered).toBeGreaterThan(5);
      expect(t.sentPicture().length).toBeGreaterThan(1024 * 1024);
      expect(t.sentPicture().includes("tEXt")).toBe(false);
    },
  );

  it("C7-3a: access over during an approval: 403 without the card, the card as it was", async () => {
    for (const end of ["the account turned off", "the session ended"]) {
      let onLookup = () => {};
      const t = await begin({
        catalog: () => {
          onLookup();
          return [PICTURED];
        },
      });
      const up = await t.picture();
      const id = await t.card(up);
      const before = t.job(id);
      const owner = t.f.users.owner.id;
      onLookup = () =>
        end === "the session ended"
          ? void t.db.$client.prepare("DELETE FROM sessions WHERE user_id = ?").run(owner)
          : void t.app.users!.deactivate(owner);
      const r = await t.say(id, up);
      expect([r.statusCode, r.json()], end).toEqual(FORBIDDEN);
      expect(t.job(id), end).toEqual(before);
      t.unsent();
    }
  });

  it("C7-3b: access is looked at again before the approval ends: 403 without the card, the card as it was", async () => {
    for (const how of ["dearer", "gone", "blocked", "added", "not looked up", "not looked up, no picture"]) {
      let onLookup = () => {};
      const t = await begin({ catalog: () => (onLookup(), [t.now.model]) });
      const value = synthetic();
      const up = await t.picture(png(chunk("tEXt", Buffer.from(`Comment\0${value}`))));
      const pictured = how !== "not looked up, no picture";
      const id = pictured ? await t.card(up) : (await t.card0()).jobId;
      const before = t.job(id);
      if (how === "dearer") t.now.model = { ...PICTURED, pricing_skus: { duration_seconds: "0.9" } };
      if (how === "blocked") knownSecrets.add(value, { fresh: true });
      let ahead = 0;
      Object.assign(t.app.users!, { now: () => Date.now() + ahead });
      whileChecking(() => {
        if (how === "gone") t.hide(up);
        if (how === "added") knownSecrets.add(value, { fresh: true });
        ahead = 31 * 24 * 3600_000;
      });
      if (how.startsWith("not looked up")) {
        onLookup = () => {
          throw new TypeError("fetch failed");
        };
        const seen = pictured ? up : undefined;
        // Still allowed: told that the lookup failed.
        expect((await t.approve(id, 0, undefined, seen)).json(), how).toEqual({
          error: "video_lookup_failed",
        });
        const fail = onLookup;
        onLookup = () => ((ahead = 31 * 24 * 3600_000), fail());
      }
      const r = await t.approve(id, 0, undefined, pictured ? up : undefined);
      expect([r.statusCode, r.json()], how).toEqual(FORBIDDEN);
      expect(t.job(id), how).toEqual(before);
      t.unsent();
    }
  });

  it("C7-3c: a refusal with the card in it goes only to who may see it, a card without a picture too", async () => {
    const t = await begin();
    const up = await t.picture();
    const cards = [
      [await t.card(up), up],
      [(await t.card0()).jobId, undefined],
    ] as const;
    vi.spyOn(t.video, "approve").mockImplementation(async (id) => {
      ahead = 31 * 24 * 3600_000;
      throw new VideoError("video_estimate_changed", 409, t.job(id));
    });
    let ahead = 0;
    Object.assign(t.app.users!, { now: () => Date.now() + ahead });
    for (const [id, seen] of cards) {
      ahead = 0;
      const r = await t.approve(id, 0, undefined, seen);
      expect([r.statusCode, r.json()], String(seen)).toEqual(FORBIDDEN);
    }
  });

  it("only its owner approves or reads a card with a picture", async () => {
    const t = await begin();
    const up = await t.picture();
    const id = await t.card(up);
    for (const who of ["shared", "admin", "stranger"] as const) {
      expect((await t.approve(id, 0, t.f.cookies[who], up)).statusCode, who).toBe(403);
      expect((await t.api(t.f.cookies[who], "GET", `/api/video-jobs/${id}`)).statusCode, who).toBe(403);
    }
    t.unsent();
  });

  it("the same approval twice at once: one request goes", async () => {
    const t = await begin();
    const up = await t.picture();
    const id = await t.card(up);
    const both = await Promise.all([t.say(id, up), t.say(id, up)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(t.server.posts()).toHaveLength(1);
    expect(t.usage().filter((u) => u.s === "video_job")).toHaveLength(1);
  });

  it("the submit with a picture: a 4xx releases the bound; a 5xx, a lost answer or none in time keeps it — never sent again", async () => {
    let answer = (): Response => Response.json({ error: { code: 400 } }, { status: 400 });
    const t = await begin({ submit: () => answer() });
    const up = await t.picture();
    const refused = await t.card(up);
    expect((await t.say(refused, up)).json()).toMatchObject({
      status: "failed",
      errorCode: "video_rejected",
    });
    expect(t.usage().filter((u) => u.s !== "settled")).toEqual([]);
    const kept: number[] = [];
    for (const lose of [
      () => Response.json({ error: { code: 503 } }, { status: 503 }),
      () => {
        throw new TypeError("fetch failed");
      },
      () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
    ]) {
      answer = lose;
      const lost = await t.card(up);
      expect((await t.say(lost, up)).json()).toMatchObject({
        status: "failed",
        errorCode: "video_unconfirmed",
      });
      t.dueNow();
      await t.drive(lost);
      // The same card again: refused, nothing goes.
      expect((await t.say(lost, up, t.job(lost).version)).statusCode).toBe(409);
      kept.push(VEO_8S_MICROS);
      expect(
        t
          .usage()
          .filter((u) => u.s === "unconfirmed")
          .map((u) => u.e),
      ).toEqual(kept);
      expect(t.server.posts()).toHaveLength(1 + kept.length);
    }
  });

  it("restart while a picture is being sent: never sent again, the bound kept", async () => {
    const t = await begin();
    const up = await t.picture();
    const id = await t.card(up);
    await t.say(id, up);
    t.db.$client
      .prepare("UPDATE video_jobs SET status = 'submitting', remote_id = NULL WHERE id = ?")
      .run(id);
    await t.video.stop();
    const next = new VideoJobs({
      db: t.db,
      files: () => t.app.files,
      conversations: t.app.conversations!,
      keys: t.app.media!.keys,
      settings: t.app.media!.settings,
      budget: t.app.media!.budget,
      usage: t.app.usageStore,
      users: t.app.users!,
      notifications: () => t.app.notifications,
      probe: () => fixtureVideoProbe(),
      dataDir: t.dataDir,
      fetchImpl: t.server.fetchImpl,
      limits: { tickMs: 3_600_000 },
    });
    next.start();
    closers.push(() => next.stop());
    await next.idle();
    expect(next.get(id)).toMatchObject({
      status: "failed",
      errorCode: "video_unconfirmed",
      firstFrameFileId: up,
    });
    expect(t.usage().filter((u) => u.s === "unconfirmed")).toHaveLength(1);
    expect(t.server.posts()).toHaveLength(1);
  });

  it("time limits: the longer one for a submit with a picture only — not without one, not for a status poll", async () => {
    const asked: number[] = [];
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => (asked.push(ms), real(ms)));
    const submits: { limit: number; lease: number }[] = [];
    const polls: number[] = [];
    const t = await begin({
      submit: (_body, n) => {
        const row = t.db.$client
          .prepare("SELECT lease_until - approved_at AS lease FROM video_jobs WHERE status = 'submitting'")
          .get() as { lease: number };
        submits.push({ limit: asked.at(-1)!, lease: row.lease });
        return Response.json({ id: rid(n), status: "pending" }, { status: 202 });
      },
      poll: (id) => {
        polls.push(asked.at(-1)!);
        return Response.json({ id, status: "in_progress", progress: 40 });
      },
    });
    const up = await t.picture();
    const pictured = await t.card(up);
    await t.say(pictured, up);
    await t.approve((await t.card0()).jobId, 0);
    expect(submits).toEqual([
      { limit: 120_000, lease: 180_000 },
      { limit: 30_000, lease: 90_000 },
    ]);
    t.dueNow();
    await t.drive(pictured, 1);
    expect(polls.length).toBeGreaterThan(0);
    expect(polls.every((ms) => ms <= 30_000)).toBe(true);
  });

  describe("a photo stored lying down goes as the screen shows it (#743)", () => {
    const tiff = (orientation: number) =>
      Buffer.from([
        ...[0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1],
        ...[0, orientation, 0, 0, 0, 0, 0, 0],
      ]);
    const note = (orientation: number) => chunk("eXIf", tiff(orientation));
    /** There only once the picture is written as text for the request (as in the tests above). */
    const grouped = (v: string) => chunk("IDAT", Buffer.concat([Buffer.alloc(1), Buffer.from(v, "base64")]));
    const shaped = (width: number, height: number, ...chunks: Buffer[]) => {
      const b = Buffer.from(png(...chunks));
      b.writeUInt32BE(width, 16);
      b.writeUInt32BE(height, 20);
      b.writeUInt32BE(zlib.crc32(b.subarray(12, 29)), 29);
      return b;
    };
    const INVALID = { ok: false, code: "media_reference_invalid" };
    const SIDEWAYS = { ...INVALID, hint: expect.stringContaining("보이는 방향대로 세우지 못해") };
    const SECRET = { ok: false, code: "media_secret_blocked" };
    const CHANGED = { ok: false, code: "media_changed" };
    const MONTH = 31 * 24 * 3600_000;

    /** A server whose turning is this test's: what it gives (`out`), and what happens meanwhile (`during`). */
    const world = async () => {
      const w = {
        out: shaped(9, 16) as Buffer | undefined,
        has: true,
        /** Looking for the tool fails. */
        lost: false,
        during: (() => {}) as (call: number) => void,
        turned: [] as number[],
        signals: [] as (AbortSignal | undefined)[],
      };
      const t = await begin({
        upright: () => {
          if (w.lost) throw new Error("EACCES");
          return w.has
            ? async (p, o) => {
                w.signals.push(o.signal);
                w.during(w.turned.push(p.orientation));
                await new Promise((r) => setTimeout(r, 2));
                return w.out && { mediaType: "image/png", data: w.out, width: 9, height: 16 };
              }
            : undefined;
        },
      });
      const edits = () =>
        t.server.requests.filter((r) => r.url === OPENROUTER_IMAGES_URL && r.body?.input_references);
      const settings = t.app.media!.settings;
      const limits = settings.get().perRunLimits;
      settings.set({ ...settings.get(), perRunLimits: { ...limits, image: 20 } });
      const scope = await t.scopeOf(t.conv);
      const edit = (...ids: string[]) =>
        t.app.media!.tools.run("image", scope, { prompt: "밝게", referenceFileIds: ids });
      const sentImages = (n = -1) =>
        (edits().at(n)!.body!.input_references as { image_url: { url: string } }[]).map((r) =>
          Buffer.from(r.image_url.url.split(",")[1]!, "base64"),
        );
      const stored = (id: string) => fs.readFileSync(t.app.files!.pathOf(t.app.files!.get(id)!));
      const show = () => void t.db.$client.prepare("UPDATE messages SET active = 1").run();
      /** No edit went out and nothing is reserved for one. */
      const unedited = () => {
        expect(edits()).toHaveLength(0);
        expect(t.usage().filter((u) => u.s !== "settled")).toEqual([]);
      };
      const tools = t.app.media!.tools;
      const toolsProto = Object.getPrototypeOf(tools) as { checkBody: (...a: unknown[]) => unknown };
      const wholeBody = () => vi.spyOn(toolsProto, "checkBody");
      /** Runs `act` during the next check of an edit's whole body. */
      const whileBody = (act: () => void) => {
        const real = toolsProto.checkBody;
        wholeBody().mockImplementationOnce(function (this: unknown, ...a) {
          const checking = real.apply(this, a);
          act();
          return checking;
        });
      };
      /** The `.env` values of both tools. */
      const configure = (secrets: Record<string, string>) => {
        for (const x of [t.video, tools])
          (x as unknown as { o: { secrets: Record<string, string> } }).o.secrets = secrets;
      };
      /** The tool called as the agent calls it: what the agent is told. */
      const call = async (name: string, args: object) => {
        const { url } = await t.app.mcp!.endpoint();
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${t.app.runs!.mcpTokens.issue(scope)}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        const j = (await res.json()) as { result: { content: { text: string }[] } };
        return JSON.parse(j.result.content[0]!.text) as object;
      };
      /** The codes of the admin's error list. */
      const errors = () =>
        (t.db.$client.prepare("SELECT code FROM error_log").all() as { code: string }[]).map((e) => e.code);
      return Object.assign(t, {
        w,
        call,
        errors,
        edits,
        edit,
        sentImages,
        stored,
        show,
        unedited,
        wholeBody,
        whileBody,
        configure,
      });
    };

    it("C1, C2, C3: both tools send the turned copy, the video's shape is chosen from it; the stored file stays", async () => {
      const t = await world();
      const lying = shaped(16, 9, note(6));
      const up = await t.picture(lying);
      expect((await t.edit(up)).ok).toBe(true);
      expect(t.sentImages()).toEqual([t.w.out]);
      const id = await t.card(up);
      expect(t.job(id).aspectRatio).toBe("9:16");
      t.unsent();
      expect((await t.say(id, up)).json()).toMatchObject({ status: "pending", firstFrameFileId: up });
      expect(t.server.posts()[0]!.body).toMatchObject({ aspect_ratio: "9:16" });
      expect(t.sentPicture()).toEqual(t.w.out);
      expect(t.w.turned).toEqual([6, 6, 6]);
      expect(t.stored(up)).toEqual(lying);
      // Asked for, or already on a card: the shape stands, the picture goes turned.
      const input = { prompt: "x", firstFrameFileId: up, aspectRatio: "16:9" };
      const made = await t.app.media!.tools.run("video", await t.scopeOf(t.conv), input);
      const asked = (made as { output: { jobId: string } }).output.jobId;
      expect((await t.say(asked, up)).json()).toMatchObject({ status: "pending" });
      expect(t.server.posts()[1]!.body).toMatchObject({ aspect_ratio: "16:9" });
      expect(t.sentPicture(1)).toEqual(t.w.out);
    });

    it("C4: no note, 1, one that cannot be read, a WebP, a moving one: the same bytes, nothing turned", async () => {
      const t = await world();
      const riff = (type: string, data: Buffer) => {
        const size = Buffer.alloc(4);
        size.writeUInt32LE(data.length);
        return Buffer.concat([Buffer.from(type), size, data]);
      };
      const webpBody = Buffer.concat([
        Buffer.from("WEBP"),
        riff("VP8X", Buffer.from([8, 0, 0, 0, 3, 0, 0, 3, 0, 0])),
        riff("VP8L", Buffer.from([0x2f, 3, 0xc0, 0, 0, 0])),
        riff("EXIF", tiff(6)),
      ]);
      const bodies = t.wholeBody();
      const checks = vi.spyOn(
        VideoJobs.prototype as unknown as { checkPicture: () => unknown },
        "checkPicture",
      );
      for (const [name, kind, data] of [
        ["none", "png", png()],
        ["1", "png", png(note(1))],
        ["9", "png", png(note(9))],
        ["cut short", "png", png(chunk("eXIf", tiff(6).subarray(0, 19)))],
        ["moving", "png", png(chunk("acTL", Buffer.alloc(8)))],
        ["webp", "webp", riff("RIFF", webpBody)],
      ] as const) {
        const id = await t.picture(data);
        expect((await t.edit(id)).ok, name).toBe(true);
        expect(t.sentImages(), name).toEqual([stripImage(data, kind)]);
        const before = t.server.posts().length;
        const card = await t.card(id);
        expect((await t.say(card, id)).json(), name).toMatchObject({ status: "pending" });
        expect(t.sentPicture(before), name).toEqual(stripImage(data, kind));
        t.db.$client.prepare("UPDATE video_jobs SET status = 'failed' WHERE id = ?").run(card);
      }
      expect(t.w.turned).toEqual([]);
      expect(bodies).toHaveBeenCalledTimes(6);
      expect(checks).toHaveBeenCalledTimes(12); // a card and its approval each, as before
    });

    it("C5: could not be turned, nothing here to turn it, or looking for that fails: said so, no card; a card made before ends unpaid", async () => {
      const t = await world();
      const { out } = t.w;
      const up = await t.picture(png(note(6)));
      for (const how of ["fails", "not here", "lookup fails"]) {
        t.now.model = PICTURED;
        const id = await t.card(up);
        if (how === "fails") t.w.out = undefined;
        t.w.has = how !== "not here";
        t.w.lost = how === "lookup fails";
        expect(await t.edit(up), how).toMatchObject(SIDEWAYS);
        const made = t.cards();
        expect(await t.propose(up), how).toMatchObject(SIDEWAYS);
        expect(t.cards()).toBe(made);
        // Dearer too: ended, not shown anew.
        t.now.model = { ...PICTURED, pricing_skus: { duration_seconds: "0.9" } };
        const r = await t.say(id, up);
        expect([r.statusCode, r.json()], how).toMatchObject([200, { ...FRAME_GONE, version: 1 }]);
        Object.assign(t.w, { out, has: true, lost: false });
      }
      t.unsent();
      t.unedited();
    });

    it("C1, C5: a JPEG with its note far behind fill bytes is turned; one that is refused is not", async () => {
      const t = await world();
      const part = (marker: number, ...data: number[]) => [0xff, marker, 0, data.length + 2, ...data];
      const fill = (n: number) => Array<number>(n).fill(0xff);
      const jpg = (...before: number[]) =>
        Buffer.from([
          ...[0xff, 0xd8, ...before, ...part(0xe1, ...Buffer.from("Exif\0\0"), ...tiff(6))],
          ...part(0xc0, 8, 0, 9, 0, 16, 1, 1, 0x11, 0),
          ...[...part(0xda, 1, 1, 0, 0, 63, 0), 0x12, 0xff, 0xd9],
        ]);
      const filled = Array.from({ length: 64 }, () => [...fill(63), ...part(0xfe)]).flat();
      expect(await t.edit(await t.picture(jpg(...fill(65))))).toMatchObject(INVALID);
      expect(t.w.turned).toEqual([]);
      const up = await t.picture(jpg(...filled));
      expect((await t.edit(up)).ok).toBe(true);
      expect(t.sentImages()).toEqual([t.w.out]);
      expect(t.job(await t.card(up)).aspectRatio).toBe("9:16");
      expect(t.w.turned).toEqual([6, 6]);
    });

    it("C5: a turned copy too large to be a first frame is asked for within its limit", async () => {
      const limits: number[] = [];
      const t = await begin({
        upright: () => async (_p, o) => (limits.push(o.maxBytes), undefined),
      });
      const up = await t.picture(png(note(6)));
      expect(await t.propose(up)).toMatchObject(SIDEWAYS);
      await t.app.media!.tools.run("image", await t.scopeOf(t.conv), { prompt: "x", referenceFileIds: [up] });
      expect(limits).toEqual([4 * 1024 * 1024, 10 * 1024 * 1024]);
    });

    it("C5: videos cannot be checked here: 503 before anything is turned, the card stays and can be approved", async () => {
      const t = await world();
      const up = await t.picture(png(note(6)));
      const id = await t.card(up);
      const before = t.job(id);
      const { o } = t.video as unknown as { o: { probe: () => unknown } };
      const { probe } = o;
      o.probe = () => undefined;
      const r = await t.say(id, up);
      expect([r.statusCode, r.json()]).toEqual([503, { error: "video_probe_unavailable" }]);
      expect(t.job(id)).toEqual(before);
      expect(t.w.turned).toHaveLength(1);
      // Access over as well: told that alone.
      let ahead = 0;
      Object.assign(t.app.users!, { now: () => Date.now() + ahead });
      o.probe = () => void (ahead = MONTH);
      const over = await t.say(id, up);
      expect([over.statusCode, over.json()]).toEqual(FORBIDDEN);
      ahead = 0;
      o.probe = probe;
      expect((await t.say(id, up)).json()).toMatchObject({ status: "pending" });
    });

    it("C5: the total counts what goes, turned or not, each picture once", async () => {
      const t = await world();
      const M = 1024 * 1024;
      const TOTAL = { ...INVALID, hint: expect.stringContaining("20MB") };
      const lying = (n: number) => t.picture(png(note(n)));
      const [a, b, c] = [await lying(6), await lying(8), await lying(3)];
      const plain = await t.picture(png());
      const bodies = t.wholeBody();
      // Each picture within its own 10 MB.
      t.w.out = Buffer.alloc((20 * M + 1) / 3);
      expect(await t.edit(a, b, c), "all turned, a byte over").toMatchObject(TOTAL);
      t.w.out = Buffer.alloc(10 * M);
      expect(await t.edit(a, b, plain), "over by the one not turned").toMatchObject(TOTAL);
      expect(bodies).not.toHaveBeenCalled();
      t.unedited();
      // (The check of a body this long takes seconds: not looked at here.)
      bodies.mockImplementation(async () => () => {});
      expect((await t.edit(a, b, a)).ok, "20 MB to the byte, one of them named twice").toBe(true);
      expect(t.sentImages()).toHaveLength(2);
    });

    it("C4: two with no note, 12 MB together, go as they are", async () => {
      const t = await world();
      // No text in them: as little to look through as may be.
      const large = [0, 1].map((n) => png(chunk("IDAT", Buffer.alloc(6 * 1024 * 1024, n))));
      const ids = [await t.picture(large[0]), await t.picture(large[1])];
      // (The check of a body this long takes seconds: not looked at here.)
      const bodies = t.wholeBody().mockImplementation(async () => () => {});
      expect((await t.edit(...ids)).ok).toBe(true);
      expect(t.sentImages().map((x, n) => x.equals(large[n]!))).toEqual([true, true]);
      expect(t.w.turned).toEqual([]);
      expect(bodies).toHaveBeenCalledTimes(1);
    });

    it("#754 C1: an edit goes exactly as it was looked through; a refusal there ends it, whatever changed meanwhile", async () => {
      const t = await world();
      const v = synthetic();
      const marked = await t.picture(png(grouped(v)));
      const plain = await t.picture(png());
      const noisy = await t.picture(png(noise(200_000)));
      const looked = t.wholeBody();
      expect((await t.edit(marked, plain)).ok, "not known yet").toBe(true);
      expect(looked).toHaveBeenCalledTimes(1);
      // The very text, not what it says.
      expect(asked.texts).toHaveLength(1);
      expect(t.edits()[0]!.raw === asked.texts[0]).toBe(true);
      expect(t.sentImages()).toEqual([png(grouped(v)), png()]);
      const reserve = vi.spyOn(t.app.usageStore!, "reserveMedia");
      const rows = t.usage();
      const long = "가".repeat(16_384);
      knownSecrets.add(v, { fresh: true });
      expect(await t.edit(marked)).toMatchObject(SECRET);
      expect(await t.edit(plain, marked)).toMatchObject(SECRET);
      // A refusal stands, whatever the list is by then: no second look.
      const copies = vi.spyOn(knownSecrets, "copy");
      t.whileBody(() => {
        knownSecrets.add(synthetic(), { fresh: true });
        knownSecrets.remove(v);
      });
      expect(await t.edit(marked), "a refusal stands").toMatchObject(SECRET);
      expect(copies).toHaveBeenCalledTimes(1); // one look takes one list
      copies.mockRestore();
      knownSecrets.add(v, { fresh: true });
      // The admin saves the settings during the look: why it was refused is what is kept; what passed is `changed`.
      const { settings } = t.app.media!;
      const warned = vi.spyOn(t.app.log, "warn");
      try {
        for (const [id, code, shown] of [
          [marked, "media_secret_blocked", { error: "media_failed" }],
          [noisy, "media_reference_invalid", { error: "media_reference_invalid", hint: UNCHECKED }],
          [plain, "media_changed", { error: "media_changed" }],
        ] as const) {
          if (id === noisy) knownSecrets.add(long, { fresh: true });
          t.whileBody(() => settings.set({ ...settings.get() }));
          const told = await t.call("image_generate", { prompt: "밝게", referenceFileIds: [id] });
          expect(told, code).toMatchObject(shown);
          knownSecrets.remove(long);
          const finished = warned.mock.calls.filter((c) => String(c[1]) === "media.finished");
          expect(finished.at(-1)![0]).toMatchObject({ mediaCode: code });
          expect(t.errors(), code).toContain(code);
          expect(JSON.stringify([told, warned.mock.calls])).not.toContain(v);
        }
      } finally {
        knownSecrets.remove(long);
      }
      expect(reserve).not.toHaveBeenCalled();
      expect(t.usage()).toEqual(rows);
      expect(t.edits()).toHaveLength(1);
      expect(t.w.turned).toEqual([]);
    });

    it("#754 C2: once more when the list grew during the look, and no more; every picture again after it", async () => {
      const t = await world();
      const plain = await t.picture(png());
      const late = synthetic();
      const marked = await t.picture(png(grouped(late)));
      const looks = vi.spyOn(knownSecrets, "copy"); // one look takes one list
      t.whileBody(() => knownSecrets.add(synthetic(), { fresh: true }));
      expect((await t.edit(plain)).ok, "another value came: looked at once more").toBe(true);
      expect(looks).toHaveBeenCalledTimes(3); // and the picture that came back
      const rows = t.usage();
      const reserve = vi.spyOn(t.app.usageStore!, "reserveMedia");
      t.whileBody(() => knownSecrets.add(late, { fresh: true }));
      expect(await t.edit(marked), "this one's").toMatchObject(SECRET);
      // One more value in each look.
      looks.mockClear();
      const grow = vi.spyOn(globalThis, "setImmediate").mockImplementation(((fn: () => void) => {
        knownSecrets.add(synthetic(), { fresh: true });
        return setTimeout(fn, 0);
      }) as never);
      expect(await t.edit(plain), "again in the second look").toMatchObject(CHANGED);
      grow.mockRestore();
      expect(looks).toHaveBeenCalledTimes(2);
      looks.mockRestore();
      t.whileBody(() => t.hide(plain));
      expect(await t.edit(plain), "hidden").toMatchObject(INVALID);
      t.show();
      const stop = new AbortController();
      t.whileBody(() => stop.abort());
      const input = { prompt: "x", referenceFileIds: [plain] };
      const stopped = t.app.media!.tools.run("image", await t.scopeOf(t.conv), input, {
        signal: stop.signal,
      });
      expect(await stopped).toMatchObject({ code: "media_cancelled" });
      expect(reserve).not.toHaveBeenCalled();
      expect(t.usage()).toEqual(rows);
      expect(t.edits()).toHaveLength(1);
      const gone = await t.picture(png());
      reserve.mockClear(); // (that picture's own)
      t.whileBody(() => t.lose(gone));
      expect(await t.edit(gone), "its file gone").toMatchObject(INVALID);
      expect(reserve).not.toHaveBeenCalled();
      expect(t.usage()).toHaveLength(rows.length + 1); // the last picture's own
      expect(t.edits()).toHaveLength(1);
      expect((await t.edit(plain)).ok).toBe(true);
    });

    it("C6: an edit that may not go: seen before the turn, in the turned copy, in the whole body, or come meanwhile", async () => {
      const t = await world();
      const clean = t.w.out;
      const inPixels = (v: string, ...more: Buffer[]) => png(...more, chunk("IDAT", Buffer.from(`\0${v}\0`)));
      const fresh = () => {
        const v = synthetic();
        knownSecrets.add(v, { fresh: true });
        return v;
      };
      const lying = await t.picture(png(note(6)));
      const v = synthetic();
      const [stored, beside] = [await t.picture(inPixels(v, note(6))), await t.picture(png(grouped(v)))];
      knownSecrets.add(v, { fresh: true });
      t.now.image = undefined;
      const reserve = vi.spyOn(t.app.usageStore!, "reserveMedia");
      const before = await t.edit(stored);
      expect(before, "the stored one").toMatchObject(SECRET);
      expect(JSON.stringify(before)).not.toContain(v);
      expect(t.w.turned).toEqual([]);
      const hex = Buffer.from(fresh()).toString("hex");
      for (const out of [inPixels(fresh()), inPixels(hex), png(grouped(fresh()))]) {
        t.w.out = out;
        expect(await t.edit(lying), "the turned one").toMatchObject(SECRET);
      }
      t.w.out = clean;
      const late = synthetic();
      const marked = await t.picture(inPixels(late, note(6)));
      t.w.during = () => knownSecrets.add(late, { fresh: true });
      expect(await t.edit(marked), "registered during the turn").toMatchObject(SECRET);
      t.w.during = () => {};
      t.now.image = undefined;
      // (`marked` is a picture made here: one reservation of its own.)
      expect(reserve).toHaveBeenCalledTimes(1);
      t.unedited();
      reserve.mockClear();
      t.whileBody(() => knownSecrets.add(synthetic(), { fresh: true }));
      expect((await t.edit(lying)).ok, "registered during the check: once more").toBe(true);
      expect(reserve).toHaveBeenCalledTimes(1);
      expect(t.edits()).toHaveLength(1);
      reserve.mockClear();
      t.server.requests.length = 0;
      // Configured values, too short for the registry.
      for (const [value, out] of [
        ["q7#Zk", inPixels("q7#Zk")],
        ["q7aZkQ9b", png(grouped("q7aZkQ9b"))],
      ] as const) {
        t.configure({ SYNTHETIC: value });
        t.w.out = out;
        expect(await t.edit(lying), value).toMatchObject(SECRET);
      }
      t.configure({});
      t.w.out = clean;
      expect(await t.edit(lying, beside), "the one beside it").toMatchObject(SECRET);
      expect(reserve).not.toHaveBeenCalled();
      t.unedited();
      expect((await t.edit(lying)).ok).toBe(true);
    });

    it("C6: a body that cannot be checked to its end is refused", async () => {
      const t = await world();
      const lying = await t.picture(png(note(6)));
      const long = "가".repeat(16_384);
      knownSecrets.add(long, { fresh: true });
      t.w.out = png(noise(200_000));
      try {
        const hint = expect.stringContaining("끝까지 확인하지 못해");
        expect(await t.edit(lying)).toMatchObject({ ...INVALID, hint });
      } finally {
        knownSecrets.remove(long);
      }
      t.unedited();
    });

    it("C6: every picture of an edit is looked at again after the last turn and after the check, its stored file too", async () => {
      const t = await world();
      const make = async () => [
        await t.picture(png(note(6))),
        await t.picture(png(note(8))),
        await t.picture(png()),
      ];
      const ids = await make();
      const atLast = (act: () => void) => {
        t.w.turned = [];
        t.w.during = (n) => void (n === 2 && act());
      };
      for (const gone of ids) {
        atLast(() => t.hide(gone));
        expect(await t.edit(...ids)).toMatchObject(INVALID);
        t.w.during = () => {};
        t.show();
        t.whileBody(() => t.hide(gone));
        expect(await t.edit(...ids)).toMatchObject(INVALID);
        t.show();
      }
      for (const n of [0, 2]) {
        const some = await make();
        t.whileBody(() => t.lose(some[n]!));
        expect(await t.edit(...some), "its row still there").toMatchObject(INVALID);
      }
      t.unedited();
      expect((await t.edit(...ids)).ok).toBe(true);
      expect(t.sentImages()).toEqual([t.w.out, t.w.out, png()]);
    });

    it("C6: stopped, over or settings changed while a picture turns: nothing goes, no card", async () => {
      const t = await world();
      const up = await t.picture(png(note(6)));
      const go = async (kind: "image" | "video", act: (runId: string, stop: AbortController) => void) => {
        const scope = await t.scopeOf(t.conv);
        const stop = new AbortController();
        t.w.during = () => act(scope.runId, stop);
        const input = kind === "image" ? { referenceFileIds: [up] } : { firstFrameFileId: up };
        return t.app.media!.tools.run(kind, scope, { prompt: "x", ...input }, { signal: stop.signal });
      };
      for (const kind of ["image", "video"] as const) {
        expect(await go(kind, (_, stop) => stop.abort())).toMatchObject({ code: "media_cancelled" });
        expect(t.w.signals.at(-1)?.aborted, "handed on").toBe(true);
        const ended = await go(kind, (runId) => {
          t.db.$client.prepare("UPDATE runs SET ended_at = 1 WHERE id = ?").run(runId);
        });
        expect(ended).toMatchObject({ code: "media_cancelled" });
        const settings = t.app.media!.settings;
        expect(await go(kind, () => settings.set({ ...settings.get() }))).toMatchObject(CHANGED);
      }
      expect(t.cards()).toBe(0);
      t.unsent();
      t.unedited();
    });

    it("C6: a card or an approval with one that may not go: no card, the card ends", async () => {
      const t = await world();
      const clean = t.w.out;
      for (const [n, where] of ["stored", "turned", "turned, come meanwhile"].entries()) {
        const come = where.endsWith("meanwhile");
        const arm = async () => {
          const v = synthetic();
          const up = await t.picture(
            where === "stored" ? png(note(6), chunk("tEXt", Buffer.from(`C\0${v}`))) : png(note(6)),
          );
          const add = () => knownSecrets.add(v, { fresh: true });
          return {
            up,
            /** From now on it may not go. */
            bad: () => {
              if (where !== "stored") t.w.out = png(grouped(v));
              if (come) t.w.during = add;
              else add();
            },
          };
        };
        const a = await arm();
        const id = await t.card(a.up);
        a.bad();
        expect((await t.say(id, a.up)).json(), where).toMatchObject({ ...BLOCKED, version: 1 });
        t.w.out = clean;
        t.w.during = () => {};
        const b = await arm();
        b.bad();
        expect(await t.propose(b.up), where).toMatchObject(SECRET);
        t.w.out = clean;
        t.w.during = () => {};
        expect(t.cards()).toBe(n + 1);
      }
      t.unsent();
    });

    it("C6, C7: the picture hidden or its file gone while it turns: no card, the card ends", async () => {
      const t = await world();
      for (const lose of [t.hide, t.lose]) {
        const up = await t.picture(png(note(6)));
        const id = await t.card(up);
        t.w.during = () => void lose(up);
        expect((await t.say(id, up)).json()).toMatchObject({ ...FRAME_GONE, version: 1 });
        t.w.during = () => {};
        const other = await t.picture(png(note(6)));
        t.w.during = () => void lose(other);
        const made = t.cards();
        expect(await t.propose(other)).toMatchObject(INVALID);
        expect(t.cards()).toBe(made);
        t.w.during = () => {};
      }
      t.unsent();
    });

    it("C6, C7: access over or the card closed while an approval turns the picture, turned or not", async () => {
      const t = await world();
      const { out } = t.w;
      const up = await t.picture(png(note(6)));
      let ahead = 0;
      Object.assign(t.app.users!, { now: () => Date.now() + ahead });
      for (const result of [out, undefined]) {
        const closed = await t.card(up);
        const open = await t.card(up);
        const before = t.job(open);
        t.w.out = result;
        t.w.during = () => void t.video.dismiss(closed, t.f.users.owner.id, 0);
        const r = await t.say(closed, up);
        expect([r.statusCode, r.json()]).toMatchObject([
          409,
          { error: "video_job_changed", job: { status: "dismissed", version: 1 } },
        ]);
        t.w.during = () => void (ahead = MONTH);
        const s = await t.say(open, up);
        expect([s.statusCode, s.json()]).toEqual(FORBIDDEN);
        expect(t.job(open)).toEqual(before);
        ahead = 0;
        t.w.during = () => {};
        t.w.out = out;
      }
      t.unsent();
    });

    it("C7: another picture than the card showed is refused untouched; approved twice at once, one request goes", async () => {
      const t = await world();
      const up = await t.picture(png(note(6)));
      const other = await t.picture(png(note(6)));
      const id = await t.card(up);
      expect((await t.say(id, other)).json()).toMatchObject({ error: "video_frame_unseen" });
      expect(t.w.turned).toHaveLength(1);
      const both = await Promise.all([t.say(id, up), t.say(id, up)]);
      expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(t.server.posts()).toHaveLength(1);
      expect(t.usage().filter((u) => u.s === "video_job")).toHaveLength(1);
    });
  });
});

describe("new video models: their price names (#740)", () => {
  const WAN = NEW_VIDEO_MODELS[0]!;
  const MUSE = NEW_VIDEO_MODELS.at(-1)!;
  /** Worked out by hand: the made video's dollars per second × the length × 1.2, in micro-USD — [8 s, the longest]. */
  const BY_HAND: Record<string, Record<string, [number, number]>> = {
    "alibaba/wan-3.0": {
      "480p": [480_000, 1_800_000],
      "720p": [960_000, 3_600_000],
      "1080p": [1_920_000, 7_200_000],
    },
    "alibaba/wan-3.0-prime": {
      "480p": [652_800, 2_448_000],
      "720p": [1_344_000, 5_040_000],
      "1080p": [2_688_000, 10_080_000],
    },
    "alibaba/happywan": {
      "480p": [480_000, 2_700_000],
      "720p": [960_000, 5_400_000],
      "1080p": [1_920_000, 10_800_000],
    },
    "alibaba/happywan-prime": {
      "480p": [652_800, 3_672_000],
      "720p": [1_344_000, 7_560_000],
      "1080p": [2_688_000, 15_120_000],
    },
    "meta/muse-video-2": { "720p": [768_000, 2_880_000] },
  };
  /** The price texts of the admin's list, read to the end from a fake answer. */
  const listed = async (models: Record<string, unknown>[]) => {
    const fetchImpl = (async () => Response.json({ data: models })) as typeof fetch;
    const { models: out } = await fetchCatalog("video", { apiKey: KEY, fetchImpl });
    return Object.fromEntries(out.map((m) => [m.id, m.price]));
  };
  const saver = (t: Awaited<ReturnType<typeof start>>) => (model: string) =>
    t.app.media!.admin.saveSettings(
      { ...videoOn(), kinds: { ...videoOn().kinds, video: { enabled: true, model } } },
      t.app.media!.settings.revision(),
      () => true,
    );

  it("C2: the bound is the made video's price × the length × 1.2, for every resolution and the longest length", () => {
    for (const m of NEW_VIDEO_MODELS) {
      const r = videoRecordOf({ data: [m] }, m.id)!;
      expect(videoModelVerdict(r), m.id).toEqual({ ok: true });
      expect(r.resolutions, m.id).toEqual(Object.keys(BY_HAND[m.id]!));
      for (const [resolution, [eight, longest]] of Object.entries(BY_HAND[m.id]!)) {
        const at = (durationSec: number) => planVideo(r, { resolution, durationSec }, 8);
        expect(at(8), `${m.id} ${resolution}`).toMatchObject({ durationSec: 8, micros: eight });
        const most = at(600) as { micros: number };
        // Never below; the sum in floating point may round up by one micro-dollar.
        expect([longest, longest + 1], `${m.id} ${resolution}`).toContain(most.micros);
      }
      // A first frame has no price of its own here; Muse takes none.
      expect(r.firstFrame, m.id).toBe(m !== MUSE);
      const c = { durationSec: 8, resolution: "720p", aspectRatio: "16:9", firstFrame: true };
      const withPicture = replanVideo(r, c);
      if (m === MUSE) expect(withPicture).toBeNull();
      else expect(withPicture, m.id).toMatchObject({ micros: BY_HAND[m.id]!["720p"]![0] });
    }
  });

  it("C2: HDR counts for its resolution, never left out; one resolution's price is no other's", () => {
    const prime = NEW_VIDEO_MODELS[3]!.pricing_skus;
    expect(videoCostBound(prime, { resolution: "4K", durationSec: 1 })).toBeCloseTo(0.59 * 1.2);
    const hdr = { duration_seconds_1080p: "0.2", duration_seconds_1080p_hdr: "0.3" };
    expect(videoCostBound(hdr, { resolution: "1080p", durationSec: 1 })).toBeCloseTo(0.3 * 1.2);
    const out = { video_output_seconds: "0.1", video_output_seconds_1080p_hdr: "0.4" };
    expect(videoCostBound(out, { resolution: "1080p", durationSec: 1 })).toBeCloseTo(0.4 * 1.2);
    expect(videoCostBound(out, { resolution: "720p", durationSec: 1 })).toBeCloseTo(0.1 * 1.2);
    expect(videoCostBound(MUSE.pricing_skus, { resolution: "1080p", durationSec: 1 })).toBeNull();
  });

  it("C2: the admin's list shows the made video's price only, in dollars — never a sent video's", async () => {
    const wan = "$0.05/초 (480p), $0.1/초 (720p), $0.2/초 (1080p)";
    const prime = "$0.068/초 (480p), $0.14/초 (720p), $0.28/초 (1080p)";
    expect(await listed(NEW_VIDEO_MODELS)).toEqual({
      "alibaba/wan-3.0": wan,
      "alibaba/wan-3.0-prime": prime,
      "alibaba/happywan": wan,
      "alibaba/happywan-prime": `$0.59/초 (4k), ${prime}`,
      "meta/muse-video-2": "$0.08/초 (720p)",
    });
    const sent = { video_input_seconds: "0.08", input_video_seconds_720p: "0.07" };
    const of = async (pricing_skus: unknown, pricing?: unknown) =>
      (await listed([{ ...MUSE, pricing_skus, pricing }]))[MUSE.id];
    // The made video's price is 0, missing or unreadable: no price, not the sent video's instead.
    expect(await of({ ...sent, video_output_seconds_720p: "0" }, { request: "0.5" })).toBeNull();
    expect(await of(sent)).toBeNull();
    expect(await of({ ...sent, video_output_seconds_720p: "?" })).toBeNull();
    expect(await of({ video_input_seconds_720p_new: "0.08", cents_per_input_video_second: "8" })).toBeNull();
    expect(await of(undefined, sent)).toBeNull();
    // What else the list falls back on stays, without the sent video's prices.
    expect(await of({ video_tokens_with_video_input: "0.000004", video_tokens: "0.000007" })).toBe(
      "$0.000007/video_tokens",
    );
    expect(await of(sent, { ...sent, request: "0.5" })).toBe("$0.5/request");
  });

  it("C3: a sent video's price is not added, whatever it is", () => {
    for (const m of NEW_VIDEO_MODELS)
      for (const v of ["0", "9", "?"]) {
        const skus = Object.fromEntries(
          Object.entries(m.pricing_skus).map(([k, was]) => [k, /input/.test(k) ? v : was]),
        );
        expect(boundMicros(videoCostBound(skus, { resolution: "720p", durationSec: 8 })!), m.id).toBe(
          BY_HAND[m.id]!["720p"]![0],
        );
      }
  });

  it("C4: one name that is only like a known one — no bound at any resolution", () => {
    const unknown = [
      "input_video_seconds_720p_with_video_input",
      "video_input_seconds_720p_with_video_input",
      "input_video_seconds_video_continuation",
      "video_output_seconds_video_continuation",
      "video_output_seconds_720p_with_video_input",
      "input_video_seconds_720p_1080p",
      "input_video_seconds_4k_hdr",
      "video_input_seconds_with_audio",
      "video_input_seconds_per_request",
      "video_output_seconds_with_audio",
      "video_output_seconds_720p_low",
      "video_output_secondsx",
      "duration_seconds_hdr",
      "duration_seconds_hdr_4k",
      "duration_seconds_4k_hdr_hdr",
      "duration_seconds_4k_hdr10",
      "duration_seconds_720p_hdr_with_video_input",
      "duration_seconds_with_video_input_4k_hdr",
      "duration_seconds_with_audio_4k_hdr",
      "long_duration_seconds_4k_hdr",
      "cents_per_video_output_second_4k_hdr",
      "INPUT_VIDEO_SECONDS_720P_WITH_VIDEO_INPUT",
    ];
    for (const m of NEW_VIDEO_MODELS)
      for (const name of unknown) {
        const skus = { ...m.pricing_skus, [name]: "0.01" };
        expect(videoPricing(skus, [...m.supported_resolutions, "4K"]), name).toEqual({
          ok: false,
          reason: "no_price",
        });
      }
    // The made video's price missing or unreadable.
    const at = { resolution: "720p", durationSec: 8 };
    for (const skus of [
      { video_input_seconds: "0.08" },
      { video_input_seconds: "0.08", video_output_seconds_720p: "?" },
      { video_input_seconds: "0.08", video_output_seconds_720p: "-1" },
      { ...WAN.pricing_skus, duration_seconds_4k_hdr: "?" },
    ])
      expect(videoCostBound(skus, at), JSON.stringify(skus)).toBeNull();
  });

  it("C5: the 17 models usable before: the same verdict, price text and bounds", async () => {
    expect(VIDEO_MODELS_BEFORE).toHaveLength(17);
    for (const m of VIDEO_MODELS_BEFORE) {
      expect(videoPricing(m.skus, Object.keys(m.micros)), m.id).toEqual({ ok: true });
      for (const [resolution, was] of Object.entries(m.micros)) {
        const at = (durationSec: number, firstFrame = false) =>
          boundMicros(videoCostBound(m.skus, { resolution, durationSec, firstFrame })!);
        const [usual, longest] = m.seconds;
        expect([at(usual), at(longest), at(longest, true)], `${m.id} ${resolution}`).toEqual(was);
      }
    }
    expect(await listed(VIDEO_MODELS_BEFORE.map((m) => ({ id: m.id, pricing_skus: m.skus })))).toEqual(
      Object.fromEntries(VIDEO_MODELS_BEFORE.map((m) => [m.id, m.price])),
    );
  });

  it("C1, C2, C3: each of the five is saved, its card shows the bound, and approved the usual request goes", async () => {
    const t = await start({ server: fakeServer({ catalog: () => NEW_VIDEO_MODELS }) });
    for (const [i, m] of NEW_VIDEO_MODELS.entries()) {
      await expect(saver(t)(m.id)).resolves.toMatchObject({
        settings: { kinds: { video: { model: m.id } } },
      });
      const { jobId, output } = await t.card();
      const micros = BY_HAND[m.id]!["720p"]![0];
      expect(output).toMatchObject({ model: m.id, durationSec: 8, estimateUsd: micros / 1e6 });
      expect((await t.approve(jobId, 0)).json()).toMatchObject({ status: "pending" });
      expect(t.server.posts()).toHaveLength(i + 1);
      expect(t.server.posts()[i]!.body).toEqual({
        model: m.id,
        prompt: "노을 진 바다 위 작은 배",
        duration: 8,
        resolution: "720p",
        aspect_ratio: "16:9",
        provider: { data_collection: "deny" },
      });
      expect(t.usage().at(-1)!.e).toBe(micros);
      // Two jobs at once per user: this one ends before the next.
      expect(await t.drive(jobId)).toMatchObject({ status: "done" });
    }
  });

  it("C4: an unknown name appears: the waiting card is never sent, no new card is made, the model is not saved", async () => {
    let skus: Record<string, string> = WAN.pricing_skus;
    const server = fakeServer({ catalog: () => [{ ...WAN, pricing_skus: skus }] });
    const t = await start({ server });
    await saver(t)(WAN.id);
    const { jobId } = await t.card();
    skus = { ...skus, duration_seconds_720p_hdr_with_video_input: "0.01" };
    expect((await t.approve(jobId, 0)).json()).toMatchObject({
      error: "video_job_expired",
      job: { status: "expired", errorCode: "video_options_changed" },
    });
    expect(await t.app.media!.tools.run("video", await t.scopeOf(), { prompt: "산" })).toMatchObject({
      ok: false,
      code: "media_no_price",
    });
    await expect(saver(t)(WAN.id)).rejects.toMatchObject({
      code: "media_model_video_no_price",
      kind: "video",
    });
    expect(t.server.posts()).toHaveLength(0);
    expect(t.usage()).toHaveLength(0);
  });
});

describe("a finished video is looked through before it is kept (#754)", () => {
  afterEach(() => void vi.restoreAllMocks());
  const MB = 1024 * 1024;
  const value = () => `skSYNTHETIC${crypto.randomBytes(18).toString("hex")}0`;
  /** The fixture video with one more box: `data` at `place`. */
  const holding = (place: number, data: Buffer) => {
    const base = fixtureMp4();
    const inner = Buffer.concat([crypto.randomBytes(place - base.length - 8), data, Buffer.alloc(900)]);
    const head = Buffer.alloc(8);
    head.writeUInt32BE(inner.length + 8);
    head.write("free", 4, "latin1");
    return Buffer.concat([base, head, inner]);
  };
  const begin = async (o: { clock?: { t: number } } = {}) => {
    const now = { content: fixtureMp4() as Buffer, cost: { cost: 0.8 } as { cost?: number } };
    const server = fakeServer({
      content: () => new Response(new Uint8Array(now.content), { headers: { "content-type": "video/mp4" } }),
      poll: (id) => Response.json({ id, status: "completed", usage: now.cost }),
    });
    const t = await start({ server, ...o });
    const files = () => (t.db.$client.prepare("SELECT count(*) n FROM files").get() as { n: number }).n;
    /** A card approved and driven (`n` passes) to its end. */
    const make = async (n?: number) => {
      const { jobId, scope } = await t.card();
      await t.approve(jobId, 0);
      t.dueNow();
      return { jobId, scope, job: await t.drive(jobId, n) };
    };
    /** Runs `act` as the next look at a finished video begins. */
    const whileLooking = (act: () => void) => {
      const open = fs.promises.open.bind(fs.promises);
      vi.spyOn(fs.promises, "open").mockImplementationOnce(async (...a) => {
        expect(path.basename(String(a[0]))).toBe("video.mp4");
        act();
        return open(...a);
      });
    };
    const scratch = () => fs.readdirSync(path.join(t.dataDir, "video-scratch"));
    return { ...t, now, files, make, whileLooking, scratch };
  };
  const NOT_KEPT = { status: "failed", errorCode: "video_store_failed" };

  it("C5, C7: kept byte for byte, or not at all; the cost stays; the log says it, without the value", async () => {
    const t = await begin();
    const v = value();
    t.now.content = holding(3 * MB, Buffer.from("made by a machine"));
    const kept = (await t.make()).job;
    expect(kept.status).toBe("done");
    const stored = fs.readFileSync(t.app.files!.pathOf(t.app.files!.get(kept.fileId!)!));
    expect(stored.equals(t.now.content)).toBe(true);
    knownSecrets.add(v, { fresh: true });
    const warned = vi.spyOn(t.app.log, "warn");
    for (const [n, [place, data]] of (
      [
        [2000, Buffer.from(v)],
        [MB - 20, Buffer.from(v)],
        [MB - 20, Buffer.from(v, "utf16le")],
        [MB + 100_000, Buffer.from(v)],
      ] as [number, Buffer][]
    ).entries()) {
      t.now.content = holding(place, data);
      const { jobId, job } = await t.make();
      expect(job, String(n)).toMatchObject({ ...NOT_KEPT, costMicros: 800_000 });
      expect(warned.mock.calls.findLast((c) => String(c[1]) === "video.failed")).toEqual([
        expect.objectContaining({ videoJobId: jobId, videoCode: "video_store_failed" }),
        "video.failed",
      ]);
    }
    expect(JSON.stringify(warned.mock.calls)).not.toContain(v);
    expect(t.usage().map((u) => u.s)).toEqual(Array(5).fill("settled"));
    expect(t.files()).toBe(1);
    expect(t.scratch()).toEqual([]);
    // As every video's failure: not in the admin's error list.
    expect(t.db.$client.prepare("SELECT code FROM error_log").all()).toEqual([]);
  });

  it("C5, C6: one that cannot be looked through to the end is not kept, with a cost and without", async () => {
    const t = await begin();
    const any = `${crypto.randomBytes(9).toString("hex")}\u{1F600}`;
    t.now.content = holding(300_000, Buffer.from("x"));
    knownSecrets.add(any, { fresh: true });
    try {
      expect((await t.make()).job).toMatchObject({ ...NOT_KEPT, costMicros: 800_000 });
      t.now.cost = {};
      expect((await t.make()).job).toMatchObject({ ...NOT_KEPT, costMicros: null });
    } finally {
      knownSecrets.remove(any);
    }
    expect(t.usage().map((u) => [u.s, u.e])).toEqual([
      ["settled", expect.anything()],
      ["unconfirmed", VEO_8S_MICROS],
    ]);
    expect(t.files()).toBe(0);
  });

  it("C5: a file that could not be read is no answer: fetched and looked through again later", async () => {
    const t = await begin();
    t.whileLooking(() => {
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    });
    const { jobId, job } = await t.make(1);
    expect(job).toMatchObject({ status: "downloading", costMicros: 800_000, errorCode: null });
    expect(t.due(jobId).failures).toBe(1);
    expect(t.scratch()).toEqual([]);
    t.dueNow();
    expect(await t.drive(jobId)).toMatchObject({ status: "done", costMicros: 800_000 });
    expect(t.usage().map((u) => u.s)).toEqual(["settled"]);
  });

  it("C5: gone, late or stopped while it is looked through: not kept; after a restart, by the list of then", async () => {
    const clock = { t: Date.now() };
    const t = await begin({ clock });
    const a = await t.card();
    await t.approve(a.jobId, 0);
    t.whileLooking(() => t.app.conversations!.delete(a.scope.conversationId));
    t.dueNow();
    await t.video.tick();
    await t.video.idle();
    expect(t.video.get(a.jobId)).toBeUndefined();
    expect(t.files()).toBe(0);
    t.whileLooking(() => void (clock.t += 61 * 60_000));
    expect((await t.make()).job).toMatchObject({
      status: "failed",
      errorCode: "video_timeout",
      costMicros: 800_000,
    });
    const v = value();
    t.now.content = holding(5000, Buffer.from(v));
    let stopping: Promise<void> | undefined;
    t.whileLooking(() => void (stopping = t.video.stop()));
    const { jobId, job } = await t.make(1);
    await stopping;
    expect(job).toMatchObject({ status: "downloading", costMicros: 800_000 });
    knownSecrets.add(v, { fresh: true });
    const next = new VideoJobs({
      db: t.db,
      files: () => t.app.files,
      conversations: t.app.conversations!,
      keys: t.app.media!.keys,
      settings: t.app.media!.settings,
      budget: t.app.media!.budget,
      usage: t.app.usageStore,
      users: t.app.users!,
      notifications: () => t.app.notifications,
      probe: () => fixtureVideoProbe(),
      dataDir: t.dataDir,
      fetchImpl: t.server.fetchImpl,
      now: () => clock.t,
      limits: { tickMs: 3_600_000 },
    });
    next.start();
    closers.push(() => next.stop());
    await next.idle();
    for (let i = 0; i < 3 && next.get(jobId)!.status !== "failed"; i++) {
      t.dueNow();
      await next.tick();
      await next.idle();
    }
    expect(next.get(jobId)).toMatchObject({ ...NOT_KEPT, costMicros: 800_000 });
    expect(t.usage().map((u) => u.s)).toEqual(["settled", "settled", "settled"]);
    expect(t.files()).toBe(0);
    expect(t.scratch()).toEqual([]);
  });
});

describe("the length on the card (#772)", () => {
  type T = Awaited<ReturnType<typeof start>>;
  const view = async (t: T, id: string) =>
    (await t.api(t.f.cookies.owner, "GET", `/api/video-jobs/${id}`)).json() as VideoJob;
  const length = (t: T, id: string, version: number, durationSec: number, who = t.f.cookies.owner) =>
    t.api(who, "POST", `/api/video-jobs/${id}/length`, { version, durationSec });
  /** A server whose model (and what happens while its list is read) the test can change. */
  const world = async (o: Omit<Parameters<typeof start>[0] & object, "server"> = {}) => {
    const now = { model: VEO as Record<string, unknown>, during: () => {} };
    const catalog = () => {
      now.during();
      return [now.model];
    };
    const t = await start({ ...o, server: fakeServer({ catalog }) });
    return { ...t, now };
  };
  const flat = (perSec: string) => ({ ...VEO, pricing_skus: { duration_seconds: perSec } });

  it("C1: asked for a length the model cannot make: the card and the tool's answer say both, until the owner chooses", async () => {
    const t = await start();
    const plain = (await t.card()).output.note;
    for (const [asked, made] of [
      [5, 6],
      [60, 8],
    ] as const) {
      const c = await t.card({ prompt: "고래", durationSec: asked });
      expect(c.output).toMatchObject({ durationSec: made });
      expect(c.output.note).toContain(`cannot make ${asked} s in one video: the card says ${made} s`);
      expect(await view(t, c.jobId)).toMatchObject({ durationSec: made, askedSec: asked });
      expect((await length(t, c.jobId, 0, 4)).json()).toMatchObject({ durationSec: 4, askedSec: null });
    }
    // One it can make: nothing more is said.
    const same = await t.card({ prompt: "고래", durationSec: 6 });
    expect(same.output.note).toBe(plain);
    expect(Object.keys(same.output)).not.toContain("askedSec");
    expect(await view(t, same.jobId)).toMatchObject({ durationSec: 6, askedSec: null });
  });

  it("C2, C3: a length chosen: the card and its bound change, nothing is asked outside or reserved; approved, it is what goes", async () => {
    const t = await start();
    const { jobId } = await t.card({ prompt: "고래", durationSec: 5 });
    expect(await view(t, jobId)).toMatchObject({
      estimateUsd: 0.864,
      lengths: [
        { durationSec: 4, estimateUsd: 0.576 },
        { durationSec: 6, estimateUsd: 0.864 },
        { durationSec: 8, estimateUsd: 1.152 },
      ],
    });
    const before = t.server.requests.length;
    const r = await length(t, jobId, 0, 8);
    expect([r.statusCode, r.headers["cache-control"]]).toEqual([200, "no-store"]);
    expect(r.json()).toMatchObject({ durationSec: 8, estimateUsd: 1.152, version: 1 });
    expect(t.server.requests).toHaveLength(before);
    expect(t.usage()).toHaveLength(0);
    // The card before it: neither approved nor changed.
    for (const old of [await t.approve(jobId, 0), await length(t, jobId, 0, 4)])
      expect([old.statusCode, old.json()]).toMatchObject([
        409,
        { error: "video_job_changed", job: { durationSec: 8, version: 1 } },
      ]);
    expect(t.server.posts()).toHaveLength(0);
    expect((await t.approve(jobId, 1)).json()).toMatchObject({ status: "pending", lengths: [] });
    expect(t.server.posts().map((p) => p.body!.duration)).toEqual([8]);
    expect(t.usage().map((u) => u.e)).toEqual([VEO_8S_MICROS]);
  });

  it("C2: cheaper, with another default for sound: the length on the card keeps its amount — in the list, as its cost and reserved", async () => {
    const t = await world();
    const { jobId } = await t.card();
    t.now.model = { ...flat("0.0625"), generate_audio: false };
    expect((await t.approve(jobId, 0)).json()).toMatchObject({
      error: "video_card_refreshed",
      job: { audio: false, estimateUsd: 1.152, version: 1 },
    });
    expect(t.job(jobId)).toMatchObject({
      estimateMicros: VEO_8S_MICROS,
      lengths: [
        { durationSec: 4, micros: 300_000 },
        { durationSec: 6, micros: 450_000 },
        { durationSec: 8, micros: VEO_8S_MICROS },
      ],
    });
    // Away and back: still the same amount.
    expect((await length(t, jobId, 1, 4)).json()).toMatchObject({ estimateUsd: 0.3 });
    expect((await length(t, jobId, 2, 8)).json()).toMatchObject({ estimateUsd: 1.152 });
    expect((await t.approve(jobId, 3)).json()).toMatchObject({ status: "pending" });
    expect(t.usage().map((u) => u.e)).toEqual([VEO_8S_MICROS]);
  });

  it("C2: nothing to choose with one length or more than 60, or when only one has a bound", () => {
    const of = (supported_durations: number[], more: Record<string, unknown> = {}) =>
      lengthsOf(videoRecordOf({ data: [{ ...VEO, supported_durations, ...more }] }, "test/veo")!, {
        resolution: "720p",
        aspectRatio: "16:9",
      });
    const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
    expect(of([8])).toEqual([]);
    expect(of(upTo(61))).toEqual([]);
    expect(of(upTo(60)).map((l) => l.durationSec)).toEqual(upTo(60));
    expect(of([8, 4])).toEqual([
      { durationSec: 4, micros: 576_000 },
      { durationSec: 8, micros: VEO_8S_MICROS },
    ]);
    expect(of([4, 8], { pricing_skus: { video_tokens: "0.1" } })).toEqual([]);
  });

  it("C4: an approval of a chosen length judges it again: dearer, changed meanwhile, over today's budget, gone", async () => {
    const t = await world();
    t.app.media!.settings.set(
      videoOn({ perRunLimits: { ...DEFAULT_MEDIA_SETTINGS.perRunLimits, video: 9 }, dailyCostLimitUsd: 2 }),
    );
    const { jobId } = await t.card();
    await length(t, jobId, 0, 4);
    t.now.model = flat("0.1875");
    expect((await t.approve(jobId, 1)).json()).toMatchObject({
      error: "video_estimate_changed",
      job: {
        durationSec: 4,
        estimateUsd: 0.9,
        lengths: [{ estimateUsd: 0.9 }, { estimateUsd: 1.35 }, { estimateUsd: 1.8 }],
        version: 2,
      },
    });
    // Chosen while the approval reads the model.
    t.now.during = () => {
      t.now.during = () => {};
      t.video.setLength(jobId, t.f.users.owner.id, 2, 8);
    };
    expect((await t.approve(jobId, 2)).json()).toMatchObject({
      error: "video_job_changed",
      job: { durationSec: 8, version: 3 },
    });
    // Dearer than what is left today: it can be chosen, not approved.
    t.app.media!.settings.set(videoOn({ dailyCostLimitUsd: 1 }));
    t.now.model = VEO;
    const small = await t.card({ prompt: "고래", durationSec: 4 });
    expect((await length(t, small.jobId, 0, 8)).statusCode).toBe(200);
    expect((await t.approve(small.jobId, 1)).json()).toMatchObject({ error: "video_budget" });
    t.now.model = { ...VEO, supported_durations: [4, 6] };
    expect((await t.approve(small.jobId, 1)).json()).toMatchObject({
      error: "video_job_expired",
      job: { errorCode: "video_options_changed", lengths: [] },
    });
    expect(t.server.posts()).toHaveLength(0);
    expect(t.usage()).toHaveLength(0);
  });

  it("C5: refused: someone else, a length not on the card, a card approved, closed or expired", async () => {
    const clock = { t: Date.UTC(2026, 10, 26, 3, 0, 0) };
    const t = await world({ clock });
    const { jobId } = await t.card();
    const before = t.job(jobId);
    for (const who of [t.f.cookies.admin, t.f.cookies.stranger])
      expect((await length(t, jobId, 0, 4, who)).statusCode).toBe(403);
    expect(() => t.video.setLength(jobId, t.f.users.stranger.id, 0, 4)).toThrow("forbidden");
    for (const to of [5, 0, 4.5]) expect((await length(t, jobId, 0, to)).statusCode).toBe(400);
    expect(t.job(jobId)).toEqual(before);
    await t.approve(jobId, 0);
    const closed = (await t.card()).jobId;
    t.video.dismiss(closed, t.f.users.owner.id, 0);
    for (const [id, status] of [
      [jobId, "pending"],
      [closed, "dismissed"],
    ] as const)
      expect((await length(t, id, t.job(id).version, 4)).json()).toMatchObject({
        error: "video_job_changed",
        job: { status, durationSec: 8 },
      });
    const late = (await t.card()).jobId;
    clock.t += 24 * 3600_000;
    const other = (await t.card()).jobId;
    t.app.media!.settings.set(videoOn({ videoDefaultSec: 4 }));
    for (const [id, errorCode] of [
      [late, "video_card_expired"],
      [other, "video_settings_changed"],
    ] as const) {
      const r = await length(t, id, 0, 4);
      expect([r.statusCode, r.json()]).toMatchObject([
        409,
        { error: "video_job_expired", job: { status: "expired", errorCode, durationSec: 8, lengths: [] } },
      ]);
    }
  });

  it("C5: what the card would newly store passes the check first: made, asked again, its length changed", async () => {
    const t = await world();
    const added: string[] = [];
    const known = (v: unknown) => knownSecrets.add(added[added.push(`${v}`) - 1]!, { fresh: true });
    t.app.media!.settings.set(videoOn({ dailyCostLimitUsd: 100 }));
    t.now.model = flat("2.5");
    try {
      // Registered after the card was made: that length is not taken, the card and its version stay.
      const first = (await t.card({ prompt: "고래", durationSec: 4 })).jobId;
      const before = t.job(first);
      known(before.lengths![1]!.micros);
      const r = await length(t, first, 0, 6);
      expect([r.statusCode, r.json()]).toMatchObject([
        409,
        { error: "video_length_blocked", job: { durationSec: 4, version: 0 } },
      ]);
      expect(t.job(first)).toEqual(before);
      expect((await length(t, first, 0, 8)).json()).toMatchObject({ durationSec: 8, version: 1 });
      // Before it is made: a card without a choice, approved as ever.
      const second = (await t.card({ prompt: "고래", durationSec: 4 })).jobId;
      expect(t.job(second)).toMatchObject({ durationSec: 4, lengths: [] });
      expect((await t.approve(second, 0)).json()).toMatchObject({ status: "pending" });
      // Asked again with new bounds.
      t.now.model = flat("2.6");
      const third = (await t.card({ prompt: "고래", durationSec: 4 })).jobId;
      expect(t.job(third).lengths).toHaveLength(3);
      t.now.model = flat("2.7");
      known(lengthsOf(videoRecordOf({ data: [t.now.model] }, "test/veo")!, t.job(third))[2]!.micros);
      expect((await t.approve(third, 0)).json()).toMatchObject({
        error: "video_estimate_changed",
        job: { lengths: [], version: 1 },
      });
      expect(t.job(third).lengths).toEqual([]);
      // The length asked for: no card.
      t.now.model = VEO;
      const asked = 20_270_103;
      const cards = () => t.db.$client.prepare("SELECT 1 FROM video_jobs").all().length;
      const made = cards();
      known(asked);
      expect(
        await t.app.media!.tools.run("video", await t.scopeOf(), { prompt: "고래", durationSec: asked }),
      ).toMatchObject({ ok: false, code: "media_secret_blocked" });
      expect(cards()).toBe(made);
    } finally {
      for (const v of added) knownSecrets.remove(v);
    }
  });

  /** Registers made-up values while `run` goes, and takes them out again. */
  const registering = async (run: (add: (v: unknown) => void) => Promise<void>) => {
    const added: string[] = [];
    try {
      await run((v) => void knownSecrets.add(added[added.push(`${v}`) - 1]!, { fresh: true }));
    } finally {
      for (const v of added) knownSecrets.remove(v);
    }
  };
  const bounds = (t: { now: { model: Record<string, unknown> } }) =>
    lengthsOf(videoRecordOf({ data: [t.now.model] }, "test/veo")!, {
      resolution: "720p",
      aspectRatio: "16:9",
    });

  it("C5: the list is checked as it is stored: made and asked again without a choice, the card approved as ever", async () => {
    const t = await world();
    t.app.media!.settings.set(videoOn({ dailyCostLimitUsd: 100 }));
    const part = () => JSON.stringify(bounds(t)).slice(20, 50);
    await registering(async (known) => {
      t.now.model = flat("2.5");
      known(part());
      const made = (await t.card({ prompt: "고래", durationSec: 4 })).jobId;
      expect(t.job(made)).toMatchObject({ durationSec: 4, estimateMicros: 12_000_000, lengths: [] });
      expect((await t.approve(made, 0)).json()).toMatchObject({ status: "pending" });
      t.now.model = flat("2.6");
      const again = (await t.card({ prompt: "고래", durationSec: 4 })).jobId;
      expect(t.job(again).lengths).toEqual(bounds(t));
      t.now.model = flat("2.7");
      known(part());
      expect((await t.approve(again, 0)).json()).toMatchObject({ error: "video_estimate_changed" });
      expect(t.job(again)).toMatchObject({ estimateMicros: 12_960_000, lengths: [], version: 1 });
      expect((await t.approve(again, 1)).json()).toMatchObject({ status: "pending" });
    });
    // A configured value, not registered.
    t.now.model = VEO;
    (t.video as unknown as { o: { secrets: Record<string, string> } }).o.secrets = {
      SYNTHETIC: `${bounds(t)[1]!.micros}`,
    };
    expect(t.job((await t.card({ prompt: "고래", durationSec: 4 })).jobId).lengths).toEqual([]);
  });

  it("C3, C5: the amount is checked when it is newly stored: no card; an approval refused, the card and the budget as they were", async () => {
    const t = await world();
    t.app.media!.settings.set(
      videoOn({ perRunLimits: { ...DEFAULT_MEDIA_SETTINGS.perRunLimits, video: 9 }, dailyCostLimitUsd: 100 }),
    );
    t.now.model = flat("2.5");
    const refused = async (id: string) => {
      const before = t.job(id);
      const r = await t.approve(id, before.version);
      expect([r.statusCode, r.json()]).toMatchObject([
        409,
        { error: "video_length_blocked", job: { status: "awaiting_approval", version: before.version } },
      ]);
      expect(t.job(id)).toEqual(before);
      expect([t.usage(), t.server.posts()]).toEqual([[], []]);
    };
    await registering(async (known) => {
      const chosen = (await t.card({ prompt: "고래", durationSec: 4 })).jobId;
      const dearer = (await t.card({ prompt: "고래", durationSec: 4 })).jobId;
      await length(t, chosen, 0, 6);
      // To be reserved.
      known(t.job(chosen).estimateMicros);
      await refused(chosen);
      // To be asked again with.
      t.now.model = flat("2.6");
      known(bounds(t)[0]!.micros);
      await refused(dearer);
      // A new card's own.
      expect(
        await t.app.media!.tools.run("video", await t.scopeOf(), { prompt: "고래", durationSec: 4 }),
      ).toMatchObject({ ok: false, code: "media_secret_blocked" });
      // Another length can still be chosen and approved.
      t.now.model = flat("2.5");
      expect((await length(t, chosen, 1, 8)).statusCode).toBe(200);
      expect((await t.approve(chosen, 2)).json()).toMatchObject({ status: "pending", durationSec: 8 });
      expect(t.usage().map((u) => u.e)).toEqual([24_000_000]);
    });
  });

  it("C1, C2: whatever is registered later, a page can read the card: read, in a refusal, closed", async () => {
    const t = await world();
    t.now.model = flat("0.123456");
    const asked = 20_270_103;
    const card = async () => (await t.card({ prompt: "고래", durationSec: asked })).jobId;
    /** The card as a page reads it, from each answer that holds it. */
    const seen = async (id: string) => {
      const refusal = await length(t, id, 7, 4);
      expect(refusal.statusCode).toBe(409);
      const answers = [
        VideoJob.parse(await view(t, id)),
        VideoJobRefusal.parse(refusal.json()).job!,
        VideoJob.parse(
          (await t.api(t.f.cookies.owner, "POST", `/api/video-jobs/${id}/dismiss`, { version: 0 })).json(),
        ),
        VideoJob.parse(await view(t, id)),
      ];
      expect(answers.map((a) => a.status)).toEqual([
        "awaiting_approval",
        "awaiting_approval",
        "dismissed",
        "dismissed",
      ]);
      expect(answers.slice(2).map((a) => a.lengths)).toEqual([[], []]);
      return answers.map((a) => [a.askedSec, a.lengths.length]);
    };
    const ids = [await card(), await card(), await card()] as const;
    const { askedSec, lengths } = await view(t, ids[0]);
    expect([askedSec, lengths.length]).toEqual([asked, 3]);
    await registering(async (known) => {
      known(lengths[1]!.estimateUsd);
      expect(await seen(ids[0])).toEqual([
        [asked, 0],
        [asked, 0],
        [asked, 0],
        [asked, 0],
      ]);
    });
    await registering(async (known) => {
      known(JSON.stringify(lengths).slice(20, 50));
      expect((await seen(ids[1])).map(([, n]) => n)).toEqual([0, 0, 0, 0]);
    });
    await registering(async (known) => {
      known(asked);
      expect(await seen(ids[2])).toEqual([
        [null, 3],
        [null, 3],
        [null, 0],
        [null, 0],
      ]);
    });
  });

  it("C1: asked again when the model makes the length asked for by now: what was asked stays, the list has it", async () => {
    const t = await world();
    const { jobId } = await t.card({ prompt: "고래", durationSec: 10 });
    t.now.model = { ...flat("0.2"), supported_durations: [4, 6, 8, 10] };
    const { job } = (await t.approve(jobId, 0)).json() as { job: VideoJob };
    expect(job).toMatchObject({ askedSec: 10, durationSec: 8, version: 1 });
    expect(job.lengths.map((l) => l.durationSec)).toEqual([4, 6, 8, 10]);
  });

  it("C6: a card of before (no list) is read and approved as it was; asked again, it still has no choice", async () => {
    const t = await world();
    const old = async () => {
      const { jobId } = await t.card();
      t.db.$client.prepare("UPDATE video_jobs SET lengths = NULL, asked_sec = NULL WHERE id = ?").run(jobId);
      return jobId;
    };
    for (const [model, error] of [
      [undefined, undefined],
      [flat("0.2"), "video_estimate_changed"],
      [{ ...VEO, generate_audio: false }, "video_card_refreshed"],
    ] as const) {
      t.now.model = VEO;
      const id = await old();
      expect(await view(t, id)).toMatchObject({ durationSec: 8, askedSec: null, lengths: [] });
      if (model) {
        t.now.model = model;
        expect((await t.approve(id, 0)).json()).toMatchObject({ error, job: { lengths: [], version: 1 } });
        expect(t.job(id).lengths).toBeNull();
      }
      const { version } = t.job(id);
      expect((await length(t, id, version, 4)).statusCode).toBe(400);
      expect(t.job(id)).toMatchObject({ durationSec: 8, version });
      expect((await t.approve(id, version)).json()).toMatchObject({ status: "pending", durationSec: 8 });
      await t.drive(id);
    }
    expect(t.server.posts().map((p) => p.body!.duration)).toEqual([8, 8, 8]);
  });

  it("C6: a page of before reads a new card and a refusal with one; a new page reads a card of before", async () => {
    const t = await start();
    const { jobId } = await t.card({ prompt: "고래", durationSec: 5 });
    const Before = VideoJob.omit({ askedSec: true, lengths: true });
    const now = await view(t, jobId);
    const { askedSec, lengths, ...before } = now;
    expect([askedSec, lengths.length]).toEqual([5, 3]);
    expect(Before.parse(now)).toEqual(before);
    const refused = (await length(t, jobId, 3, 4)).json();
    expect(VideoJobRefusal.extend({ job: Before.optional() }).parse(refused).job).toEqual(before);
    expect(VideoJob.parse(before)).toEqual({ ...before, askedSec: null, lengths: [] });
  });
});
