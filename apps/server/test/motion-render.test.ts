// @module-tag browser
// Every test here carries the tag `browser` (#377): in CI they run in the tagged shard, which installs the Chrome
// Headless Shell (the other shards filter the tag out; loading this file needs no browser).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { findBrowser, sandboxedLauncher, unsandboxedLauncher } from "../src/artifacts/browser.js";
import { exportDocument, Renderer, type FramesJob, type RendererOptions } from "../src/artifacts/export.js";
import { MotionVideos } from "../src/artifacts/motion-video.js";
import { fixtureComposer } from "../src/media/compose-run.js";

/** #758: the frames of a moving picture from the real browser, and its end when told to stop. Synthetic pictures only. */
const BROWSER = findBrowser();
// Defined in every CI shard, so that the one with the browser runs it.
if (process.env.CI) it("CI has the headless shell", () => expect(BROWSER).toBeDefined());

const picture = (draw: string, more = "") =>
  `<!doctype html><meta name="motion" content="3"><style>html,body{margin:0}svg{display:block}</style><svg width="1280" height="720"><rect id="b" x="100" y="300" height="80" fill="#c40"/><text id="n" x="100" y="200" font-size="80"></text></svg>${more}<script>
window.motion = (t) => {
  ${draw}
};
</script>`;
const BAR =
  'b.setAttribute("width", 300 * t); n.textContent = [t.toFixed(3), Date.now(), performance.now(), Math.random() < 1].join();';
const doc = (html = picture(BAR)) => exportDocument("html", "t", html)!;

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "motion-render-")));
const renderers: Renderer[] = [];
/** The process groups of the browsers started. */
const groups: number[] = [];
/** Hosts anything asked the renderer's proxy for. */
const asked: string[] = [];
const make = (o: RendererOptions["limits"] = {}) => {
  const tmpDir = fs.mkdtempSync(path.join(home, "r-"));
  const launch = process.platform === "darwin" ? sandboxedLauncher : unsandboxedLauncher;
  const r = new Renderer({
    browser: BROWSER,
    tmpDir,
    launcher: (s) => {
      const l = launch(s);
      groups.push(l.child.pid!);
      return l;
    },
    limits: { timeoutMs: 60_000, sampleTimeoutMs: 15_000, ...o },
    egress: { lookup: async (host) => (asked.push(host), []) },
  });
  renderers.push(r);
  const videos = (timeoutMs: number) =>
    new MotionVideos({
      dataDir: tmpDir,
      renderer: r,
      composer: () => fixtureComposer(tmpDir),
      limits: { timeoutMs },
    });
  /** Folders of renders and pictures, and browsers: what is there now. */
  const left = () => [
    fs.readdirSync(tmpDir).filter((n) => n !== "motion-scratch"),
    fs.existsSync(path.join(tmpDir, "motion-scratch"))
      ? fs.readdirSync(path.join(tmpDir, "motion-scratch"))
      : [],
    groups.filter((g) => {
      try {
        process.kill(-g, 0);
        return true;
      } catch {
        return false;
      }
    }),
  ];
  return { r, videos, left };
};
afterAll(async () => {
  for (const r of renderers) await r.close();
  fs.rmSync(home, { recursive: true, force: true });
});
const NOTHING = [[], [], []];
const late = { ok: false, code: "export_timeout" };

describe.skipIf(!BROWSER)("frames (real headless shell)", { timeout: 90_000 }, () => {
  const shoot = async (r: Renderer, job: Partial<FramesJob>, html?: string) => {
    const got = new Map<number, Buffer>();
    const frames = {
      from: 0,
      to: 4,
      budgetMs: 60_000,
      onFrame: (n: number, b: Buffer) => void got.set(n, b),
    };
    const res = await r.render({
      format: "png",
      doc: doc(html),
      scripts: true,
      frames: { ...frames, ...job },
    });
    return { res, got };
  };

  it("1280×720, its clocks stopped; the same frames in one go and a share at a time; no request leaves", async () => {
    const { r, left } = make();
    const html = picture(BAR, '<img src="http://127.0.0.1:9/a.png"><script>fetch("/api/me")</script>');
    const all = await shoot(r, {}, html);
    expect(all.res).toMatchObject({ ok: true, next: 4 });
    expect([...all.got.keys()]).toEqual([0, 1, 2, 3]);
    const png = all.got.get(0)!;
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1280, 720]);
    expect(all.got.get(1)).not.toEqual(png);
    // No time at all: one frame, and where to go on from.
    const one = await shoot(r, { budgetMs: 0 }, html);
    expect(one.res).toMatchObject({ ok: true, next: 1 });
    const rest = await shoot(r, { from: 1 }, html);
    expect(new Map([...one.got, ...rest.got])).toEqual(all.got);
    expect(asked).toEqual([]);
    expect(left()).toEqual(NOTHING);
  });

  it("the picture of it (PNG) is its last screen, without the bar", async () => {
    const png = async (html: string) => {
      const x = await make().r.render({ format: "png", doc: doc(html), scripts: true });
      if (!x.ok) throw new Error(x.code);
      return x.body;
    };
    const still = '<rect x="100" y="300" height="80" width="900" fill="#c40"/>';
    const plain = `<!doctype html><style>html,body{margin:0}svg{display:block}</style><svg width="1280" height="720">${still}</svg>`;
    expect(await png(picture('b.setAttribute("width", 300 * t)'))).toEqual(await png(plain));
  });

  it("an error in the last moment alone, which is in no frame: a failure", async () => {
    const { r, left } = make();
    const html = picture(BAR + " if (t === 3) throw new Error('x');");
    expect((await shoot(r, { from: 88, to: 90 }, html)).res).toEqual({ ok: false, code: "export_failed" });
    const fine = await shoot(r, { from: 88, to: 90 });
    expect([fine.res, [...fine.got.keys()]]).toMatchObject([{ ok: true, next: 90 }, [88, 89]]);
    expect(left()).toEqual(NOTHING);
  });

  it("no function there, or one that throws: a failure at once", async () => {
    const { r, left } = make();
    for (const html of [
      picture("throw new Error('x');"),
      picture(BAR).replace("window.motion", "/*\nwindow.motion").replace("</script>", "*/</script>"),
    ])
      expect((await shoot(r, {}, html)).res).toEqual({ ok: false, code: "export_failed" });
    expect(left()).toEqual(NOTHING);
  });
});

describe.skipIf(!BROWSER)("the deadline (real headless shell)", { timeout: 90_000 }, () => {
  it("while frames are drawn, a PDF is made; at the deadline the browser and both folders are gone", async () => {
    const { r, videos, left } = make();
    const made = videos(6000).make(doc(picture("for (const e = performance.now(); ; ) void e;")), 3);
    const pdf = await r.render({ format: "pdf", doc: doc("<!doctype html><p>1</p>"), scripts: true });
    expect(pdf.ok).toBe(true);
    expect(await made).toEqual(late);
    expect(left()).toEqual(NOTHING);
  });

  it("in the wait for a slot: out of the line, and the next in line has its turn", async () => {
    const { r, videos, left } = make({ concurrent: 1 });
    const first = r.render({
      format: "png",
      doc: doc(),
      scripts: true,
      frames: { from: 0, to: 1e6, budgetMs: 0, onFrame: () => {} },
    });
    const v = videos(50);
    const waits = v.make(doc(), 3);
    const next = r.render({ format: "pdf", doc: doc("<!doctype html><p>1</p>"), scripts: true });
    expect(await waits).toEqual(late);
    expect((await first).ok).toBe(true);
    expect((await next).ok).toBe(true);
    expect((r as unknown as { active: number; queue: unknown[] }).active).toBe(0);
    expect(left()).toEqual(NOTHING);
  });
});
