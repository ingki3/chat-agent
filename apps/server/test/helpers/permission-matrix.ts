import crypto from "node:crypto";
import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import { CSRF_HEADER, DEFAULT_MEDIA_SETTINGS } from "@agentlee/shared";
import { hashPassword } from "../../src/auth/passwords.js";
import type { UserRow } from "../../src/auth/users.js";

/**
 * Permission matrix (#10): resource kind × user × action → expected status.
 * Every route declared with `config.resource` in the real app must have a row in `APP_MATRIX`, and every row is
 * executed against the real app (permissions.test.ts), so a resource route cannot ship without its 403/404 table.
 */
export type Who = "owner" | "shared" | "admin" | "stranger" | "anon";
type Member = Exclude<Who, "anon">;

/** Four accounts: owner and shared are members, admin is the admin, stranger is an unrelated member. */
export type Family = {
  app: FastifyInstance;
  users: Record<Member, UserRow>;
  cookies: Record<Member, string>;
};

export type Fixture = string | { id: string; params?: Record<string, string> };

export type MatrixRow = {
  /** `${METHOD} ${route pattern}` exactly as registered, e.g. "GET /api/conversations/:id". */
  route: string;
  /** Status per caller for a resource owned by `owner` and shared (read) with `shared`. */
  expect: Record<Who, number>;
  /**
   * Creates a fresh resource owned by `f.users.owner` and shared with `f.users.shared`; returns its id
   * (and values for other path params, e.g. `{ id, params: { messageId } }`).
   * Called once per row, and once more for every caller whose write succeeds (`runMatrix`). The rest share the row's
   * one: a request refused by the resource check never reaches the handler, and a handler that refuses, or a GET,
   * must leave the resource, its owner and its shares as they were — check that when adding a row.
   */
  fixture: (f: Family) => Fixture | Promise<Fixture>;
  /** Request body for non-GET routes. */
  body?: unknown;
  /**
   * Error codes to check as well, where the status alone could come from a later check (e.g. a policy 403 after the
   * resource check): a missing ownership check must still fail the row.
   */
  errors?: Partial<Record<Who, string>>;
};

/** Standard expectations. */
export const READ: MatrixRow["expect"] = { owner: 200, shared: 200, admin: 403, stranger: 403, anon: 401 };
export const OWNER_ONLY: MatrixRow["expect"] = {
  owner: 200,
  shared: 403,
  admin: 403,
  stranger: 403,
  anon: 401,
};
export const USAGE: MatrixRow["expect"] = { owner: 200, shared: 403, admin: 200, stranger: 403, anon: 401 };

/** A live share (#29) of `owner`'s conversation (or one artifact of it) with `shared` — through the store directly. */
export function shareWithShared(
  f: Family,
  conversationId: string,
  item: { kind: "conversation" | "artifact"; id: string } = { kind: "conversation", id: conversationId },
) {
  return f.app.sharing!.store.create({
    ownerId: f.users.owner.id,
    itemKind: item.kind,
    itemId: item.id,
    conversationId,
    target: { audience: "users", userIds: [f.users.shared.id] },
    mode: "live",
    boundaryMessageId: null,
    snapshot: [],
  });
}

/** A conversation of `owner`, shared live with `shared` (#29), with one user and one assistant message. */
function conversation(f: Family) {
  const store = f.app.conversations!;
  const c = store.create(f.users.owner.id);
  const user = store.append(c.id, { role: "user", parts: [{ type: "text", text: "질문" }] });
  const reply = store.append(c.id, { role: "assistant", parts: [{ type: "text", text: "답" }] });
  shareWithShared(f, c.id);
  return { id: c.id, params: { userMessageId: user.id, assistantMessageId: reply.id } };
}
/** A conversation of `owner` whose answer cites one verified web source (the reference export, #26). */
function withReferences(f: Family) {
  const fx = conversation(f);
  f.app.conversations!.append(fx.id, {
    role: "assistant",
    parts: [
      { type: "text", text: "수출이 늘었어요 [1]." },
      {
        type: "citation_note",
        citations: [
          {
            n: 1,
            status: "verified",
            sourceId: "matrix-source",
            title: "출처 제목",
            site: "출처 사이트",
            url: "https://matrix.example/page",
            publishedAt: "2026-11-10",
            quote: "수출이 늘었다",
          },
        ],
        missing: [],
        markers: [{ n: 1, start: 9, end: 12 }],
      },
    ],
  });
  return fx.id;
}
const withMessage = (key: "userMessageId" | "assistantMessageId") => (f: Family) => {
  const fx = conversation(f);
  return { id: fx.id, params: { messageId: fx.params[key] } };
};

/**
 * Rows for the real app's resource routes. Add one with each new resource route (#22, #27, ...).
 * Fixtures share with the "shared" caller (#29, a live share): reads of what the projection holds are 200 for them,
 * every write 403. `NOT_SHARED`: the fixture's resource is outside their projection (e.g. an unsent file).
 */
const NOT_SHARED = (e: MatrixRow["expect"]): MatrixRow["expect"] => ({ ...e, shared: 403 });
/** A finished run of `owner` (the real app has no runtime in tests, so it fails at once — events stay), shared. */
function run(f: Family) {
  return runIn(f).run.id;
}
function runIn(f: Family) {
  const c = f.app.conversations!.create(f.users.owner.id);
  shareWithShared(f, c.id);
  const r = f.app.runs!.begin({
    conversationId: c.id,
    userId: f.users.owner.id,
    prepare: () => ({
      user: f.app.conversations!.append(c.id, { role: "user", parts: [{ type: "text", text: "q" }] }),
      assistant: f.app.conversations!.append(c.id, { role: "assistant", parts: [], status: "pending" }),
    }),
  });
  return { conversationId: c.id, run: r.run };
}

/** An inbox entry of `owner` (#34). */
const notification = (f: Family) => f.app.notifications!.publish(f.users.owner.id, { kind: "test" })!;
/** A push device of `owner`, registered from one of owner's sessions (#34). */
const pushDevice = (f: Family) => {
  const token = f.app.users!.createSession(f.users.owner.id);
  return f.app.notifications!.subscribe(f.users.owner.id, token, {
    endpoint: `https://fcm.googleapis.com/fcm/send/matrix-${Math.random().toString(36).slice(2)}`,
    keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) },
    label: "matrix",
    sessionTag: f.app.notifications!.sessionTag(token),
  });
};

/** A personal Claude API key connection of `owner` (#17). */
const connection = (f: Family) =>
  f.app.connections!.store.create({
    runtime: "claude-code",
    authType: "api_key",
    scope: "personal",
    owner: f.users.owner,
    createdBy: f.users.owner.id,
    secret: `sk-ant-matrix${"x".repeat(24)}`,
  }).id;

/**
 * An HTML artifact (two versions) in a shared conversation of `owner`, made by a run of that conversation (so it is
 * linked to the run's reply, and in the live share's projection).
 */
function artifact(f: Family) {
  const { conversationId, run: r } = runIn(f);
  const scope = { userId: f.users.owner.id, conversationId, runId: r.id };
  const store = f.app.artifacts!;
  const { artifact: a } = store.create(scope, { kind: "html", title: "표", content: "<p>v1</p>" });
  store.update(scope, a.id, { content: "<p>v2</p>" });
  return { id: a.id, params: { version: "1" } };
}

/** A public link (#204) of `owner`'s shared artifact. */
function publicLink(f: Family) {
  const { id } = artifact(f);
  return f.app.publicLinks!.create({ ownerId: f.users.owner.id, artifactId: id, version: 1, days: 7 }).row.id;
}

/** An artifact of `owner` shared with no one (#29). */
function unsharedArtifact(f: Family) {
  const c = f.app.conversations!.create(f.users.owner.id);
  const scope = { userId: f.users.owner.id, conversationId: c.id, runId: crypto.randomUUID() };
  return f.app.artifacts!.create(scope, { kind: "html", title: "표", content: "<p>v1</p>" }).artifact.id;
}

/**
 * An uploaded (unsent) text file in a shared conversation of `owner` (#22), stored the way an upload stores it. Unsent:
 * in no message, so in no projection (#29) — the shared caller is refused.
 */
async function uploaded(f: Family) {
  const c = f.app.conversations!.create(f.users.owner.id);
  shareWithShared(f, c.id);
  const tmp = f.app.files!.tempFile();
  fs.writeFileSync(tmp, "matrix file");
  const row = await f.app.files!.add({
    userId: f.users.owner.id,
    conversationId: c.id,
    uploadId: crypto.randomUUID(),
    name: "메모.txt",
    kind: "txt",
    bytes: 11,
    sha256: crypto.createHash("sha256").update("matrix file").digest("hex"),
    tmp,
  });
  return row.id;
}

/** A text file sent with a message of a shared conversation (#22, #29): in the live share's projection. */
async function sentFile(f: Family) {
  const id = await uploaded(f);
  const file = f.app.files!.get(id)!;
  const m = f.app.conversations!.append(file.conversationId, {
    role: "user",
    parts: [{ type: "text", text: "파일" }, ...f.app.files!.refs(file.conversationId, [id])],
  });
  f.app.files!.attach(file.conversationId, m.id, [id]);
  return id;
}

/** A share of `owner` with `shared` (#29); `revoked`: turned off. */
function share(revoked = false) {
  return (f: Family) => {
    const c = conversation(f);
    const s = f.app.sharing!.store.ofItem("conversation", c.id)[0]!;
    if (revoked) f.app.sharing!.store.revoke(s.id);
    return s.id;
  };
}

/**
 * A 깊이 조사 job (#211) of `owner`'s conversation shared with `shared` — its card message in the projection. Ended
 * (cancelled), so the owner's actions answer 409 past the resource check and the event stream closes at once.
 */
function researchJob(f: Family) {
  const fx = conversation(f);
  const id = crypto.randomUUID();
  const card = f.app.conversations!.append(fx.id, {
    role: "assistant",
    parts: [{ type: "research", jobId: id }],
  });
  const store = f.app.research!.store;
  store.create({
    id,
    conversationId: fx.id,
    ownerId: f.users.owner.id,
    messageId: card.id,
    question: "질문",
    fileIds: [],
    backend: "claude",
  });
  store.update(id, { status: "cancelled", endedAt: Date.now() });
  return id;
}

/**
 * A video card (#238 stage 3) of `owner`'s conversation shared with `shared` — dismissed, so the owner's dismiss is
 * refused by its state (video_job_changed) and its stream closes at once. The card is the owner's only: a shared
 * viewer gets 403 like everyone else.
 */
function videoJob(f: Family) {
  const fx = conversation(f);
  const jobs = f.app.media!.video;
  const id = jobs.createCard({
    conversationId: fx.id,
    ownerId: f.users.owner.id,
    messageId: fx.params.assistantMessageId,
    runId: "run-matrix",
    model: "fixture/video-one",
    prompt: "노을",
    durationSec: 8,
    resolution: "720p",
    estimateMicros: 480_000,
    settingsRevision: "initial",
    keyMark: "env",
  });
  jobs.dismiss(id, f.users.owner.id, 0);
  return id;
}

/**
 * A composition (#238 stage 4) of `owner`'s conversation shared with `shared` — ended (failed), with a subtitle, so
 * its stream closes at once and its track reads. The job is the owner's only, like a video card.
 */
function composeJob(f: Family) {
  const fx = conversation(f);
  return f.app.media!.compose.recordEnded({
    conversationId: fx.id,
    ownerId: f.users.owner.id,
    messageId: fx.params.assistantMessageId,
    timeline: {
      clips: [{ fileId: "matrix-file", durationSec: 2 }],
      subtitles: [{ startSec: 0, endSec: 1, text: "자막" }],
    },
  });
}

/** A live share (#29) of `owner`'s schedule-result conversation (#56) with `shared` — "새 결과 알림 받기" (#52). */
function scheduleShare(f: Family) {
  const store = f.app.conversations!;
  const c = store.create(f.users.owner.id, { title: "아침 브리핑", kind: "schedule" });
  store.append(c.id, { role: "assistant", parts: [{ type: "text", text: "결과" }] });
  return shareWithShared(f, c.id).id;
}

/** A meeting (#273) of `owner` whose recording is over — the owner's only, never shared (확정 사항 7). */
const meeting = (f: Family) => {
  // Off by default, and off it refuses every meeting route for everyone: on here, so the owner reaches the handler.
  f.app.meetings!.setEnabled(true);
  return f.app.meetings!.recordStopped(f.users.owner.id);
};
/** #724: `owner`'s conversation shared with `shared` — a meeting may be started in it by `owner` alone, once unshared. */
const meetingHere = (f: Family) => {
  f.app.meetings!.setEnabled(true);
  return conversation(f);
};
const meetingPiece = (f: Family) => ({ id: meeting(f), params: { seq: "1" } });
/** Stage ④: a meeting of `owner` whose minutes failed (회의록 다시 만들기 starts another attempt). */
const failedMeeting = (f: Family) => {
  f.app.meetings!.setEnabled(true);
  return f.app.meetings!.recordStopped(f.users.owner.id, "failed");
};

export const APP_MATRIX: MatrixRow[] = [
  // 회의록 모드 (#273): the owner's only. A piece and 회의 종료 also need the recording tab's session (the matrix
  // sends none): the owner passes the resource check and is refused by that.
  { route: "GET /api/meetings/:id", expect: OWNER_ONLY, fixture: meeting },
  { route: "GET /api/meetings/:id/transcript", expect: OWNER_ONLY, fixture: meeting },
  // Stage ③'s live stream: the fixture's recording is over, so the owner's stream ends at once (its state, `end`).
  { route: "GET /api/meetings/:id/events", expect: OWNER_ONLY, fixture: meeting },
  { route: "POST /api/meetings/:id/stop", expect: OWNER_ONLY, fixture: meeting },
  // #724: a meeting started in a conversation — its owner only; the fixture's is shared, so the owner is refused by that
  // (where the tests have no transcription, by its absence).
  {
    route: "POST /api/conversations/:id/meeting",
    expect: { ...OWNER_ONLY, owner: 503 },
    fixture: meetingHere,
    errors: {
      owner: "meeting_unavailable",
      shared: "forbidden",
      admin: "forbidden",
      stranger: "forbidden",
    },
  },
  // Stage ④: 회의록 다시 만들기 — the owner only (the failed attempt the page saw: 0).
  {
    route: "POST /api/meetings/:id/minutes",
    expect: OWNER_ONLY,
    fixture: failedMeeting,
    body: { attempt: 0 },
  },
  // 실시간 번역 (#287): the target — the owner only; the fixture's recording is over, so the owner is refused by that.
  {
    route: "PUT /api/meetings/:id/translation",
    expect: { ...OWNER_ONLY, owner: 409 },
    fixture: meeting,
    body: { targetLang: null },
    errors: {
      owner: "meeting_not_recording",
      shared: "forbidden",
      admin: "forbidden",
      stranger: "forbidden",
    },
  },
  // #660: a speaker's name — the owner only; the fixture's transcript has no speaker, so the owner is refused by that.
  {
    route: "PUT /api/meetings/:id/names",
    expect: { ...OWNER_ONLY, owner: 400 },
    fixture: meeting,
    body: { speaker: 0, name: "홍길동", version: 0 },
    errors: {
      owner: "meeting_name_invalid",
      shared: "forbidden",
      admin: "forbidden",
      stranger: "forbidden",
    },
  },
  {
    route: "POST /api/meetings/:id/finish",
    expect: { ...OWNER_ONLY, owner: 403 },
    fixture: meeting,
    body: { lastSeq: 0 },
    errors: {
      owner: "meeting_session_mismatch",
      shared: "forbidden",
      admin: "forbidden",
      stranger: "forbidden",
    },
  },
  {
    route: "PUT /api/meetings/:id/pieces/:seq",
    expect: { ...OWNER_ONLY, owner: 403 },
    fixture: meetingPiece,
    errors: {
      owner: "meeting_session_mismatch",
      shared: "forbidden",
      admin: "forbidden",
      stranger: "forbidden",
    },
  },
  // #286 a live frame: the owner passes the resource check and is refused by its own checks (the matrix sends JSON).
  {
    route: "PUT /api/meetings/:id/live",
    expect: { ...OWNER_ONLY, owner: 415 },
    fixture: meeting,
    errors: {
      owner: "meeting_live_frame",
      shared: "forbidden",
      admin: "forbidden",
      stranger: "forbidden",
    },
  },
  // Uploads (#22): the uploader only. The matrix sends a JSON body, so the owner's upload reaches the handler and
  // is refused there (400: not `application/octet-stream`); real uploads are in files.test.ts.
  {
    route: "POST /api/conversations/:id/files",
    expect: { ...OWNER_ONLY, owner: 400 },
    fixture: conversation,
  },
  // Zips (#372): the same write check as an upload — a shared viewer gets 403 and no file; real zips in zip.test.ts.
  {
    route: "POST /api/conversations/:id/zips",
    expect: { ...OWNER_ONLY, owner: 400 },
    fixture: conversation,
  },
  // Big uploads (#376): the same write check at every step — the start (the matrix's JSON body is not a start: 400),
  // a piece (not `application/octet-stream`: 400), the finish (no such upload: 404); real ones in big-upload.test.ts.
  {
    route: "POST /api/conversations/:id/uploads",
    expect: { ...OWNER_ONLY, owner: 400 },
    fixture: conversation,
  },
  {
    route: "PUT /api/conversations/:id/uploads/:uploadId/pieces/:seq",
    expect: { ...OWNER_ONLY, owner: 400 },
    fixture: (f: Family) => ({ id: conversation(f).id, params: { uploadId: crypto.randomUUID(), seq: "1" } }),
  },
  {
    route: "POST /api/conversations/:id/uploads/:uploadId/finish",
    expect: { ...OWNER_ONLY, owner: 404 },
    fixture: (f: Family) => ({ id: conversation(f).id, params: { uploadId: crypto.randomUUID() } }),
    errors: { owner: "upload_not_found" },
  },
  { route: "GET /api/conversations/:id/files", expect: READ, fixture: conversation },
  { route: "GET /api/files/:id", expect: READ, fixture: sentFile },
  { route: "GET /api/files/:id/content", expect: READ, fixture: sentFile },
  // Its extracted text (#48): the same check as the original — a shared viewer for a file of their projection (#29).
  { route: "GET /api/files/:id/extract", expect: READ, fixture: sentFile },
  // The viewer (#24): the same check again (an unsent file, outside the projection: file-viewer.test.ts).
  { route: "GET /api/files/:id/view", expect: READ, fixture: sentFile },
  { route: "DELETE /api/files/:id", expect: OWNER_ONLY, fixture: uploaded },
  // Artifacts (#27): owner, and the shared caller through the projection (#29); the page and the originals check the
  // same way.
  { route: "GET /api/conversations/:id/artifacts", expect: READ, fixture: conversation },
  { route: "GET /api/artifacts/:id", expect: READ, fixture: artifact },
  { route: "GET /api/artifacts/:id/versions/:version", expect: READ, fixture: artifact },
  { route: "POST /api/artifacts/:id/revert", expect: OWNER_ONLY, fixture: artifact, body: { version: 1 } },
  { route: "GET /a/:id", expect: READ, fixture: artifact },
  { route: "GET /a/:id/v/:version/raw", expect: READ, fixture: artifact },
  { route: "GET /a/:id/v/:version/download", expect: READ, fixture: artifact },
  // PNG/PDF export (#51): the same check before anything is rendered (the matrix app has a stand-in renderer).
  { route: "GET /a/:id/v/:version/png", expect: READ, fixture: artifact },
  { route: "GET /a/:id/v/:version/pdf", expect: READ, fixture: artifact },
  { route: "GET /api/connections/:id", expect: OWNER_ONLY, fixture: connection },
  {
    route: "PATCH /api/connections/:id",
    expect: OWNER_ONLY,
    fixture: connection,
    body: { label: "새 이름" },
  },
  { route: "DELETE /api/connections/:id", expect: OWNER_ONLY, fixture: connection },
  // No runtime in the matrix app: the test answers 200 with a failed result.
  { route: "POST /api/connections/:id/test", expect: OWNER_ONLY, fixture: connection },
  { route: "POST /api/notifications/:id/read", expect: OWNER_ONLY, fixture: notification },
  { route: "DELETE /api/push/devices/:id", expect: OWNER_ONLY, fixture: pushDevice },
  { route: "GET /api/runs/:id", expect: READ, fixture: run },
  { route: "GET /api/runs/:id/events", expect: READ, fixture: run },
  { route: "POST /api/runs/:id/interrupt", expect: OWNER_ONLY, fixture: run },
  { route: "GET /api/conversations/:id/active-run", expect: READ, fixture: conversation },
  // 깊이 조사 (#211): the owner starts and acts; a shared viewer reads the card (its message is in the projection).
  // No runtime in the matrix app: the owner's start is refused past the resource check (no_runtime); the fixture job
  // has ended, so the owner's actions are refused by its state (research_state) — everyone else by the resource check.
  {
    route: "POST /api/conversations/:id/research",
    expect: { ...OWNER_ONLY, owner: 409 },
    fixture: conversation,
    body: { text: "조사해 줘" },
    errors: { owner: "no_runtime", shared: "forbidden", admin: "forbidden", stranger: "forbidden" },
  },
  { route: "GET /api/research/:id", expect: READ, fixture: researchJob },
  { route: "GET /api/research/:id/events", expect: READ, fixture: researchJob },
  ...(["approve", "cancel", "stop"] as const).map((a) => ({
    route: `POST /api/research/:id/${a}`,
    expect: { ...OWNER_ONLY, owner: 409 },
    fixture: researchJob,
    body: {},
    errors: { owner: "research_state", shared: "forbidden", admin: "forbidden", stranger: "forbidden" },
  })),
  {
    route: "POST /api/research/:id/clarify",
    expect: { ...OWNER_ONLY, owner: 409 },
    fixture: researchJob,
    body: { answer: "이번 달" },
    errors: { owner: "research_state", shared: "forbidden", admin: "forbidden", stranger: "forbidden" },
  },
  // 영상 생성 (#238 stage 3): the card is the conversation owner's only (it names the prompt and the cost). The matrix
  // app runs no job engine: the owner's approve is refused past the resource check (video_engine_unavailable); the
  // fixture card was dismissed, so the owner's dismiss and change of length are refused by its state.
  { route: "GET /api/video-jobs/:id", expect: OWNER_ONLY, fixture: videoJob },
  { route: "GET /api/video-jobs/:id/events", expect: OWNER_ONLY, fixture: videoJob },
  {
    route: "POST /api/video-jobs/:id/approve",
    expect: { ...OWNER_ONLY, owner: 503 },
    fixture: videoJob,
    body: { version: 1 },
    errors: {
      owner: "video_engine_unavailable",
      shared: "forbidden",
      admin: "forbidden",
      stranger: "forbidden",
    },
  },
  {
    route: "POST /api/video-jobs/:id/length",
    expect: { ...OWNER_ONLY, owner: 409 },
    fixture: videoJob,
    body: { version: 1, durationSec: 4 },
    errors: { owner: "video_job_changed", shared: "forbidden", admin: "forbidden", stranger: "forbidden" },
  },
  {
    route: "POST /api/video-jobs/:id/dismiss",
    expect: { ...OWNER_ONLY, owner: 409 },
    fixture: videoJob,
    body: { version: 1 },
    errors: { owner: "video_job_changed", shared: "forbidden", admin: "forbidden", stranger: "forbidden" },
  },
  // 멀티미디어 합성 (#238 stage 4): the job and its subtitle track are the conversation owner's only.
  { route: "GET /api/compose-jobs/:id", expect: OWNER_ONLY, fixture: composeJob },
  { route: "GET /api/compose-jobs/:id/events", expect: OWNER_ONLY, fixture: composeJob },
  { route: "GET /api/compose-jobs/:id/subtitles.vtt", expect: OWNER_ONLY, fixture: composeJob },
  { route: "GET /api/conversations/:id", expect: READ, fixture: conversation },
  {
    route: "PATCH /api/conversations/:id",
    expect: OWNER_ONLY,
    fixture: conversation,
    body: { title: "새 이름" },
  },
  { route: "DELETE /api/conversations/:id", expect: OWNER_ONLY, fixture: conversation },
  // The chip (#19). No runtime in the matrix app: past the resource check the owner gets the policy's 403
  // (runtime_not_allowed) — everyone else must be stopped before it, by the resource check (`forbidden`). With a
  // usable runtime the same is tested in chat-settings.test.ts ("someone else's conversation").
  {
    route: "PUT /api/conversations/:id/settings",
    expect: { ...OWNER_ONLY, owner: 403 },
    errors: { owner: "runtime_not_allowed", shared: "forbidden", admin: "forbidden", stranger: "forbidden" },
    fixture: conversation,
    body: { runtime: "codex" },
  },
  // The fallback notice (#19): only the owner takes it.
  { route: "POST /api/conversations/:id/fallback-notice/consume", expect: OWNER_ONLY, fixture: conversation },
  // The schedule result marker (#56): only the owner clears it.
  { route: "POST /api/conversations/:id/result-seen", expect: OWNER_ONLY, fixture: conversation },
  { route: "GET /api/conversations/:id/messages", expect: READ, fixture: conversation },
  // The shared caller gets the sources their projection cites, never the full list (#50, #29).
  { route: "GET /api/conversations/:id/sources", expect: READ, fixture: conversation },
  // The reference export (#26): whoever may read the conversation — a shared viewer from their projection only (#29).
  { route: "GET /api/conversations/:id/references", expect: READ, fixture: withReferences },
  {
    route: "GET /api/conversations/:id/references/download",
    expect: READ,
    fixture: withReferences,
  },
  {
    route: "POST /api/conversations/:id/messages",
    expect: { ...OWNER_ONLY, owner: 201 },
    fixture: conversation,
    body: { text: "안녕" },
  },
  {
    route: "POST /api/conversations/:id/messages/:messageId/edit",
    expect: OWNER_ONLY,
    fixture: withMessage("userMessageId"),
    body: { lastSeq: 9999, text: "고친 질문" },
  },
  {
    route: "POST /api/conversations/:id/messages/:messageId/regenerate",
    expect: OWNER_ONLY,
    fixture: withMessage("assistantMessageId"),
  },
  // 이어서 할 일 (#668): for the owner only.
  {
    route: "POST /api/conversations/:id/messages/:messageId/next",
    expect: OWNER_ONLY,
    fixture: withMessage("assistantMessageId"),
  },
  {
    route: "GET /api/conversations/:id/messages/:messageId/versions",
    expect: READ,
    fixture: withMessage("userMessageId"),
  },
  // Family sharing (#29): only the owner shares, lists, changes or revokes; the accounts a share reaches read it.
  // No body takes an email: targets are account ids (shares.test.ts refuses an email in every place).
  {
    route: "POST /api/conversations/:id/shares",
    expect: { ...OWNER_ONLY, owner: 201 },
    fixture: conversation,
    body: { target: { audience: "family" }, mode: "live" },
    errors: { shared: "forbidden", admin: "forbidden", stranger: "forbidden" },
  },
  { route: "GET /api/conversations/:id/shares", expect: OWNER_ONLY, fixture: conversation },
  {
    route: "POST /api/artifacts/:id/shares",
    expect: { ...OWNER_ONLY, owner: 201 },
    fixture: artifact,
    body: { target: { audience: "family" }, mode: "snapshot" },
    errors: { shared: "forbidden", admin: "forbidden", stranger: "forbidden" },
  },
  { route: "GET /api/artifacts/:id/shares", expect: OWNER_ONLY, fixture: artifact },
  // Public links (#204): only the owner checks, makes or turns off one — the shared viewer (a recipient) never.
  { route: "GET /api/artifacts/:id/public-links/check", expect: OWNER_ONLY, fixture: artifact },
  {
    route: "POST /api/artifacts/:id/public-links",
    expect: { ...OWNER_ONLY, owner: 201 },
    fixture: artifact,
    body: { version: 1, expiresInDays: 7 },
    errors: { shared: "forbidden", admin: "forbidden", stranger: "forbidden" },
  },
  { route: "DELETE /api/public-links/:id", expect: OWNER_ONLY, fixture: publicLink },
  { route: "GET /api/shares/:id", expect: OWNER_ONLY, fixture: share() },
  {
    route: "PATCH /api/shares/:id",
    expect: OWNER_ONLY,
    fixture: share(),
    body: { target: { audience: "family" } },
  },
  { route: "DELETE /api/shares/:id", expect: OWNER_ONLY, fixture: share() },
  { route: "GET /api/shares/:id/view", expect: READ, fixture: share() },
  // Open while a shared viewer may see the artifact (shares.test.ts follows one to its close); the matrix needs
  // requests that end, so it asks about an artifact not shared with them: the owner's stream ends at once.
  { route: "GET /api/artifacts/:id/access", expect: NOT_SHARED(READ), fixture: unsharedArtifact },
  // The stream stays open while the share is on (shares.test.ts follows one to its close); the matrix needs requests
  // that end, so it asks about a revoked share: the owner's stream ends at once, everyone else is refused.
  { route: "GET /api/shares/:id/events", expect: NOT_SHARED(READ), fixture: share(true) },
  // "이어서 대화하기" (#52): the accounts the share reaches copy their projection into a conversation of their own; the
  // owner has the original (400). Read access is what it takes — nothing of the shared item is written.
  {
    route: "POST /api/shares/:id/fork",
    expect: { owner: 400, shared: 201, admin: 403, stranger: 403, anon: 401 },
    fixture: share(),
    errors: { owner: "share_own_item", admin: "forbidden", stranger: "forbidden" },
  },
  // A viewer's own "새 결과 알림 받기" for a shared schedule-result conversation (#52, FR-8.8).
  {
    route: "PUT /api/shares/:id/subscription",
    expect: { owner: 400, shared: 200, admin: 403, stranger: 403, anon: 401 },
    fixture: scheduleShare,
    body: { notifyResults: true },
    errors: { owner: "share_own_item", admin: "forbidden", stranger: "forbidden" },
  },
];

/** A daily schedule of `owner` (#33): the store directly (the matrix app has no runtime to pick defaults from). */
function schedule(f: Family) {
  return f.app.schedules!.store.create(
    f.users.owner.id,
    {
      name: "아침 브리핑",
      prompt: "관심 종목 정리",
      timing: { type: "daily", time: "08:00" },
      timeZone: "Asia/Seoul",
      skills: [],
      notify: true,
      settings: { runtime: "claude-code", model: "claude-opus-5-5", effort: null, useShared: false },
    },
    Date.now(),
  ).id;
}

/** Schedules (#33): the prompt is the owner's content — owner only, the admin refused like anyone else. */
APP_MATRIX.push(
  { route: "GET /api/schedules/:id", expect: OWNER_ONLY, fixture: schedule },
  { route: "GET /api/schedules/:id/runs", expect: OWNER_ONLY, fixture: schedule },
  { route: "PATCH /api/schedules/:id", expect: OWNER_ONLY, fixture: schedule, body: { paused: true } },
  { route: "DELETE /api/schedules/:id", expect: { ...OWNER_ONLY, owner: 204 }, fixture: schedule },
  { route: "POST /api/schedules/:id/run", expect: { ...OWNER_ONLY, owner: 201 }, fixture: schedule },
);

/** A schedule proposed by `schedule_create` in a conversation of `owner` (#55): the store directly. */
function proposal(f: Family) {
  const c = f.app.conversations!.create(f.users.owner.id);
  return f.app.scheduleProposals!.create(
    { userId: f.users.owner.id, conversationId: c.id, runId: "run-1" },
    {
      name: "아침 브리핑",
      prompt: "관심 종목 정리",
      timing: { type: "daily", time: "08:00" },
      timeZone: "Asia/Seoul",
      skills: [],
      notify: true,
    },
    Date.now(),
  ).id;
}

/**
 * Schedule proposals (#55): the card carries the owner's prompt and its confirm makes the owner's schedule — owner
 * only, the admin refused like anyone else. (The matrix app has no runtime: the owner's confirm is 409
 * `no_usable_runtime` there — the error code proves it passed the ownership check; schedule-ui.test.ts makes one.)
 */
APP_MATRIX.push(
  { route: "GET /api/schedule-proposals/:id", expect: OWNER_ONLY, fixture: proposal },
  {
    route: "POST /api/schedule-proposals/:id/confirm",
    expect: { ...OWNER_ONLY, owner: 409 },
    fixture: proposal,
    body: { version: "v" },
    errors: { owner: "no_usable_runtime", admin: "forbidden", shared: "forbidden", stranger: "forbidden" },
  },
  {
    route: "POST /api/schedule-proposals/:id/dismiss",
    expect: OWNER_ONLY,
    fixture: proposal,
    errors: { admin: "forbidden", shared: "forbidden", stranger: "forbidden" },
  },
);

/** A `memory_propose` bundle (#145) in a conversation of `owner`, citing owner's own message: the service directly. */
function memoryProposal(f: Family) {
  const c = f.app.conversations!.create(f.users.owner.id);
  const m = f.app.conversations!.append(c.id, {
    role: "user",
    parts: [{ type: "text", text: "기억해줘: 아침엔 커피" }],
  });
  const r = f.app.memoryProposals!.propose(
    { userId: f.users.owner.id, conversationId: c.id, runId: "run-1" },
    {
      changes: [{ action: "add", doc: "memory", text: `아침엔 커피 ${c.id.slice(0, 8)}` }],
      sourceMessageIds: [m.id],
    },
    { external: false },
  );
  if (!r.ok || !r.proposalId) throw new Error(`no proposal ${JSON.stringify(r)}`);
  return r.proposalId;
}

/**
 * The conversation tool's cards (#145, FR-16.8): the owner's memory — owner only, the admin refused like anyone else
 * (FR-1.5). The owner's 반영 / 거절 / 되돌리기 go through (undo: nothing applied yet → 409).
 */
APP_MATRIX.push(
  { route: "GET /api/memory-proposals/:id", expect: OWNER_ONLY, fixture: memoryProposal },
  {
    route: "POST /api/memory-proposals/:id/accept",
    expect: OWNER_ONLY,
    fixture: memoryProposal,
    body: { indexes: [0] },
    errors: { admin: "forbidden", shared: "forbidden", stranger: "forbidden" },
  },
  {
    route: "POST /api/memory-proposals/:id/reject",
    expect: OWNER_ONLY,
    fixture: memoryProposal,
    body: { indexes: [0] },
    errors: { admin: "forbidden", shared: "forbidden", stranger: "forbidden" },
  },
  {
    route: "POST /api/memory-proposals/:id/undo",
    expect: { ...OWNER_ONLY, owner: 409 },
    fixture: memoryProposal,
    errors: { owner: "undo_unavailable", admin: "forbidden", shared: "forbidden", stranger: "forbidden" },
  },
);

/** Admin-only data: every member — the son's account included — 403, the admin 200, before login 401. */
export const ADMIN_ONLY: Record<Who, number> = {
  owner: 403,
  shared: 403,
  admin: 200,
  stranger: 403,
  anon: 401,
};

/**
 * Admin-only routes (`config.auth: "admin"`) of the real app. Every admin route is swept for 403/401 without a row
 * (permissions.test.ts); a route listed here is also run as the admin and must succeed. Routes under a prefix in
 * `ADMIN_MATRIX_PREFIXES` must all have a row (#32: usage).
 */
export type AdminRow = { route: string; expect: Record<Who, number>; body?: unknown };
export const ADMIN_MATRIX_PREFIXES = [
  "/api/admin/usage",
  // #35: the admin screen's runtimes, system status and skill allow-list.
  "/api/admin/runtimes",
  "/api/admin/system",
  "/api/admin/skills",
  "/api/admin/errors",
  "/api/admin/connections",
  // #37: backups (list, "지금 백업").
  "/api/admin/backups",
  // #144: the family-wide AGENT and the default SOUL.
  "/api/admin/instructions",
  // #146, #188: 기억 정리 server-wide settings, allowed pairs, youth settings, status counts.
  "/api/admin/dreaming",
  // #36: Cloudflare Access sync.
  "/api/admin/access",
  // #173: the audio transcription fallback switch.
  "/api/admin/audio",
  // #273: the 회의록 모드 switch.
  "/api/admin/meetings",
  // #204: public links — counts, expiry, turn off (no title, no content).
  "/api/admin/public-links",
  // #238: 미디어 생성 — the OpenRouter key, per-kind models and limits.
  "/api/admin/media",
];
/** A route the admin reaches with the matrix's placeholder id: the handler answers 404 (not 403). */
const ADMIN_BY_ID: Record<Who, number> = { ...ADMIN_ONLY, admin: 404 };
export const ADMIN_MATRIX: AdminRow[] = [
  { route: "GET /api/admin/public-links", expect: ADMIN_ONLY },
  { route: "POST /api/admin/public-links/:id/disable", expect: ADMIN_BY_ID },
  { route: "GET /api/admin/usage", expect: ADMIN_ONLY },
  { route: "GET /api/admin/usage/prices", expect: ADMIN_ONLY },
  {
    route: "PUT /api/admin/usage/prices",
    expect: ADMIN_ONLY,
    body: {
      prices: [
        { runtime: "claude-code", model: "m", input: "1", output: "2", cacheRead: null, cacheWrite: null },
      ],
    },
  },
  { route: "GET /api/admin/usage/settings", expect: ADMIN_ONLY },
  { route: "PUT /api/admin/usage/settings", expect: ADMIN_ONLY, body: { dailyCostThresholdUsd: 5 } },
  // #35
  { route: "GET /api/admin/runtimes", expect: ADMIN_ONLY },
  { route: "GET /api/admin/system", expect: ADMIN_ONLY },
  { route: "GET /api/admin/skills", expect: ADMIN_ONLY },
  { route: "PUT /api/admin/skills/:name", expect: ADMIN_BY_ID, body: { enabled: true } },
  // #173
  { route: "GET /api/admin/audio", expect: ADMIN_ONLY },
  { route: "PUT /api/admin/audio", expect: ADMIN_ONLY, body: { fallback: false } },
  // #273
  { route: "GET /api/admin/meetings", expect: ADMIN_ONLY },
  { route: "PUT /api/admin/meetings", expect: ADMIN_ONLY, body: { enabled: false } },
  // #238: the matrix app has no OpenRouter key and never reaches OpenRouter — a key that is no key (400
  // `invalid_request`), key writes naming a generation that is not the server's (409 `media_key_changed`), the
  // catalog without a key (400 `media_no_key`), settings with every kind off made from version 0.
  { route: "GET /api/admin/media", expect: ADMIN_ONLY },
  {
    route: "PUT /api/admin/media/key",
    expect: { ...ADMIN_ONLY, admin: 400 },
    body: { key: "x", expectedGeneration: "x:0" },
  },
  {
    route: "DELETE /api/admin/media/key",
    expect: { ...ADMIN_ONLY, admin: 409 },
    body: { expectedGeneration: "x:0" },
  },
  {
    route: "POST /api/admin/media/key/check",
    expect: { ...ADMIN_ONLY, admin: 409 },
    body: { expectedGeneration: "x:0" },
  },
  { route: "GET /api/admin/media/catalog/:kind", expect: { ...ADMIN_ONLY, admin: 400 } },
  {
    route: "PUT /api/admin/media/settings",
    expect: ADMIN_ONLY,
    body: { settings: DEFAULT_MEDIA_SETTINGS, expectedRevision: "initial" },
  },
  { route: "GET /api/admin/errors", expect: ADMIN_ONLY },
  { route: "GET /api/admin/connections", expect: ADMIN_ONLY },
  {
    route: "POST /api/admin/connections",
    expect: { ...ADMIN_ONLY, admin: 201 },
    body: { runtime: "claude-code", authType: "api_key", secret: `sk-ant-matrixshared${"x".repeat(24)}` },
  },
  { route: "PATCH /api/admin/connections/:id", expect: ADMIN_BY_ID, body: { label: "x" } },
  { route: "DELETE /api/admin/connections/:id", expect: ADMIN_BY_ID },
  { route: "POST /api/admin/connections/:id/test", expect: ADMIN_BY_ID },
  // #37: the matrix app has an in-memory database, so it makes no backups — the admin reaches the handler (409
  // `backup_unavailable`); a real backup as the admin is in backup.test.ts.
  { route: "GET /api/admin/backups", expect: ADMIN_ONLY },
  { route: "POST /api/admin/backups", expect: { ...ADMIN_ONLY, admin: 409 } },
  // #144: 내 지침 of the admin (the placeholder ref is no document: 404 for the admin).
  { route: "GET /api/admin/instructions", expect: ADMIN_ONLY },
  { route: "PUT /api/admin/instructions/:ref", expect: ADMIN_BY_ID, body: { content: "가족 규칙" } },
  { route: "GET /api/admin/instructions/:ref/versions", expect: ADMIN_BY_ID },
  { route: "GET /api/admin/instructions/:ref/versions/:version", expect: ADMIN_BY_ID },
  { route: "POST /api/admin/instructions/:ref/versions/:version/restore", expect: ADMIN_BY_ID },
  // #146, #188: 기억 정리 — the server-wide switch, token cap, allowed pairs; a youth account's settings; counts only.
  // The placeholder user is none (404). The users' own settings, prompt and 미리 실행 are `/api/dreaming…` (the
  // caller's own only — no id in the path; youth 403, `dreaming.test.ts`).
  { route: "GET /api/admin/dreaming", expect: ADMIN_ONLY },
  {
    route: "PUT /api/admin/dreaming",
    expect: ADMIN_ONLY,
    body: { enabled: true, tokenCap: 300000, allowed: [] },
  },
  {
    route: "PUT /api/admin/dreaming/users/:id",
    expect: ADMIN_BY_ID,
    body: { enabled: false, time: "03:00", runtime: null, connectionId: null, model: null },
  },
  // #36: the matrix app has no Cloudflare token (manual mode) — nothing here reaches Cloudflare. Registration with an
  // empty body is refused before any call (400); apply/retry need a token (409); the manual "done" with a list that is
  // not the app's is stale (409). The admin's email change is requested and cancelled (their own, 200).
  { route: "GET /api/admin/access", expect: ADMIN_ONLY },
  { route: "PUT /api/admin/access/registration", expect: { ...ADMIN_ONLY, admin: 400 }, body: {} },
  { route: "DELETE /api/admin/access/registration", expect: ADMIN_ONLY },
  { route: "POST /api/admin/access/preview", expect: ADMIN_ONLY, body: {} },
  {
    route: "POST /api/admin/access/apply",
    expect: { ...ADMIN_ONLY, admin: 409 },
    body: { revision: "matrix", final: [] },
  },
  { route: "POST /api/admin/access/retry", expect: { ...ADMIN_ONLY, admin: 409 } },
  { route: "POST /api/admin/access/manual-done", expect: { ...ADMIN_ONLY, admin: 409 }, body: { final: [] } },
  {
    route: "POST /api/admin/access/admin-email",
    expect: ADMIN_ONLY,
    body: { email: "matrix-admin-new@matrix.test" },
  },
  { route: "POST /api/admin/access/admin-email/cancel", expect: ADMIN_ONLY },
];

/**
 * Admin routes on one user (`/api/admin/users/:id…`, #41/#17/#21/#35): run against a real member as the target —
 * a fresh account for each row, none of the callers — so the admin's call reaches the handler and succeeds.
 * Every admin route must have a row here or in `ADMIN_MATRIX` (permissions.test).
 */
export type AdminUserRow = {
  route: string;
  expect: Record<Who, number>;
  body?: unknown;
  /** Other path params (e.g. a connection of the target). */
  params?: (f: Family, target: UserRow) => Record<string, string>;
};
const targetConnection = (f: Family, target: UserRow) =>
  f.app.connections!.store.create({
    runtime: "claude-code",
    authType: "api_key",
    scope: "personal",
    owner: target,
    createdBy: target.id,
    secret: `sk-ant-matrixtarget${"x".repeat(24)}`,
  }).id;
export const ADMIN_USER_MATRIX: AdminUserRow[] = [
  { route: "GET /api/admin/users", expect: ADMIN_ONLY },
  {
    route: "POST /api/admin/users",
    expect: { ...ADMIN_ONLY, admin: 201 },
    body: { name: "새 가족", email: "matrix-new@matrix.test" },
  },
  { route: "PATCH /api/admin/users/:id", expect: ADMIN_ONLY, body: { name: "새 이름" } },
  { route: "PUT /api/admin/users/:id/youth", expect: ADMIN_ONLY, body: { youth: false } },
  { route: "PUT /api/admin/users/:id/skills", expect: ADMIN_ONLY, body: { skills: "all" } },
  { route: "GET /api/admin/users/:id/skills", expect: ADMIN_ONLY },
  {
    route: "PUT /api/admin/users/:id/skills/:name",
    expect: ADMIN_ONLY,
    body: { enabled: true },
    params: () => ({ name: "google-news-search-skill" }),
  },
  { route: "PUT /api/admin/users/:id/defaults", expect: ADMIN_ONLY, body: { defaults: null } },
  { route: "GET /api/admin/users/:id/runtime-policies", expect: ADMIN_ONLY },
  {
    route: "PUT /api/admin/users/:id/runtime-policies",
    expect: ADMIN_ONLY,
    body: {
      items: [
        {
          runtime: "claude-code",
          allowed: true,
          models: "all",
          efforts: "all",
          allowPersonal: true,
          allowShared: true,
        },
      ],
    },
  },
  { route: "GET /api/admin/users/:id/connections", expect: ADMIN_ONLY },
  {
    route: "POST /api/admin/users/:id/connections",
    expect: { ...ADMIN_ONLY, admin: 201 },
    body: { runtime: "claude-code", authType: "api_key", secret: `sk-ant-matrixbehalf${"x".repeat(24)}` },
  },
  {
    route: "DELETE /api/admin/users/:id/connections/:connectionId",
    expect: ADMIN_ONLY,
    params: (f, target) => ({ connectionId: targetConnection(f, target) }),
  },
  {
    route: "POST /api/admin/users/:id/connections/:connectionId/test",
    expect: ADMIN_ONLY,
    params: (f, target) => ({ connectionId: targetConnection(f, target) }),
  },
  // #144: an account's AGENT (any other document of the user is 403 for the admin too — memory.test.ts).
  {
    route: "GET /api/admin/users/:id/instructions/:kind",
    expect: ADMIN_ONLY,
    params: () => ({ kind: "agent" }),
  },
  {
    route: "GET /api/admin/users/:id/instructions/:kind/versions",
    expect: ADMIN_ONLY,
    params: () => ({ kind: "agent" }),
  },
  { route: "POST /api/admin/users/:id/reset-password", expect: ADMIN_ONLY },
  { route: "POST /api/admin/users/:id/deactivate", expect: ADMIN_ONLY },
];

let targets = 0;
/** Runs every per-user admin row for every caller against a fresh target account. Returns the mismatches. */
export async function runAdminUserMatrix(f: Family, rows: AdminUserRow[]): Promise<string[]> {
  const failures: string[] = [];
  for (const row of rows) {
    const target = f.app.users!.create({
      email: `target-${++targets}@matrix.test`,
      name: "target",
      role: "member",
      passwordHash: "x",
    });
    // The admin last, so a member's refused call is checked against the same, unchanged target.
    for (const who of (Object.keys(row.expect) as Who[]).sort(
      (a, b) => +(a === "admin") - +(b === "admin"),
    )) {
      const [method, pattern] = row.route.split(" ") as [string, string];
      let url = pattern.replace(":id", encodeURIComponent(target.id));
      for (const [k, v] of Object.entries(row.params?.(f, target) ?? {}))
        url = url.replace(`:${k}`, encodeURIComponent(v));
      const got = (await sendAs(f, who, `${method} ${url}`, row.body)).statusCode;
      if (got !== row.expect[who])
        failures.push(`${row.route} as ${who}: expected ${row.expect[who]}, got ${got}`);
    }
  }
  return failures;
}

/**
 * Every route Fastify itself has registered (`METHOD /path`, HEAD included — its automatic mirrors of GET and
 * explicit HEAD routes alike), read from its route tree — independent of our route config and registry, so a route
 * that declares nothing is listed too.
 */
export function fastifyRoutes(app: FastifyInstance): string[] {
  const out: string[] = [];
  const stack: string[] = [];
  for (const line of app.printRoutes({ commonPrefix: false }).split("\n")) {
    const m = /^(.*?)[└├]── (\S+)(?: \(([^)]*)\))?$/.exec(line);
    if (!m) continue;
    stack.length = m[1]!.length / 4;
    const full = stack.join("") + m[2]!;
    stack.push(m[2]!);
    for (const method of (m[3] ?? "").split(", ").filter(Boolean)) out.push(`${method} ${full}`);
  }
  return out;
}

/** Sends `METHOD /path` (path params filled with a placeholder) as `who`. */
export function sendAs(f: Family, who: Who, route: string, body?: unknown) {
  const [method, pattern] = route.split(" ") as [string, string];
  const safe = method === "GET" || method === "HEAD";
  const url = pattern.replace(/:[A-Za-z]+/g, "matrix-id").replace("*", "matrix-id");
  return f.app.inject({
    method: method as "GET",
    url,
    headers: {
      ...LOCAL,
      ...(who === "anon" ? {} : { cookie: f.cookies[who] }),
      ...(safe ? {} : { origin: "http://localhost:3000", [CSRF_HEADER]: "1" }),
    },
    ...(safe ? {} : { payload: (body ?? {}) as object }),
  });
}

/** Runs every admin row for every caller. Returns the mismatches. */
export async function runAdminMatrix(f: Family, rows: AdminRow[]): Promise<string[]> {
  const failures: string[] = [];
  for (const row of rows)
    for (const who of Object.keys(row.expect) as Who[]) {
      const got = (await sendAs(f, who, row.route, row.body)).statusCode;
      if (got !== row.expect[who])
        failures.push(`${row.route} as ${who}: expected ${row.expect[who]}, got ${got}`);
    }
  return failures;
}

const LOCAL = { host: "localhost:3000" };
export const PW = "matrix-password-1";

export async function createFamily(app: FastifyInstance): Promise<Family> {
  const store = app.users!;
  const hash = await hashPassword(PW);
  const make = (key: Member, role: "admin" | "member") =>
    store.create({ email: `${key}@matrix.test`, name: key, role, passwordHash: hash });
  const users = {
    owner: make("owner", "member"),
    shared: make("shared", "member"),
    admin: make("admin", "admin"),
    stranger: make("stranger", "member"),
  };
  const cookies = {} as Record<Member, string>;
  for (const key of Object.keys(users) as Member[]) {
    const r = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { ...LOCAL, origin: "http://localhost:3000", [CSRF_HEADER]: "1" },
      payload: { email: users[key].email, password: PW },
    });
    if (r.statusCode !== 200) throw new Error(`matrix login failed for ${key}: ${r.statusCode}`);
    cookies[key] = String(r.headers["set-cookie"]).split(";")[0]!;
  }
  return { app, users, cookies };
}

/**
 * Runs every row for every caller plus missing-id checks. Returns the mismatches. One fixture per row, and a fresh one
 * for each successful write (a non-GET expected to answer 2xx), so a delete or change never affects the next caller.
 */
export async function runMatrix(f: Family, rows: MatrixRow[]): Promise<string[]> {
  const failures: string[] = [];
  for (const row of rows) {
    const [method, pattern] = row.route.split(" ") as [string, string];
    const safe = method === "GET" || method === "HEAD";
    // Put the id where the route's declaration says it is read from.
    const rule = f.app.resources.routes.find((r) => `${r.method} ${r.url}` === row.route)?.rule;
    if (!rule) {
      failures.push(`${row.route}: no route declared with config.resource`);
      continue;
    }
    const param = rule.param ?? "id";
    const send = (who: Who, fx: Fixture) => {
      const id = typeof fx === "string" ? fx : fx.id;
      // Other path params (e.g. :messageId) come from the fixture.
      let path = pattern;
      for (const [k, v] of Object.entries(typeof fx === "string" ? {} : (fx.params ?? {})))
        path = path.replace(`:${k}`, encodeURIComponent(v));
      const from = rule.from ?? "params";
      const url =
        from === "params"
          ? path.replace(param === "*" ? "*" : `:${param}`, param === "*" ? id : encodeURIComponent(id))
          : from === "query"
            ? `${path}${path.includes("?") ? "&" : "?"}${encodeURIComponent(param)}=${encodeURIComponent(id)}`
            : path;
      const body = from === "body" ? { ...((row.body as object) ?? {}), [param]: id } : (row.body ?? {});
      return f.app.inject({
        method: method as "GET",
        url,
        headers: {
          ...LOCAL,
          ...(who === "anon" ? {} : { cookie: f.cookies[who] }),
          ...(safe ? {} : { origin: "http://localhost:3000", [CSRF_HEADER]: "1" }),
        },
        ...(safe ? {} : { payload: body as object }),
      });
    };
    const shared = await row.fixture(f);
    for (const who of Object.keys(row.expect) as Who[]) {
      const writes = !safe && row.expect[who] >= 200 && row.expect[who] < 300;
      const res = await send(who, writes ? await row.fixture(f) : shared);
      const got = res.statusCode;
      if (got !== row.expect[who])
        failures.push(`${row.route} as ${who}: expected ${row.expect[who]}, got ${got}`);
      const code = row.errors?.[who];
      if (code !== undefined) {
        let error: unknown;
        try {
          error = (JSON.parse(res.body) as { error?: unknown }).error;
        } catch {
          error = undefined;
        }
        if (error !== code)
          failures.push(`${row.route} as ${who}: expected error ${code}, got ${String(error)}`);
      }
    }
    // A missing id is 404 for any signed-in user, and 401 before login (existence is not revealed).
    for (const [who, want] of [
      ["owner", 404],
      ["stranger", 404],
      ["anon", 401],
    ] as const) {
      // Keep the fixture's other params real, so only the resource id is missing.
      const missing = typeof shared === "string" ? "missing-id" : { ...shared, id: "missing-id" };
      const got = (await send(who, missing)).statusCode;
      if (got !== want) failures.push(`${row.route} missing id as ${who}: expected ${want}, got ${got}`);
    }
  }
  return failures;
}
