import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { exportDocument, Renderer, type RenderJob, type RenderResult } from "../src/artifacts/export.js";
import { MotionVideos } from "../src/artifacts/motion-video.js";
import { fixtureComposer } from "../src/media/compose-run.js";

/** #758: a moving picture's MP4 — one at a time, one deadline, nothing left behind. The renderer and ffmpeg are stand-ins. */
const page = (name = "a") =>
  `<!doctype html><meta name="motion" content="3"><p>${name}</p><script>\nwindow.motion = (t) => {\n};\n</script>`;
const doc = (name?: string) => exportDocument("html", "t", page(name))!;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const shot = (job: RenderJob, upTo = job.frames!.to): RenderResult => {
  for (let n = job.frames!.from; n < upTo; n++) job.frames!.onFrame(n, Buffer.from("png"));
  return { ok: true, body: Buffer.from(""), type: "image/png", cut: false, next: upTo } as RenderResult;
};
function setup(
  render: (job: RenderJob, root: string) => Promise<RenderResult> | RenderResult,
  limits: ConstructorParameters<typeof MotionVideos>[0]["limits"] = {},
) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "motion-"));
  dirs.push(dataDir);
  const root = path.join(dataDir, "motion-scratch");
  const onLeft = vi.fn();
  const calls = vi.fn(async (job: RenderJob) => render(job, root));
  const videos = new MotionVideos({
    dataDir,
    renderer: { render: calls },
    composer: () => fixtureComposer(dataDir),
    limits: { retryMs: 1, ...limits },
    onLeft,
  });
  videos.sweep();
  return { videos, calls, onLeft, root, left: () => (fs.existsSync(root) ? fs.readdirSync(root) : []) };
}
/** A render that goes on until it is told to stop. */
const endless = (job: RenderJob) =>
  new Promise<RenderResult>((r) =>
    job.signal!.addEventListener("abort", () => r({ ok: false, code: "export_failed" })),
  );

describe("one at a time", () => {
  it("who asks for the same page waits for the same file, another page is refused; nothing is kept", async () => {
    let go = () => {};
    const held = new Promise<void>((r) => (go = r));
    const { videos, calls, left } = setup(async (job) => (await held, shot(job)));
    const [a, b] = [videos.make(doc(), 3), videos.make(doc(), 3)];
    expect(await videos.make(doc("b"), 3)).toEqual({ ok: false, code: "export_busy" });
    go();
    expect((await a).ok).toBe(true);
    expect(await b).toBe(await a);
    expect(calls).toHaveBeenCalledTimes(1);
    expect((await videos.make(doc(), 3)).ok).toBe(true);
    expect(calls).toHaveBeenCalledTimes(2);
    expect((await videos.make(doc("b"), 3)).ok).toBe(true);
    expect(left()).toEqual([]);
  });

  it("a share at a time, from where the last one stopped; a full queue is tried again", async () => {
    const asked: number[] = [];
    let full = 2;
    const { videos } = setup((job) => {
      if (full-- > 0) return { ok: false, code: "export_busy" };
      asked.push(job.frames!.from);
      return shot(job, Math.min(job.frames!.from + 40, job.frames!.to));
    });
    expect((await videos.make(doc(), 3)).ok).toBe(true);
    expect(asked).toEqual([0, 40, 80]);
  });
});

describe("its end", () => {
  it("the deadline, in a render or in the wait for a slot: a timeout, the folder gone, the next one made", async () => {
    let way = endless as (job: RenderJob) => Promise<RenderResult> | RenderResult;
    const { videos, left } = setup((job) => way(job), { timeoutMs: 30 });
    const late = { ok: false, code: "export_timeout" };
    expect(await videos.make(doc(), 3)).toEqual(late);
    way = () => ({ ok: false, code: "export_busy" });
    expect(await videos.make(doc(), 3)).toEqual(late);
    expect(left()).toEqual([]);
    way = (job) => shot(job);
    expect((await videos.make(doc(), 3)).ok).toBe(true);
  });

  it("the server stops: what is being made ends and is cleared before that is over; none is begun", async () => {
    const { videos, left } = setup(endless);
    const made = videos.make(doc(), 3);
    await vi.waitFor(() => expect(left()).toHaveLength(1));
    await videos.close();
    expect(left()).toEqual([]);
    expect(await made).toEqual({ ok: false, code: "export_failed" });
    expect(await videos.make(doc(), 3)).toEqual({ ok: false, code: "export_unavailable" });
  });

  it("too many bytes, of the frames or of the file; a render's own failure: said, nothing left", async () => {
    // As the renderer does: what the taker of a frame throws fails the render.
    const taken = (job: RenderJob) => {
      try {
        return shot(job);
      } catch {
        return { ok: false, code: "export_failed" } as RenderResult;
      }
    };
    for (const [render, limits, code] of [
      [taken, { maxFrameBytes: 100 }, "export_limit"],
      [taken, { maxFileBytes: 10 }, "export_limit"],
      [() => ({ ok: false, code: "export_limit" }) as RenderResult, {}, "export_limit"],
      [() => ({ ok: false, code: "export_failed" }) as RenderResult, {}, "export_failed"],
    ] as const) {
      const { videos, left } = setup(render, limits);
      expect(await videos.make(doc(), 3)).toEqual({ ok: false, code });
      expect(left()).toEqual([]);
    }
  });

  it("a folder that cannot be removed: the file is given, and the folder is tried again before the next one", async () => {
    let stuck = true;
    const { videos, onLeft, root, left } = setup((job) => {
      const r = shot(job);
      // Nothing in it can be removed from now on.
      if (stuck) fs.chmodSync(root, 0o500);
      return r;
    });
    expect((await videos.make(doc(), 3)).ok).toBe(true);
    expect(left()).toHaveLength(1);
    expect(onLeft).not.toHaveBeenCalled();
    // Still stuck when the next one starts: said in the log.
    await videos.make(doc(), 3);
    expect(onLeft).toHaveBeenCalledTimes(1);
    // Free again: gone with the next one, and nothing more is said.
    fs.chmodSync(root, 0o700);
    stuck = false;
    expect((await videos.make(doc(), 3)).ok).toBe(true);
    expect(left()).toEqual([]);
    expect(onLeft).toHaveBeenCalledTimes(1);
  });
});

describe("a render through the worker account (the launcher and its browser are a stand-in)", () => {
  /** Speaks the DevTools pipe on its stdin and stdout; answers `frames` of them, then no more. */
  const standIn = (frames: number) => `
    let buf = "", n = 0;
    const say = (v) => process.stdout.write(JSON.stringify(v) + "\\0");
    const answers = {
      "Target.createTarget": { targetId: "t1" },
      "Target.attachToTarget": { sessionId: "s1" },
      "Page.navigate": { frameId: "f", loaderId: "L" },
      "Page.getFrameTree": { frameTree: { frame: { id: "f", loaderId: "L" } } },
      "Page.captureScreenshot": { data: "cG5n" },
    };
    process.stdin.on("data", (d) => {
      buf += d;
      for (let i; (i = buf.indexOf("\\0")) !== -1; buf = buf.slice(i + 1)) {
        const m = JSON.parse(buf.slice(0, i));
        const draws = m.params.expression?.includes("window.motion(");
        if (draws && n++ === ${frames}) { process.stderr.write("held"); continue; }
        say({ id: m.id, result: draws ? { result: { type: "number", value: 1 } } : (answers[m.method] ?? {}) });
        if (m.method === "Page.navigate") say({ method: "Page.loadEventFired", sessionId: "s1", params: { timestamp: 1 } });
        if (m.method === "Browser.close") setTimeout(() => process.exit(0), 5);
      }
    });
    process.stdin.on("error", () => {});
    setInterval(() => {}, 1000);`;
  const account = { account: { user: "worker", launcher: "/nonexistent/launcher" }, uid: 777 };

  function rendererOf(frames: number) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "motion-"));
    dirs.push(dataDir);
    const order: string[] = [];
    let child: ChildProcess | undefined;
    const held = vi.fn();
    const renderer = new Renderer({
      browser: undefined,
      account: {
        verified: () => account,
        dataDir,
        spawn: () => {
          order.push("run");
          child = spawn(process.execPath, ["-e", standIn(frames)], { stdio: ["pipe", "pipe", "pipe"] });
          child.stderr!.on("data", held);
          child.once("exit", () => order.push("gone"));
          return child;
        },
        reap: (_a, _id, onExit) => {
          order.push("reap");
          child!.once("exit", () => onExit(0));
          child!.kill("SIGKILL");
        },
        clean: () => void order.push("clean"),
      },
    });
    const got: number[] = [];
    const job = (signal?: AbortSignal): RenderJob => ({
      format: "png",
      doc: doc(),
      scripts: true,
      frames: { from: 0, to: 5, budgetMs: 10_000, onFrame: (n) => void got.push(n) },
      ...(signal ? { signal } : {}),
    });
    return { renderer, order, held, got, job };
  }

  it("gives every frame; told to stop, its browser is reaped and gone before the answer", async () => {
    const all = rendererOf(99);
    expect(await all.renderer.render(all.job())).toMatchObject({ ok: true, next: 5 });
    expect(all.got).toEqual([0, 1, 2, 3, 4]);
    expect(all.order).toEqual(["run", "gone", "clean"]);
    await all.renderer.close();

    // (The last moment, which is in no frame, and two of them.)
    const some = rendererOf(3);
    const stop = new AbortController();
    const r = some.renderer.render(some.job(stop.signal));
    await vi.waitFor(() => expect(some.held).toHaveBeenCalled(), { timeout: 5000 });
    stop.abort();
    expect((await r).ok).toBe(false);
    expect(some.got).toEqual([0, 1]);
    expect(some.order).toEqual(["run", "reap", "gone", "clean"]);
    await some.renderer.close();
  });
});
