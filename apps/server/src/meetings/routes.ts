import crypto from "node:crypto";
import fs from "node:fs";
import type { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  CreateMeetingRequest,
  FinishMeetingRequest,
  MEETING_CLOSED,
  MEETING_LIMITS,
  MEETING_LIVE,
  MEETING_LIVE_AT_HEADER,
  MEETING_LIVE_RESET_HEADER,
  MEETING_LIVE_SAMPLE_HEADER,
  MEETING_LIVE_SEQ_HEADER,
  MEETING_SESSION_HEADER,
  MEETING_SHA_HEADER,
  RetryMinutesRequest,
  SetMeetingAdminRequest,
  SetMeetingNameRequest,
  SetMeetingTranslationRequest,
  StartMeetingHereRequest,
  MeetingTranslationAccessQuery,
  StopMeetingRequest,
  type CreateMeetingResponse,
  type MeetingAdmin,
  type MeetingCode,
  type LiveFrameResponse,
} from "@agentlee/shared";
import type { UserStore } from "../auth/users.js";
import { requestStillAllowed, watchAccess } from "../authz/resources.js";
import { MEETING_STREAM_NUMBERS } from "../secrets/serialized.js";
import { openSse } from "../sse.js";
import { RunAccessDenied } from "../connections/access.js";
import { settingsOf } from "../conversations/store.js";
import { receive } from "../files/routes.js";
import type { DefaultsService } from "../users/defaults.js";
import { MeetingRefusal, type MeetingService } from "./service.js";
import { LIVE } from "./provisional.js";

/** Resource kind of a meeting (its conversation's id): the owner's only — never shared (확정 사항 7). */
export const MEETING_KIND = "meeting";

const STOP_CODES: Record<"upload_failed" | "mic_lost" | "user", MeetingCode> = {
  upload_failed: "meeting_upload_failed",
  mic_lost: "meeting_mic_lost",
  user: "meeting_stopped_by_user",
};

const send = (reply: FastifyReply, status: number, body: unknown) =>
  reply.code(status).header("Cache-Control", "no-store").send(body);
const refuse = (reply: FastifyReply, e: unknown, close = false) => {
  if (e instanceof MeetingRefusal) {
    if (close) reply.header("Connection", "close");
    return send(reply, e.status, { error: e.code === "not_found" ? "not_found" : e.code, ...e.extra });
  }
  throw e;
};
const header = (req: FastifyRequest, name: string) => {
  const v = req.headers[name];
  return typeof v === "string" ? v : undefined;
};

/**
 * A body read into memory, cut off at `max` bytes as it comes (`too_large` — nothing past it is kept), stopped by
 * `signal` (`stopped`: a discard meanwhile), or not finished within `ms` / broken off (`aborted`). `consumed`: the bytes
 * that came in either way (PR #293 r1: a refused body still counts against its byte rate).
 */
export function readCapped(
  src: Readable,
  max: number,
  signal: AbortSignal,
  ms: number,
): Promise<{ body: Buffer | "too_large" | "stopped" | "aborted"; consumed: number }> {
  return new Promise((resolve) => {
    const parts: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const stop = (r: Buffer | "too_large" | "stopped" | "aborted") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onStop);
      src.off("data", onData);
      src.off("end", onEnd);
      src.off("error", onAbort);
      src.off("aborted", onAbort);
      src.off("close", onClose);
      if (typeof r === "string") src.pause();
      resolve({ body: r, consumed: bytes });
    };
    const onData = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > max) return stop("too_large");
      parts.push(chunk);
    };
    const onEnd = () => stop(Buffer.concat(parts, bytes));
    const onAbort = () => stop("aborted");
    const onStop = () => stop("stopped");
    const onClose = () => {
      if (!src.readableEnded) stop("aborted");
    };
    const timer = setTimeout(() => stop("aborted"), ms);
    if (signal.aborted) return stop("stopped");
    signal.addEventListener("abort", onStop, { once: true });
    src.on("data", onData);
    src.on("end", onEnd);
    src.on("error", onAbort);
    src.on("aborted", onAbort);
    src.on("close", onClose);
  });
}

/**
 * 회의록 모드 (#273 stage ②):
 * - `GET /api/meetings` — may the caller start one now, the recorder's settings, their recording if any
 * - `POST /api/meetings` — a meeting conversation and its recording (the tab gets its session token)
 * - `POST /api/conversations/:id/meeting` — #724: the same in a conversation the caller has (it becomes the meeting's)
 * - `GET /api/meetings/:id` — its state; `GET /api/meetings/:id/transcript?since=` — the transcribed pieces
 * - `GET /api/meetings/:id/events` — the state and the whole transcript, live (stage ③)
 * - `PUT /api/meetings/:id/pieces/:seq` — one piece (the recording tab's session only)
 * - `PUT /api/meetings/:id/live` — #286: about a second of live PCM for the provisional lines (the session only)
 * - `POST /api/meetings/:id/finish` — 회의 종료 with the last piece's number (the session only)
 * - `POST /api/meetings/:id/stop` — the owner stops it (a failure the page saw, or 녹음 중단)
 * - `POST /api/meetings/:id/minutes` — 회의록 다시 만들기 after failed minutes (stage ④, the owner only)
 * - `PUT /api/meetings/:id/translation` — 실시간 번역's target from the next line on, or off (#287, the owner only)
 * - `PUT /api/meetings/:id/names` — one speaker's name, once the meeting is over (#660, the owner only)
 * - `GET`/`PUT /api/admin/meetings` — the admin's 회의록 모드 switch (off by default)
 */
export function registerMeetingRoutes(
  app: FastifyInstance,
  meetings: MeetingService,
  deps: { defaults: DefaultsService; users: UserStore; heartbeatMs?: number; recheckMs?: number },
): void {
  app.resources.register(MEETING_KIND, (id) => {
    const m = meetings.get(id);
    return m
      ? { kind: MEETING_KIND, id: m.conversationId, ownerId: m.ownerId, scope: m.conversationId }
      : undefined;
  });
  const own = (action: "read" | "write") => ({ resource: { kind: MEETING_KIND, action } });

  /**
   * The admin's switch off: every meeting API but the state (`GET /api/meetings`) and the admin's own refuses —
   * reads, pieces, 회의 종료, stop (review r1 P1-4). Turning it off stopped every meeting with work left.
   */
  const off = (reply: FastifyReply, close = false) =>
    meetings.enabled() ? undefined : refuse(reply, new MeetingRefusal("meeting_disabled", 403), close);
  /**
   * The start's judgement of the last process's meetings still to come (PR #278 replan RP1): every route that changes
   * a meeting — from making one to writing a speaker's name — answers 503 `meeting_unavailable` before it touches
   * anything. Reads stay open. Each asks it first, then the switch (`writable`): one answer whatever the route
   * (review r4 P3).
   */
  const ready = (reply: FastifyReply, close = false) =>
    meetings.bootPending() ? refuse(reply, new MeetingRefusal("meeting_unavailable", 503), close) : undefined;
  const writable = (reply: FastifyReply, close = false) => ready(reply, close) ?? off(reply, close);

  /**
   * The caller's state. Optional query (#287, PR #289 r2): the new-conversation chip's current choice (runtime, model,
   * effort, 공용으로 쓰기) — `translation` then says whether a meeting started with it could be translated (the very
   * connection that choice would use, its Haiku and its limit).
   */
  app.get<{ Querystring: Record<string, string | undefined> }>(
    "/api/meetings",
    { config: { noResource: "the caller's own state" } },
    async (req, reply) => {
      const q = MeetingTranslationAccessQuery.safeParse(req.query ?? {});
      if (!q.success) return send(reply, 400, { error: "invalid_request" });
      const settings = q.data.runtime
        ? {
            runtime: q.data.runtime,
            model: q.data.model ?? "",
            effort: q.data.effort ?? null,
            useShared: q.data.useShared === "1" || q.data.useShared === "true",
          }
        : null;
      return send(reply, 200, meetings.state(req.ctx.user!.id, settings));
    },
  );

  app.post(
    "/api/meetings",
    { config: { noResource: "creates a meeting owned by the caller" } },
    async (req, reply) => {
      if (ready(reply)) return reply;
      const body = CreateMeetingRequest.safeParse(req.body ?? {});
      if (!body.success) return send(reply, 400, { error: "invalid_request" });
      const user = deps.users.byId(req.ctx.user!.id);
      if (!user) return send(reply, 404, { error: "not_found" });
      const no = meetings.refusal(user.id);
      if (no) return send(reply, no === "meeting_unavailable" ? 503 : 403, { error: no });
      let start: Parameters<MeetingService["create"]>[1] = { settings: null, fallback: false };
      try {
        start = body.data.settings
          ? { settings: deps.defaults.change(user, null, body.data.settings), fallback: false }
          : (deps.defaults.start(user) ?? start);
      } catch (e) {
        if (e instanceof RunAccessDenied) return send(reply, 403, { error: e.code });
        throw e;
      }
      try {
        const made = meetings.create(user.id, start, {
          sourceLang: body.data.sourceLang,
          targetLang: body.data.targetLang,
          place: body.data.place,
        });
        return send(reply, 201, {
          conversation: app.conversations!.own(made.conversation.id),
          meeting: meetings.view(made.conversation.id)!,
          recorderSession: made.token,
        } satisfies CreateMeetingResponse);
      } catch (e) {
        return refuse(reply, e);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/conversations/:id/meeting",
    { config: { resource: { kind: "conversation", action: "write" } } },
    async (req, reply) => {
      if (writable(reply)) return reply;
      const body = StartMeetingHereRequest.safeParse(req.body ?? {});
      if (!body.success) return send(reply, 400, { error: "invalid_request" });
      const id = req.params.id;
      try {
        const start = { settings: settingsOf(app.conversations!.get(id)!), fallback: false };
        const made = meetings.create(req.ctx.user!.id, start, body.data, id);
        return send(reply, 201, {
          conversation: app.conversations!.own(id),
          meeting: meetings.view(id)!,
          recorderSession: made.token,
        } satisfies CreateMeetingResponse);
      } catch (e) {
        return refuse(reply, e);
      }
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/meetings/:id",
    { config: own("read") },
    async (req, reply) => off(reply) ?? send(reply, 200, meetings.view(req.params.id)),
  );

  app.get<{ Params: { id: string }; Querystring: { since?: string } }>(
    "/api/meetings/:id/transcript",
    { config: own("read") },
    async (req, reply) => {
      if (off(reply)) return reply;
      const raw = req.query.since;
      const since = raw === undefined ? undefined : Number(raw);
      if (since !== undefined && (!Number.isInteger(since) || since < 0))
        return send(reply, 400, { error: "invalid_request" });
      return send(reply, 200, meetings.transcript(req.params.id, since));
    },
  );

  /**
   * Live (stage ③, review R1·R5): every `meeting` event is the whole state at one moment — `transcript(id)` (no
   * `since`) and `view(id)` — sent when its fingerprint (a hash kept in this connection's memory only) differs from
   * the last one sent. A change committed tells the stream within 50 ms; every `recheckMs` (5 s) it reads again all
   * the same (held words' masks and counts change without a version). Before every send the reader is checked again
   * (`readableBy`): refused, the stream closes with nothing more. The meeting over: its last state, then `end`. A
   * fifth page of one meeting closes the oldest with `evicted`. The switch off, the conversation deleted, the server
   * closing, access lost: closed.
   */
  app.get<{ Params: { id: string } }>(
    "/api/meetings/:id/events",
    { config: own("read") },
    async (req, reply) => {
      if (off(reply)) return reply;
      const id = req.params.id;
      const reader = { userId: req.ctx.user!.id, conversationId: id };
      const token = req.ctx.sessionToken;
      // The request's own session still signed in as its user (review r1 P1: `readableBy` sees the account, not the
      // session — a logout or a password change is also heard by `watchAccess`; this is checked at every send too).
      const sessionOk = () => {
        const u = token ? deps.users.sessionUser(token) : undefined;
        return !!u && u.id === reader.userId && u.active;
      };
      // #286 stage 2 (Q7): a write refused (a slow page) leaves only "read again" — nothing is read, serialized or
      // queued while it lasts, no heartbeat piles up; its drain checks the reader again and sends the state then.
      const stream = openSse(reply, {
        ...(deps.heartbeatMs === undefined ? {} : { heartbeatMs: deps.heartbeatMs }),
        onDrain: () => push(),
        // #297: the snapshot's numbers are the server's (times, counters, versions, speaker numbers).
        serverNumbers: MEETING_STREAM_NUMBERS,
      });
      const stopWatching = watchAccess(app, req, () => stream.close());
      stream.onClose(stopWatching);
      if (stream.closed) return;
      let last: string | undefined;
      const push = () => {
        if (stream.closed || stream.blocked) return;
        try {
          if (!sessionOk() || !meetings.readableBy(reader)) return stream.close();
          // The provisional lines too (#286 stage 2): this stream's only — part of the fingerprint, so a change of
          // them alone is sent under the same id.
          const snap = meetings.snapshot(id, { provisional: true });
          if (!snap) return stream.close();
          const fp = crypto.createHash("sha256").update(JSON.stringify(snap)).digest("hex");
          if (fp !== last) {
            last = fp;
            stream.send("meeting", snap, snap.view.version);
          }
          // Over — and (#287, T4) no line of it still being translated here: the last translations come first.
          if (MEETING_CLOSED.has(snap.view.status) && !snap.view.translation?.active) {
            stream.send("end", {});
            stream.close();
          }
        } catch {
          // A read that failed (the database, a race with the end): closed — the page reconnects and starts over.
          stream.close();
        }
      };
      const timer = setInterval(push, deps.recheckMs ?? 5000);
      timer.unref();
      stream.onClose(() => clearInterval(timer));
      stream.onClose(
        meetings.follow(id, {
          push,
          close: (why) => {
            if (why === "evicted") stream.send("evicted", {});
            stream.close();
          },
        }),
      );
      push();
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/meetings/:id/finish",
    { config: own("write") },
    async (req, reply) => {
      if (writable(reply)) return reply;
      const body = FinishMeetingRequest.safeParse(req.body ?? {});
      if (!body.success) return send(reply, 400, { error: "invalid_request" });
      try {
        return send(
          reply,
          200,
          meetings.finish(req.params.id, header(req, MEETING_SESSION_HEADER), body.data.lastSeq),
        );
      } catch (e) {
        return refuse(reply, e);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/meetings/:id/stop",
    { config: own("write") },
    async (req, reply) => {
      if (writable(reply)) return reply;
      const body = StopMeetingRequest.safeParse(req.body ?? {});
      if (!body.success) return send(reply, 400, { error: "invalid_request" });
      return send(reply, 200, meetings.stop(req.params.id, STOP_CODES[body.data.reason]));
    },
  );

  /**
   * 회의록 다시 만들기 (stage ④, review R10): `{ attempt }` is the failed attempt the page saw — only that one starts
   * another (the worker's pass begins it); otherwise the meeting as it is (200). Done, stopped or recording: 409.
   */
  app.post<{ Params: { id: string } }>(
    "/api/meetings/:id/minutes",
    { config: own("write") },
    async (req, reply) => {
      if (writable(reply)) return reply;
      const body = RetryMinutesRequest.safeParse(req.body ?? {});
      if (!body.success) return send(reply, 400, { error: "invalid_request" });
      try {
        return send(reply, 200, meetings.retryMinutes(req.params.id, body.data.attempt));
      } catch (e) {
        return refuse(reply, e);
      }
    },
  );

  /**
   * 실시간 번역 (#287, 확정 사항 3): the target from the next line on, or off (null). The owner only, the same gates as
   * every write (the start's judgement, the switch, Origin and CSRF); recording or finishing only (409
   * `meeting_not_recording`); a target only where it can run (409 with the reason's code).
   */
  app.put<{ Params: { id: string } }>(
    "/api/meetings/:id/translation",
    { config: own("write") },
    async (req, reply) => {
      if (writable(reply)) return reply;
      const body = SetMeetingTranslationRequest.safeParse(req.body ?? {});
      if (!body.success) return send(reply, 400, { error: "invalid_request" });
      try {
        return send(reply, 200, meetings.setTranslation(req.params.id, body.data.targetLang));
      } catch (e) {
        return refuse(reply, e);
      }
    },
  );

  /**
   * #660: one speaker's name (empty: none) — the same gates as every write; 409 `meeting_names_closed` until it is over.
   * Says only that it is stored: the page reads the state and the transcript together, from a new stream.
   */
  app.put<{ Params: { id: string } }>(
    "/api/meetings/:id/names",
    { config: own("write") },
    async (req, reply) => {
      if (writable(reply)) return reply;
      const body = SetMeetingNameRequest.safeParse(req.body ?? {});
      if (!body.success) return send(reply, 400, { error: "invalid_request" });
      try {
        meetings.setName(req.params.id, body.data);
        return send(reply, 204, undefined);
      } catch (e) {
        return refuse(reply, e);
      }
    },
  );

  // The piece route reads its body itself (streamed to disk, capped while it comes): its own scope and parser.
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", (_req, payload, done) => done(null, payload));
    scope.put<{ Params: { id: string; seq: string } }>(
      "/api/meetings/:id/pieces/:seq",
      { config: own("write") },
      async (req, reply) => {
        if (writable(reply, true)) return reply;
        const id = req.params.id;
        const seq = /^\d{1,6}$/.test(req.params.seq) ? Number(req.params.seq) : NaN;
        const token = header(req, MEETING_SESSION_HEADER);
        try {
          meetings.precheck(id, token, seq);
        } catch (e) {
          return refuse(reply, e, true);
        }
        const type = String(req.headers["content-type"] ?? "")
          .split(";")[0]!
          .trim()
          .toLowerCase();
        if (type !== "application/octet-stream" && type !== "audio/webm")
          return refuse(reply, new MeetingRefusal("meeting_piece_type", 415), true);
        const declared = Number(req.headers["content-length"] ?? NaN);
        if (Number.isFinite(declared) && declared > MEETING_LIMITS.pieceBytes)
          return refuse(reply, new MeetingRefusal("meeting_piece_too_large", 413), true);
        const body = req.body as Readable | undefined;
        if (!body || typeof body.on !== "function")
          return refuse(reply, new MeetingRefusal("meeting_piece_empty", 400));
        const tmp = meetings.tempFile(id);
        if (!tmp) return refuse(reply, new MeetingRefusal("meeting_unavailable", 503), true);
        let got: Awaited<ReturnType<typeof receive>>;
        try {
          got = await receive(body, tmp, MEETING_LIMITS.pieceBytes);
        } catch {
          // The disk refused (a write or its fsync), or the folder went meanwhile (the conversation was deleted): the
          // temporary file goes either way, and the two are told apart (review r1 P2-5).
          fs.rmSync(tmp, { force: true });
          return refuse(
            reply,
            meetings.get(id)
              ? new MeetingRefusal("meeting_storage_failed", 507)
              : new MeetingRefusal("not_found", 404),
            true,
          );
        }
        if (got === "too_large" || got === "aborted") {
          fs.rmSync(tmp, { force: true });
          return refuse(
            reply,
            got === "too_large"
              ? new MeetingRefusal("meeting_piece_too_large", 413)
              : new MeetingRefusal("meeting_piece_empty", 400),
            true,
          );
        }
        try {
          const r = meetings.accept({
            conversationId: id,
            token,
            seq,
            tmp,
            bytes: got.bytes,
            sha256: got.sha256,
            declaredSha: header(req, MEETING_SHA_HEADER),
          });
          return send(reply, r.duplicate ? 200 : 201, r);
        } catch (e) {
          return refuse(reply, e);
        }
      },
    );
  });

  /**
   * #286 (P4, review Q3): one live frame — 16 kHz mono s16, its piece and first sample in headers. The same gates as a
   * piece (owner `write`, Origin and CSRF, the start's judgement, the switch, the session, the permission) plus
   * `recording` only, checked before the body and again right before it is buffered (with the request's own sign-in and
   * the owner's write access); its budgets taken before a byte is read (the bytes it consumed stay counted); the body cut off at `MEETING_LIVE.frameBytesMax` bytes as it comes (whatever was declared) and checked whole
   * (not empty, even, the declared length). Nothing of the confirmed path is touched (no piece, no `lastPieceAt`).
   */
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", (_req, payload, done) => done(null, payload));
    scope.put<{ Params: { id: string } }>(
      "/api/meetings/:id/live",
      { config: own("write") },
      async (req, reply) => {
        if (writable(reply, true)) return reply;
        const id = req.params.id;
        const token = header(req, MEETING_SESSION_HEADER);
        const num = (name: string) => {
          const v = header(req, name);
          return v !== undefined && /^\d{1,9}$/.test(v) ? Number(v) : NaN;
        };
        const frame = {
          seq: num(MEETING_LIVE_SEQ_HEADER),
          sample: num(MEETING_LIVE_SAMPLE_HEADER),
          at: /^\d{1,15}$/.test(header(req, MEETING_LIVE_AT_HEADER) ?? "")
            ? Number(header(req, MEETING_LIVE_AT_HEADER))
            : NaN,
          reset: header(req, MEETING_LIVE_RESET_HEADER) === "1",
        };
        const type = String(req.headers["content-type"] ?? "")
          .split(";")[0]!
          .trim()
          .toLowerCase();
        if (type !== "application/octet-stream")
          return refuse(reply, new MeetingRefusal("meeting_live_frame", 415), true);
        const raw = req.headers["content-length"];
        const declared = raw === undefined ? undefined : /^\d{1,12}$/.test(String(raw)) ? Number(raw) : NaN;
        if (Number.isNaN(declared)) return refuse(reply, new MeetingRefusal("meeting_live_frame", 400), true);
        let ticket: ReturnType<MeetingService["liveAdmit"]>;
        try {
          ticket = meetings.liveAdmit(id, token, frame, declared);
        } catch (e) {
          return refuse(reply, e, true);
        }
        let consumed = 0;
        try {
          const body = req.body as Readable | undefined;
          if (!body || typeof body.on !== "function")
            return refuse(reply, new MeetingRefusal("meeting_live_frame", 400), true);
          // Its body within `LIVE.bodyMs` (the budgets it holds are given back either way).
          const read = await readCapped(body, MEETING_LIVE.frameBytesMax, ticket.abort.signal, LIVE.bodyMs);
          consumed = read.consumed;
          const got = read.body;
          if (got === "too_large") return refuse(reply, new MeetingRefusal("meeting_live_frame", 413), true);
          if (got === "stopped") return refuse(reply, new MeetingRefusal("meeting_not_recording", 409), true);
          if (got === "aborted") return refuse(reply, new MeetingRefusal("meeting_live_frame", 400), true);
          if (!got.length || got.length % 2 || (declared !== undefined && declared !== got.length))
            return refuse(reply, new MeetingRefusal("meeting_live_frame", 400));
          // Right before it is buffered (PR #293 r1): the request's own sign-in and the owner's write access again — a
          // logout or a change while its body came refuses it. Synchronous from here to the buffer.
          let still: boolean;
          try {
            still = requestStillAllowed(app, req, deps.users);
          } catch {
            still = false;
          }
          if (!still) return send(reply, 403, { error: "forbidden" });
          const r = meetings.liveTake(ticket, token, frame, got);
          return send(reply, 200, { ok: true, kept: r.kept, gap: r.gap } satisfies LiveFrameResponse);
        } catch (e) {
          return refuse(reply, e);
        } finally {
          meetings.liveDone(ticket, consumed);
        }
      },
    );
  });

  const admin = { auth: "admin" as const, noResource: "admin-only server setting" };
  const stillAdmin = (req: FastifyRequest) => {
    const t = req.ctx.sessionToken;
    const u = t ? deps.users.sessionUser(t) : undefined;
    return !!u && u.id === req.ctx.user?.id && u.role === "admin" && !u.mustChangePassword;
  };
  app.get("/api/admin/meetings", { config: admin }, async (_req, reply) =>
    send(reply, 200, { enabled: meetings.enabled() } satisfies MeetingAdmin),
  );
  app.put("/api/admin/meetings", { config: admin }, async (req, reply) => {
    const r = SetMeetingAdminRequest.safeParse(req.body);
    if (!r.success) return send(reply, 400, { error: "invalid_request" });
    if (!stillAdmin(req)) return send(reply, 403, { error: "forbidden" });
    meetings.setEnabled(r.data.enabled);
    return send(reply, 200, { enabled: meetings.enabled() } satisfies MeetingAdmin);
  });
}
