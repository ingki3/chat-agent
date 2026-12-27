import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  AUDIO_LIMITS,
  DICTATION_LIMITS,
  type DictationAccess,
  type DictationCode,
  type DictationResult,
} from "@agentlee/shared";
import type { UserStore } from "../auth/users.js";
import { requestStillAllowed } from "../authz/resources.js";
import { logEvent, type EventLogger } from "../logging.js";
import { readWavPcm } from "../meetings/pcm.js";
import { filterAnswer, frameFeatures, speechInput } from "../meetings/provisional.js";
import { readCapped } from "../meetings/routes.js";
import { isWebm } from "../meetings/service.js";
import { removeTree } from "../python/service.js";
import { scrubJoined, scrubKnown } from "../secrets/known.js";
import type { AudioState } from "./packages.js";
import { workFolders, type AudioRunner, type Segment } from "./runner.js";
import { freeBytes, makeAudioWorkdir } from "./service.js";

/**
 * Speech into the composer (#477): one request, one answer. The recording is read into memory, decoded and
 * transcribed on this Mac by the runner of `audio_transcribe` — called directly, so the OpenRouter fallback
 * (`AudioTranscriber`) is never reached — in a working folder that is gone before the answer goes. Nothing is stored:
 * no job, no row, no word in the log.
 *
 * - One at a time on the whole server, no queue (`dictation_busy`) — a slot of its own, apart from the meetings' and
 *   `audio_transcribe`'s. The slot is free again only once the program returned and the folder was removed.
 * - One stop signal (the deadline, the server stopping, the page gone); the first reason is the answer's.
 */
class Refusal extends Error {
  constructor(readonly code: DictationCode) {
    super(code);
  }
}

const STATUS: Record<DictationCode, number> = {
  dictation_not_allowed: 403,
  dictation_unavailable: 503,
  dictation_busy: 409,
  dictation_too_large: 413,
  dictation_type: 415,
  dictation_too_long: 413,
  dictation_cancelled: 400,
  // Never 502/504 (Cloudflare puts a page of its own there) nor 408 (a browser sends the request again by itself).
  dictation_timeout: 500,
  dictation_failed: 500,
};

/** Every 20 ms frame under this: nobody spoke — the model is not started (the level a meeting's unit counts as heard). */
const HEARD_DB = -65;

/**
 * The words of the model's answer; "" when nothing was said. Only a text of nothing but known invented phrases, over
 * sound the speech check finds no speech in, is dropped. So a "감사합니다" really said, but too quietly or briefly for that
 * check (under 0.3 s of speech), goes too: it cannot be told from an invented one. A text in another script stays.
 */
export function dictatedText(pcm: Buffer, segments: readonly Segment[]): string {
  if (filterAnswer(segments, null).filtered && !speechInput(pcm)) return "";
  // A known secret across two segments first, then the text as it goes.
  const parts = scrubJoined(segments.map((s) => s.text));
  return scrubKnown(parts.join(" ").replace(/\s+/g, " ").trim(), { tail: false });
}

export type DictationOptions = {
  dataDir: string;
  runner: AudioRunner;
  state: () => AudioState;
  allowed: (userId: string) => boolean;
  log?: EventLogger | undefined;
  /** Tests: free space, the deadline, a removal that fails. */
  freeBytes?: ((dataDir: string) => number) | undefined;
  deadlineMs?: number | undefined;
  remove?: ((dir: string) => boolean) | undefined;
};

export class Dictation {
  /** The one request being worked on: ends once its folder is gone. */
  private current: Promise<void> | undefined;
  private readonly stop = new AbortController();

  constructor(private readonly o: DictationOptions) {}

  /** The caller may use it (the transcription skill's permission and server switch), read now. */
  allowed(userId: string): boolean {
    return this.o.allowed(userId);
  }

  available(userId: string): boolean {
    return this.allowed(userId) && this.o.state().state === "available";
  }

  /** The server stops: nothing new, the request under way stopped, its folder removed. */
  async close(): Promise<void> {
    this.stop.abort();
    await this.current;
  }

  /**
   * The words of the recording `body` for this user, or a `Refusal`. Until the slot is taken nothing is awaited and the
   * body is not read. `gone`: the page's request, watched to the end.
   */
  async take(userId: string, body: Readable, gone: FastifyReply["raw"]): Promise<string> {
    if (!this.o.allowed(userId)) throw new Refusal("dictation_not_allowed");
    const ready = this.o.state();
    if (ready.state !== "available" || this.stop.signal.aborted) throw new Refusal("dictation_unavailable");
    if ((this.o.freeBytes ?? freeBytes)(this.o.dataDir) < AUDIO_LIMITS.minFreeBytes)
      throw new Refusal("dictation_unavailable");
    if (this.current) throw new Refusal("dictation_busy");
    let done!: () => void;
    this.current = new Promise<void>((r) => (done = r));

    const stop = new AbortController();
    let why: DictationCode | undefined;
    const halt = (code: DictationCode) => {
      why ??= code;
      stop.abort();
    };
    const check = () => {
      if (why) throw new Refusal(why);
    };
    const onGone = () => halt("dictation_cancelled");
    const onShutdown = () => halt("dictation_unavailable");
    const deadline = setTimeout(
      () => halt("dictation_timeout"),
      this.o.deadlineMs ?? DICTATION_LIMITS.serverMs,
    );
    gone.once("close", onGone);
    if (gone.destroyed) onGone();
    this.stop.signal.addEventListener("abort", onShutdown, { once: true });
    let workdir: string | undefined;
    try {
      const got = await readCapped(
        body,
        DICTATION_LIMITS.bodyBytes,
        stop.signal,
        DICTATION_LIMITS.serverMs * 2, // never first: the signal carries the one deadline
      );
      check();
      if (got.body === "too_large") throw new Refusal("dictation_too_large");
      if (typeof got.body === "string") throw new Refusal("dictation_cancelled");
      if (!isWebm(got.body)) throw new Refusal("dictation_type");
      workdir = makeAudioWorkdir(this.o.dataDir);
      const input = path.join(workFolders(workdir).in, "input.webm");
      await fs.promises.writeFile(input, got.body, { flag: "wx", mode: 0o600 });
      check();
      return await this.words(userId, { env: ready.env, workdir }, input, stop.signal, check);
    } catch (e) {
      // A step that failed because it was stopped answers with why; anything unexpected is a plain failure.
      check();
      throw e instanceof Refusal ? e : new Refusal("dictation_failed");
    } finally {
      clearTimeout(deadline);
      gone.off("close", onGone);
      this.stop.signal.removeEventListener("abort", onShutdown);
      // The program has returned: its process group is gone. The folder goes, then the slot is free.
      if (workdir && !(this.o.remove ?? removeTree)(workdir))
        logEvent(this.o.log, "warn", "dictation.cleanup_failed", { userId });
      this.current = undefined;
      done();
    }
  }

  private async words(
    userId: string,
    job: { env: Extract<AudioState, { state: "available" }>["env"]; workdir: string },
    input: string,
    signal: AbortSignal,
    check: () => void,
  ): Promise<string> {
    const { runner } = this.o;
    const wav = await runner.convert({ ...job, input, maxSeconds: DICTATION_LIMITS.convertSeconds }, signal);
    check();
    if (!wav.ok) throw new Refusal("dictation_failed");
    if (wav.seconds > DICTATION_LIMITS.decodedSeconds) throw new Refusal("dictation_too_long");
    const pcm = readWavPcm(wav.wav);
    if (!pcm) throw new Refusal("dictation_failed");
    if (frameFeatures(pcm).every((f) => f.db < HEARD_DB)) return "";
    if (!this.o.allowed(userId)) throw new Refusal("dictation_not_allowed");
    const said = await runner.transcribe(
      { ...job, wav: wav.wav, language: "ko", threshold: AUDIO_LIMITS.threshold.default },
      signal,
    );
    check();
    if (!said.ok) throw new Refusal("dictation_failed");
    return dictatedText(pcm, said.segments);
  }
}

/**
 * - `GET /api/dictation` — may the caller use it on this server now (the microphone button).
 * - `POST /api/dictation` — a WebM recording as the body; its words as the answer.
 */
export function registerDictationRoutes(app: FastifyInstance, dictation: Dictation, users: UserStore): void {
  const send = (reply: FastifyReply, status: number, body: unknown) =>
    reply.code(status).header("Cache-Control", "no-store").send(body);

  app.get("/api/dictation", { config: { noResource: "the caller's own permission" } }, async (req, reply) =>
    send(reply, 200, { available: dictation.available(req.ctx.user!.id) } satisfies DictationAccess),
  );

  /** Signed in as the same user still, asked after the folder is gone and right before the answer. */
  const signedIn = (req: FastifyRequest) => {
    try {
      return requestStillAllowed(app, req, users);
    } catch {
      return false;
    }
  };

  // The route reads its body itself, only once it has the slot: its own scope and parser.
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", (_req, payload, done) => done(null, payload));
    scope.post(
      "/api/dictation",
      { config: { noResource: "the caller's own recording, never stored" } },
      async (req, reply) => {
        const userId = req.ctx.user!.id;
        const at = Date.now();
        let text = "";
        let code: DictationCode | undefined;
        const body = req.body as Readable | undefined;
        try {
          if (typeof body?.on !== "function") throw new Refusal("dictation_type");
          text = await dictation.take(userId, body, reply.raw);
          if (!dictation.allowed(userId)) throw new Refusal("dictation_not_allowed");
        } catch (e) {
          code = e instanceof Refusal ? e.code : "dictation_failed";
        }
        logEvent(req.log, "info", "dictation.finished", {
          userId,
          dictationCode: code ?? "dictation_ok",
          durationMs: Date.now() - at,
        });
        // Part of the body may still be coming (over the size, stopped): the connection does not go on after it.
        if (body?.readableDidRead && !body.readableEnded) reply.header("Connection", "close");
        if (!signedIn(req)) return send(reply, 401, { error: "unauthenticated" });
        if (code) return send(reply, STATUS[code], { error: code });
        return send(reply, 200, { text } satisfies DictationResult);
      },
    );
  });
}
