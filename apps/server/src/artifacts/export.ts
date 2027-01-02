import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ARTIFACT_EXPORT_FORMATS,
  ARTIFACT_EXPORTS,
  MOTION_LIMITS,
  type ArtifactExportFormat,
  type ArtifactKind,
} from "@agentlee/shared";
import { EgressService, type EgressOptions } from "../isolation/egress.js";
import { snapshot } from "../isolation/sandbox.js";
import { z } from "zod";
import { REAP_RETRIES } from "../python/runner.js";
import {
  reapWorker,
  workerLauncherRun,
  LAUNCHER_MAX_SEC,
  type VerifiedWorker,
  type WorkerAccount,
} from "../workers/account.js";
import { makeWorkerJobDir, removeWorkerJob, type WorkerSpawn } from "../workers/run.js";
import {
  browserArgs,
  CdpError,
  CdpPipe,
  killLiveRenders,
  makeRenderDir,
  reapAfterWatchdog,
  releaseRenderDir,
  renderReaped,
  sandboxedLauncher,
  signalRender,
  trackRender,
  WATCHDOG_EXIT,
  WATCHDOG_MAX_SEC,
  type RenderDir,
  type Launched,
  type Launcher,
} from "./browser.js";
import { CDN_ALLOW_LIST, serveVersion, type Served } from "./serve.js";
import { scrubKnown } from "../secrets/known.js";
import { fitTables, maybeDeck } from "./deck-fit.js";
import { drawDiagrams, KnownText } from "./diagrams.js";

/**
 * PNG and PDF export of artifacts (#51, PRD FR-6.4; docs/decisions/isolation.md "아티팩트 내보내기 (#51)").
 *
 * Every export is one fresh headless browser process (`browser.ts`) that knows nothing of the app: a new, empty
 * profile folder (no cookies, no storage, no session), an environment of two variables, and a document handed
 * over the debugging pipe — the browser never opens the app's origin. The document is the same as the served
 * original (`serveVersion`; but for a markdown page's diagrams, `exportDocument`), with the same CSP headers (opaque
 * origin, `connect-src 'none'`, scripts by hash and the exact CDN URLs). Around it, three independent network layers:
 *  1. request interception in the browser: the document's own fake URL once, the exact `CDN_ALLOW_LIST` URLs,
 *     nothing else (this also catches the one thing CSP does not stop — the document navigating itself);
 *  2. every connection goes to an egress proxy that allows CONNECT to the CDN host on 443 only (and, being the
 *     #42 proxy, never to loopback, private, link-local or metadata addresses);
 *  3. the macOS process sandbox: the process can reach only that proxy's loopback port.
 * A refused navigation still puts the browser's empty error page in the document's place, and `about:blank`, a `blob:`
 * page or going back ask for nothing at all: the capture is given out only if the page is still the document (#216).
 * Time, memory (RSS of the render's group — one `--single-process` browser, no fork) and reply size are limited;
 * past a limit the process group is killed. The same-uid browser runs under a watchdog outside the server
 * (`browser.ts` `WATCHDOG_PL`, #170): when the server dies — however it dies — the browser is killed and its folder
 * removed.
 *
 * Under the worker account (#122, `workers/account.ts`) — once its render self-check passed — the browser is not
 * started by the server at all: the server asks the root-owned launcher (`sudo -u <account> … run render <job>
 * <timeout> <proxy port>`), which starts the root-owned copy of the same browser with the same switches and the same
 * profile rules, as a **different uid**, and relays the debugging pipe over its stdin/stdout. Chrome's own sandbox
 * stays off (`--no-sandbox`: macOS does not nest seatbelt profiles) — the boundary is the seatbelt profile plus the
 * other uid, which a renderer exploit would also have to cross to read a runtime's start-up environment. The render
 * folder is a job folder under `worker-scratch/`; the launcher watches time and memory and the server stops a
 * render by asking the launcher to `reap` it (it cannot signal another uid).
 */

export const EXPORT_FORMATS = ARTIFACT_EXPORT_FORMATS;
export type ExportFormat = ArtifactExportFormat;

/** Outcome codes of an export (logged as `exportCode`, answered as `{ error }`). */
export const EXPORT_CODES = [
  "export_ok",
  "export_unavailable",
  "export_busy",
  "export_timeout",
  "export_limit",
  "export_failed",
] as const;
export type ExportCode = (typeof EXPORT_CODES)[number];

export const exportFormats = (kind: ArtifactKind): readonly ExportFormat[] => ARTIFACT_EXPORTS[kind];

/**
 * The document a version is exported from: the served original (same body, same CSP) — for markdown the page the
 * server renders (#172: headings, lists, tables, code and math, no script), for code its text in a `<pre>`.
 * `report`: a 깊이 조사 report, in its frame (#386). The one difference (#183): a markdown page's finished mermaid
 * blocks are marked here, and the renderer puts pictures (`data:` images) in place of those it could draw, with their
 * style. The CSP is the served one all the same.
 */
export function exportDocument(
  kind: ArtifactKind,
  title: string,
  content: string,
  report = false,
): Served | undefined {
  return serveVersion(kind, title, content, { report, diagrams: true });
}

/** The fake address the document is delivered at (`.invalid` never resolves; nothing is fetched from it). */
export const DOCUMENT_URL = "https://artifact.invalid/";
/** Host names the renderer's egress proxy allows (CONNECT, port 443): the hosts of `CDN_ALLOW_LIST`. */
export const RENDER_EGRESS_HOSTS = [...new Set(CDN_ALLOW_LIST.map((c) => new URL(c.url).hostname))];

export const RENDER_LIMITS = {
  /** Whole render: start, load, scripts, capture. */
  timeoutMs: 20_000,
  /** Resident memory of the browser process (checked every 250 ms). */
  maxRssBytes: 768 * 1024 * 1024,
  /** One memory sample may take this long; past it the memory counts as unmeasurable (stop, fail closed). */
  sampleTimeoutMs: 2000,
  /** One DevTools reply (the base64 PNG/PDF). */
  maxReplyBytes: 48 * 1024 * 1024,
  /** The file itself. */
  maxFileBytes: 32 * 1024 * 1024,
  /** Renders at once, and how many more may wait for a slot (beyond that → `export_busy`). */
  concurrent: 2,
  queue: 4,
  /** Time scripts of an HTML artifact get after load (chart animations). */
  settleMs: 1200,
  /** PNG: CSS width and the cap on the captured height. */
  width: 800,
  maxHeight: 6000,
  /** The diagrams of a document (#183): all of their drawing, and the characters of their SVGs together. */
  drawMs: 8000,
  maxDrawnChars: 4_000_000,
};

/** Frames of a moving picture (#758): `motion(n / fps)` asked for each of `from`…`to`, in order, and photographed. */
export type FramesJob = {
  from: number;
  to: number;
  /** After this long the render stops and gives its slot back; the answer's `next` says where. */
  budgetMs: number;
  onFrame: (n: number, png: Buffer) => void;
};
export type RenderJob = {
  format: ExportFormat;
  doc: Served;
  scripts: boolean;
  frames?: FramesJob;
  /** Ends the wait for a slot, or the render (`export_failed`); its own clean-up is over when `render` answers. */
  signal?: AbortSignal;
};
export type RenderResult =
  /** `cut`: a picture that ends at `maxHeight`, with more of the document below it (#706). */
  | { ok: true; body: Buffer; type: string; cut?: boolean; next?: number | undefined }
  | { ok: false; code: Exclude<ExportCode, "export_ok"> };

/** Tests only: switch one network layer off to check the others alone, and look inside after the load. */
export type RenderTestHooks = {
  /** Default true: send the document's CSP headers. */
  csp?: boolean;
  /** Default true: browser request interception. */
  intercept?: boolean;
  /** Default true: the `--proxy-server` switch. */
  proxy?: boolean;
  /** Changes the browser switches (e.g. drop the WebRTC policy to show the kernel stops UDP by itself). */
  args?: (args: string[]) => string[];
  /** More URLs interception lets through (redirect tests). */
  allowUrls?: string[];
  /** Called after load with a DevTools `send` bound to the page (e.g. to read cookies). */
  afterLoad?: (send: (method: string, params?: Record<string, unknown>) => Promise<unknown>) => Promise<void>;
  /** What the browser was started with. */
  launched?: (spec: { args: string[]; env: Record<string, string>; workDir: string }) => void;
  /** Requests refused by interception (counted, not logged). */
  blocked?: (url: string) => void;
  probe?: () => Promise<{ pid: number; rss: number }[]>;
  /** Every event of the page's session (e.g. a `Runtime.bindingCalled` the test asked for). */
  events?: (method: string, params: Record<string, unknown>) => void;
  /** The clock of the drawing's deadline (#183). */
  now?: () => number;
};

export type RendererOptions = {
  /** The browser executable (`findBrowser`); undefined = export unavailable. */
  browser: string | undefined;
  launcher?: Launcher;
  /** Egress proxy options besides the allow-list (tests: name resolution and upstream connect). */
  egress?: Omit<EgressOptions, "allow">;
  limits?: Partial<typeof RENDER_LIMITS>;
  /** Parent of the per-render folders (default: the OS temp folder). */
  tmpDir?: string;
  test?: RenderTestHooks;
  /** The worker account (#122): renders run through its launcher while `verified()` gives one. */
  account?: AccountRendering;
  /** The diagram bundle (#183, `diagramBundle`); none: diagrams stay code. */
  diagrams?: () => string | undefined;
};

export type AccountRendering = {
  verified: () => VerifiedWorker | undefined;
  dataDir: string;
  /** Called on each same-uid render (the app logs the first). */
  onFallback?: () => void;
  /** Tests only: replace the spawn of sudo, the reap and the clean of a job. */
  spawn?: WorkerSpawn;
  reap?: (account: WorkerAccount, jobId: string, onExit: (code: number | null) => void) => void;
  clean?: (account: WorkerAccount, jobId: string) => void;
};

/** One render through the worker account: who, and (the self-check) a look at the job before it is removed. */
export type RenderVia = {
  worker: VerifiedWorker;
  onJob?: ((jobId: string) => void) | undefined;
  /** The self-check's shutdown: the render is stopped (reaped) and fails. */
  signal?: AbortSignal | undefined;
};

const defaultWorkerSpawn: WorkerSpawn = (command, args) =>
  spawn(command, args, { env: {}, stdio: ["pipe", "pipe", "pipe"], detached: true });

/**
 * Shapes of the replies and events the renderer uses. The browser is untrusted (it runs the artifact in its own
 * process): a reply that does not match fails the render (`export_failed`) — nothing is used unchecked.
 */
const TargetCreated = z.object({ targetId: z.string().min(1).max(200) });
const Attached = z.object({ sessionId: z.string().min(1).max(200) });
const Data = z.object({ data: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/) });
const Size = z.number().finite().nonnegative();
const Metrics = z.object({ cssContentSize: z.object({ width: Size, height: Size }) });
/** A document's id: `Page.navigate` gives the one it opened, `Page.getFrameTree` the one the page shows (#216). */
const LoaderId = z.string().min(1).max(200);
// A document that could not be opened leaves an error page with the id of that navigation: the ids agree, so what
// says so is refused by itself — `errorText` with the navigation, `unreachableUrl` on the page.
const Navigated = z.object({ loaderId: LoaderId, errorText: z.undefined().optional() });
const FrameTree = z.object({
  frameTree: z.object({ frame: z.object({ loaderId: LoaderId, unreachableUrl: z.undefined().optional() }) }),
});
/** What `fitTables` says; an error in the page has no such value, or says so beside one. */
const Fitted = z.object({
  result: z.object({ value: z.enum(["ok", "tall"]) }),
  exceptionDetails: z.undefined().optional(),
});
/** One frame drawn; an error in the page (or no `motion`) says so beside it. */
const Drawn = z.object({
  result: z.object({ value: z.literal(1) }),
  exceptionDetails: z.undefined().optional(),
});
/** Before a moving picture's own scripts: none of its clocks runs, so a frame is what `motion(t)` made it. */
const FREEZE = `(() => {
  const no = () => 0;
  window.requestAnimationFrame = no; window.setTimeout = no; window.setInterval = no;
  performance.now = no; Date.now = no;
  let s = 1; Math.random = () => (s = (s * 16807) % 2147483647) / 2147483647;
})()`;
const RequestPaused = z.object({
  requestId: z.string().min(1).max(200),
  request: z.object({ url: z.string().max(1_000_000) }),
  resourceType: z.string().max(100).optional(),
});

export class BadReplyError extends Error {
  constructor() {
    super("bad devtools reply");
  }
}
function reply<T>(schema: z.ZodType<T>, v: unknown): T {
  const r = schema.safeParse(v);
  if (!r.success) throw new BadReplyError();
  return r.data;
}

type Session = {
  send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
};

/** Renderers not yet closed: `closeRenderers` shuts them all (server exit and signals, the tests' `afterAll`). */
const openRenderers = new Set<Renderer>();

/**
 * Shutdown (#170): every renderer stops taking renders first — queued ones are turned away, one waiting for its proxy
 * or about to start its browser starts none — and only then is every live render group SIGKILLed and its folder
 * removed. Synchronous (safe in an `exit` hook).
 */
export function closeRenderers(): number {
  for (const r of [...openRenderers]) r.shutdown();
  return killLiveRenders();
}

export class Renderer {
  private active = 0;
  private closed = false;
  private readonly queue: (() => void)[] = [];
  private readonly limits: typeof RENDER_LIMITS;
  private readonly egress: EgressService;
  private readonly launcher: Launcher;

  constructor(private readonly o: RendererOptions) {
    this.limits = { ...RENDER_LIMITS, ...o.limits };
    this.egress = new EgressService({ ...o.egress, allow: RENDER_EGRESS_HOSTS });
    this.launcher = o.launcher ?? sandboxedLauncher;
    openRenderers.add(this);
  }

  /**
   * No more renders: queued ones end now (`export_unavailable`), and any render that has not started its browser yet
   * never does. Running ones are killed by the caller (`closeRenderers` → `killLiveRenders`).
   */
  shutdown() {
    this.closed = true;
    openRenderers.delete(this);
    // Each waiter is let go as if it got a slot (its `finally` frees one), and sees `closed`.
    for (const next of this.queue.splice(0)) {
      this.active++;
      next();
    }
  }

  get available(): boolean {
    return !!this.o.browser || !!this.o.account?.verified();
  }

  close(): Promise<void> {
    this.shutdown();
    return this.egress.close();
  }

  /**
   * One render. Through the worker account when `via` names one (the self-check) or the account's render check has
   * passed (`account.verified()`); otherwise the same-uid sandbox with `browser`.
   */
  async render(job: RenderJob, via?: RenderVia): Promise<RenderResult> {
    const worker = via?.worker ?? this.o.account?.verified();
    if (this.closed || (!worker && !this.o.browser)) return { ok: false, code: "export_unavailable" };
    if (!worker) this.o.account?.onFallback?.();
    // #292: a file is not text, so the response scrub never sees it — the document gets the same check here, as it is
    // asked for (before any wait: a value may leave the registry meanwhile). Nothing to mask: the job as it came.
    const body = scrubKnown(job.doc.body, { tail: false });
    if (body !== job.doc.body) job = { ...job, doc: { ...job.doc, body } };
    // #183: the drawn diagrams are checked against what is known now, too.
    const bundle = job.doc.diagrams ? this.o.diagrams?.() : undefined;
    const drawing = bundle === undefined ? undefined : { bundle, known: new KnownText() };
    if (this.active >= this.limits.concurrent) {
      // A few wait for a free slot (each render is short); beyond that the caller is told to come back.
      if (this.queue.length >= this.limits.queue) return { ok: false, code: "export_busy" };
      if (!(await this.slot(job.signal))) return { ok: false, code: "export_failed" };
    } else this.active++;
    try {
      if (this.closed) return { ok: false, code: "export_unavailable" };
      return await this.run(
        this.o.browser,
        job,
        worker ? { worker, onJob: via?.onJob, signal: via?.signal } : undefined,
        drawing,
      );
    } finally {
      // Hand the slot straight to the next waiter (it never counted itself), or free it.
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }

  /** Waits for a slot: false when `signal` ended the wait first (then none was taken). */
  private slot(signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const give = () => {
        signal?.removeEventListener("abort", leave);
        resolve(true);
      };
      const leave = () => {
        const i = this.queue.indexOf(give);
        if (i === -1) return;
        this.queue.splice(i, 1);
        resolve(false);
      };
      this.queue.push(give);
      if (signal?.aborted) leave();
      else signal?.addEventListener("abort", leave, { once: true });
    });
  }

  /** The browser through the worker launcher: its stdin/stdout are the debugging pipe (the launcher relays). */
  private launchAsAccount(account: WorkerAccount, jobId: string, proxyPort: number): Launched {
    // The launcher's own limit is a backstop a little past ours (the server stops a render first, by reap).
    const timeoutSec = Math.min(LAUNCHER_MAX_SEC.render, Math.ceil(this.limits.timeoutMs / 1000) + 5);
    const { command, args } = workerLauncherRun(account, "render", jobId, timeoutSec, proxyPort);
    const child = (this.o.account?.spawn ?? defaultWorkerSpawn)(command, args);
    // The launcher's own messages: read (never let a full pipe block it), not kept.
    child.stderr?.resume();
    return { child, input: child.stdin!, output: child.stdout! };
  }

  private async run(
    browser: string | undefined,
    job: RenderJob,
    via?: RenderVia,
    drawing?: { bundle: string; known: KnownText },
  ): Promise<RenderResult> {
    const t = this.o.test ?? {};
    const L = this.limits;
    let proxy;
    try {
      proxy = await this.egress.endpoint();
    } catch {
      return { ok: false, code: "export_unavailable" };
    }
    if (this.closed) return { ok: false, code: "export_unavailable" };
    // A fresh, empty profile per render: no cookies, storage or cache of anyone, removed afterwards. Under the
    // account: a job folder of the worker scratch (the launcher finds it by the job id alone).
    const worker = via?.worker;
    const dataDir = this.o.account?.dataDir;
    let made: { jobId: string; dir: string } | undefined;
    let workDir: string;
    let render: RenderDir | undefined;
    try {
      if (worker) {
        if (!dataDir) return { ok: false, code: "export_unavailable" };
        made = makeWorkerJobDir(dataDir);
        workDir = made.dir;
      } else {
        // The folder and its lock file beside it, both new (#170).
        render = makeRenderDir(this.o.tmpDir ?? os.tmpdir());
        workDir = render.workDir;
      }
    } catch {
      return { ok: false, code: "export_unavailable" };
    }
    const removeWorkDir = () => {
      if (made && worker && dataDir) {
        try {
          via?.onJob?.(made.jobId);
        } catch {
          // the self-check's look never decides the clean-up
        }
        removeWorkerJob(worker.account, dataDir, made.jobId, this.o.account?.clean);
      } else if (render) releaseRenderDir(render); // kept while its reap goes on, or for good if never confirmed (#215)
    };
    // From here on, the folder (and the server's lock descriptor) go in exactly one place: this `finally` (#170).
    try {
      const home = path.join(workDir, "home");
      const tmp = path.join(workDir, "tmp");
      const profile = path.join(workDir, "profile");
      try {
        for (const d of [home, tmp, profile]) fs.mkdirSync(d, { mode: 0o700 });
      } catch {
        return { ok: false, code: "export_unavailable" }; // e.g. a full disk: nothing started, nothing kept
      }
      const env = { HOME: home, TMPDIR: tmp };
      const base = browserArgs(profile, t.proxy === false ? undefined : proxy.url);
      const args = t.args ? t.args(base) : base;
      t.launched?.({ args, env, workDir });

      let launched;
      // Shut down while the folder was being made: no browser starts after `closeRenderers`.
      if (this.closed) return { ok: false, code: "export_unavailable" };
      try {
        launched =
          worker && made
            ? this.launchAsAccount(worker.account, made.jobId, proxy.port)
            : this.launcher({
                browser: browser!,
                args,
                env,
                workDir,
                lockFd: render!.lockFd,
                proxyPort: proxy.port,
                // The watchdog's own cap (#170): a backstop a little past ours, enforced outside this process.
                deadlineSec: Math.min(WATCHDOG_MAX_SEC, Math.ceil(L.timeoutMs / 1000) + 10),
              });
      } catch {
        return { ok: false, code: "export_unavailable" };
      }
      const { child, input, output } = launched;
      const pid = child.pid;
      // Same uid: the watchdog's group (the browser is in it, #170) is ours to kill on shutdown (`killLiveRenders`)
      // until the watchdog has exited. It reports its **own** end (`WATCHDOG_EXIT`): done or stopped (it killed and
      // reaped the browser), not started, exec failed — nothing left. Any other end (a signal: the watchdog itself was
      // interrupted) may leave the browser behind: the watchdog is already reaped then, so its group id is not ours to
      // signal any more — the server reaps the render's own processes by pid (`reapAfterWatchdog`, #215) unless a reap
      // is already going. The group itself is signalled at most once per render, and only while the watchdog lives
      // (`signalRender`: its limits here, or `killLiveRenders`); that signal starts the same reap (#215: a browser forked
      // as it landed survives it). A render being reaped stays tracked after the watchdog's exit until its reap is over,
      // so shutdown takes it over. The folder goes in this render's `finally` (`releaseRenderDir`), after the reap.
      if (!worker && pid) {
        const untrack = trackRender(pid, render!, { argv: child.spawnargs, browser: browser! });
        child.once("exit", (code) => {
          const X = WATCHDOG_EXIT;
          const clean =
            code === X.done || code === X.stopped || code === X.notStarted || code === X.execFailed;
          // Already reaped: its pid (the group id) is no longer ours — the reap by pid only, no group signal.
          if (!clean) reapAfterWatchdog(pid);
          untrack();
        });
      }
      let killed: "timeout" | "memory" | "monitor" | "protocol" | undefined;
      let exited = false;
      let exitCode: number | null = null;
      const exit = new Promise<void>((resolve) => {
        child.once("exit", (code) => {
          exited = true;
          exitCode = code;
          resolve();
        });
        child.once("error", () => {
          exited = true;
          resolve();
        });
      });
      // Under the account the server cannot signal the browser (another uid): the launcher's reap kills the
      // recorded, verified process (retried while it could not verify, python_run's rule), and our ends of the pipes
      // close so nothing waits on them.
      const reapOnce = (left: number) => {
        if (!worker || !made) return;
        const jobId = made.jobId;
        (this.o.account?.reap ?? reapWorker)(worker.account, jobId, (code) => {
          if (code !== 0 && left > 0 && !exited) setTimeout(() => reapOnce(left - 1), 500).unref();
        });
      };
      const kill = (why: NonNullable<typeof killed>) => {
        if (exited) return;
        if (worker) {
          if (killed) return;
          killed = why;
          reapOnce(REAP_RETRIES);
          input.destroy();
          output.destroy();
          return;
        }
        killed ??= why;
        signalRender(pid!);
      };
      const cdp = new CdpPipe(input, output, L.maxReplyBytes);
      const timer = setTimeout(() => {
        kill("timeout");
        cdp.close(new CdpError("closed"));
      }, L.timeoutMs);
      // The self-check's shutdown (account mode): stop the render now; it fails.
      const onAbort = () => {
        kill("protocol");
        cdp.close(new CdpError("closed"));
      };
      const signals = [via?.signal, job.signal];
      for (const x of signals)
        if (x?.aborted) onAbort();
        else x?.addEventListener("abort", onAbort, { once: true });
      // Shut down between the spawn and here (`closeRenderers` found nothing of this render to kill yet): kill it now.
      if (this.closed) onAbort();
      // Memory of the render's group (the one browser process plus its watchdog, #170); not measurable while it runs →
      // stop (fail closed). Under the account the launcher watches it (every 250 ms, exit 125 over the limit): the
      // server's pid is sudo's.
      let sampling = false;
      const monitor = setInterval(() => {
        if (worker || sampling || exited || !pid) return;
        sampling = true;
        (t.probe ?? (() => snapshot(pid, L.sampleTimeoutMs, true)))()
          .then((procs) => {
            if (!procs.length) {
              if (!exited) kill("monitor");
            } else if (procs.reduce((n, p) => n + p.rss, 0) * 1024 > L.maxRssBytes) kill("memory");
          })
          .catch(() => kill("monitor"))
          .finally(() => (sampling = false));
      }, 250);
      child.once("exit", () => cdp.close(new CdpError("closed")));
      // A browser that breaks the protocol (malformed or oversized messages — possibly a compromised renderer) is
      // not asked to close: it is killed at once.
      cdp.onClose((e) => {
        if (e.code !== "closed") kill("protocol");
      });

      let result: RenderResult;
      try {
        if (drawing)
          job = {
            ...job,
            doc: await drawDiagrams(cdp, job.doc, { ...drawing, ...L, now: t.now, blocked: t.blocked }),
          };
        const { body, cut, next } = await this.drive(cdp, job);
        result =
          body.length > L.maxFileBytes
            ? { ok: false, code: "export_limit" }
            : { ok: true, body, type: job.format === "png" ? "image/png" : "application/pdf", cut, next };
      } catch (e) {
        result = {
          ok: false,
          code: e instanceof CdpError && e.code === "too_large" ? "export_limit" : "export_failed",
        };
      }
      // The launcher's own limits (account mode): 124 its wall clock, 125 its memory watch. Its pipes may close a
      // moment before its exit is seen: a failed render waits briefly for the exit code.
      if (worker && !killed && !result.ok && !exited)
        await Promise.race([exit, new Promise((r) => setTimeout(r, 1000).unref())]);
      if (worker && !killed && exited) {
        if (exitCode === 124) killed = "timeout";
        else if (exitCode === 125) killed = "memory";
      }
      if (killed === "timeout") result = { ok: false, code: "export_timeout" };
      else if (killed === "protocol")
        result = { ok: false, code: cdp.error?.code === "too_large" ? "export_limit" : "export_failed" };
      else if (killed) result = { ok: false, code: "export_limit" };
      clearTimeout(timer);
      for (const x of signals) x?.removeEventListener("abort", onAbort);
      clearInterval(monitor);
      // A failed render (bad reply, protocol error, limit) is killed outright; a good one is closed politely, then
      // made sure of: the whole process group goes either way.
      if (!result.ok) kill("protocol");
      if (!exited) {
        void cdp.send("Browser.close");
        const hard = setTimeout(() => kill("monitor"), 2000);
        await exit;
        clearTimeout(hard);
      }
      cdp.close(new CdpError("closed"));
      return result;
    } finally {
      // Same uid: once a signalled render's reap is over (#215) — its processes confirmed gone, or given up on.
      if (render) await renderReaped(render);
      removeWorkDir();
    }
  }

  /** Draws and photographs frames until `to` or the budget; where it stopped. */
  private async shoot(s: Session, f: FramesJob): Promise<number> {
    const draw = async (n: number) => {
      const expression = `Promise.resolve(window.motion(${n / MOTION_LIMITS.fps})).then(() => 1)`;
      reply(Drawn, await s.send("Runtime.evaluate", { expression, awaitPromise: true }));
    };
    // The last moment is in no frame, and is where the page rests: an error there is a failure too.
    await draw(f.to);
    const t0 = performance.now();
    let n = f.from;
    for (; n < f.to && (n === f.from || performance.now() - t0 < f.budgetMs); n++) {
      await draw(n);
      const { data } = reply(Data, await s.send("Page.captureScreenshot", { format: "png" }));
      f.onFrame(n, Buffer.from(data, "base64"));
    }
    return n;
  }

  /** Opens the document in a new page and captures it. */
  private async drive(cdp: CdpPipe, job: RenderJob): Promise<{ body: Buffer; cut: boolean; next?: number }> {
    const t = this.o.test ?? {};
    const L = this.limits;
    const { targetId } = reply(TargetCreated, await cdp.send("Target.createTarget", { url: "about:blank" }));
    const { sessionId } = reply(
      Attached,
      await cdp.send("Target.attachToTarget", { targetId, flatten: true }),
    );
    const s: Session = { send: (m, p) => cdp.send(m, p ?? {}, sessionId) };
    const offEvents = t.events
      ? cdp.on((m) => {
          if (m.sessionId === sessionId && m.method) t.events!(m.method, m.params ?? {});
        })
      : undefined;

    // Layer 1: every request of the page stops here. The document is delivered once; exact CDN URLs go on (to the
    // proxy); anything else — the app, loopback, the home network, other hosts, the document navigating itself —
    // fails without leaving the browser.
    let delivered = false;
    const cdn = new Set([...CDN_ALLOW_LIST.map((c) => c.url), ...(t.allowUrls ?? [])]);
    const off = cdp.on((m) => {
      if (m.method !== "Fetch.requestPaused" || m.sessionId !== sessionId) return;
      // Throws on a malformed event: the pipe then closes and the render fails (CdpPipe.dispatch).
      const p = RequestPaused.parse(m.params);
      const url = p.request.url;
      if (url === DOCUMENT_URL && !delivered && p.resourceType === "Document") {
        delivered = true;
        const headers = [
          { name: "Content-Type", value: job.doc.type },
          { name: "X-Content-Type-Options", value: "nosniff" },
          ...(t.csp === false
            ? []
            : job.doc.csp.map((value) => ({ name: "Content-Security-Policy", value }))),
        ];
        void s.send("Fetch.fulfillRequest", {
          requestId: p.requestId,
          responseCode: 200,
          responseHeaders: headers,
          body: Buffer.from(job.doc.body, "utf8").toString("base64"),
        });
      } else if (cdn.has(url) || t.intercept === false) {
        void s.send("Fetch.continueRequest", { requestId: p.requestId });
      } else {
        t.blocked?.(url);
        void s.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" });
      }
    });
    try {
      await s.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
      await s.send("Page.enable");
      await s.send("Emulation.setEmulatedMedia", {
        media: job.format === "pdf" ? "print" : "screen",
        features: [{ name: "prefers-color-scheme", value: "light" }],
      });
      await s.send("Emulation.setDeviceMetricsOverride", {
        width: L.width,
        // Small: the capture takes the content's own height (the layout grows to fit it).
        height: 100,
        deviceScaleFactor: job.format === "png" ? 2 : 1,
        mobile: false,
      });
      if (!job.scripts) await s.send("Emulation.setScriptExecutionDisabled", { value: true });
      if (job.frames) {
        const { width, height } = MOTION_LIMITS;
        const size = { width, height, deviceScaleFactor: 1, mobile: false };
        await s.send("Emulation.setDeviceMetricsOverride", size);
        await s.send("Page.addScriptToEvaluateOnNewDocument", { source: FREEZE });
      }
      // Both at once: if the browser goes away during the navigation, both reject and both are handled here.
      // The reply is checked as it comes: a bad one fails the render without waiting for a load that may never be.
      const [, { loaderId }] = await Promise.all([
        cdp.wait("Page.loadEventFired", sessionId),
        s.send("Page.navigate", { url: DOCUMENT_URL }).then((r) => reply(Navigated, r)),
      ]);
      // #216: what was captured is the document only if the page still is it — asked after the capture, so a page that
      // changed at any time before it is caught without counting on the order of the browser's events.
      const captured = async (data: string) => {
        const { frame } = reply(FrameTree, await s.send("Page.getFrameTree")).frameTree;
        if (frame.loaderId !== loaderId) throw new Error("the page is not the document");
        return Buffer.from(data, "base64");
      };
      await s.send("Runtime.evaluate", {
        expression: "document.fonts.ready.then(() => 1)",
        awaitPromise: true,
      });
      if (job.frames) {
        const next = await this.shoot(s, job.frames);
        return { body: await captured(""), cut: false, next };
      }
      if (job.scripts) await new Promise((r) => setTimeout(r, L.settleMs));
      // A cell that would be cut, or a slide the tables pushed out of the picture: no file, never one that lacks it silently.
      if (job.scripts && maybeDeck(job.doc.body)) {
        const r = reply(Fitted, await s.send("Runtime.evaluate", { expression: fitTables(L.maxHeight) }));
        if (r.result.value === "tall") throw new CdpError("too_large");
      }
      await t.afterLoad?.((m, p) => s.send(m, p));
      if (job.format === "pdf") {
        const { data } = reply(
          Data,
          await s.send("Page.printToPDF", {
            printBackground: true,
            preferCSSPageSize: true,
            paperWidth: 8.27,
            paperHeight: 11.69,
            marginTop: 0.4,
            marginBottom: 0.4,
            marginLeft: 0.4,
            marginRight: 0.4,
          }),
        );
        return { body: await captured(data), cut: false };
      }
      const metrics = reply(Metrics, await s.send("Page.getLayoutMetrics"));
      const width = Math.min(Math.ceil(metrics.cssContentSize.width), L.width * 2);
      const full = Math.ceil(metrics.cssContentSize.height);
      const height = Math.min(full, L.maxHeight);
      const { data } = reply(
        Data,
        await s.send("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width: Math.max(width, 1), height: Math.max(height, 1), scale: 1 },
        }),
      );
      return { body: await captured(data), cut: full > height };
    } finally {
      off();
      offEvents?.();
    }
  }
}
