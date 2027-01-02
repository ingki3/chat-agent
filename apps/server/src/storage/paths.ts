import fs from "node:fs";
import path from "node:path";
import { isInside } from "../fs-safety.js";

/** IDs used in paths must be simple tokens; this blocks traversal ("..", "/", "\\") by construction. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function assertSafeId(kind: string, id: string): string {
  if (!SAFE_ID.test(id)) throw new Error(`unsafe ${kind} id: ${JSON.stringify(id)}`);
  return id;
}

/** File-store layout under DATA_DIR (PRD D6). */
export function storagePaths(dataDir: string) {
  const root = path.resolve(dataDir);
  return {
    root,
    db: path.join(root, "agentlee.db"),
    files: path.join(root, "files"),
    artifacts: path.join(root, "artifacts"),
    runtimes: path.join(root, "runtimes"),
    /** The server's own skill folder (#21): allow-listed skills copied by `pnpm skills:install`. */
    skills: path.join(root, "skills"),
    sources: path.join(root, "sources"),
    /**
     * Uploads being received (#22): streamed here first, moved into `files/` once checked. Same file system as
     * `files/` (a rename), outside every backup root; emptied at server start.
     */
    uploadsTmp: path.join(root, "uploads-tmp"),
    /**
     * The OCR language models (#48), copied from their pinned packages on first use so the extractor reads both
     * from one folder. Derived data, outside every backup root.
     */
    ocrLang: path.join(root, "ocr-lang"),
    /**
     * `python_run` working folders (#47): `scratch/<job id>` (a UUID), one per call, removed when the call ends and
     * every left-over at server start (the folder itself and its `.ctl` stay: the ACL). Outside every backup root.
     */
    scratch: path.join(root, "scratch"),
    /**
     * Sandboxed-worker job folders (#122): `worker-scratch/<job id>`, one per extraction, document or render run
     * through the worker account's launcher (input copies, the browser profile); removed when the job ends and every
     * left-over at server start. Its own root and ACL (the worker account's group), apart from python's `scratch`.
     */
    workerScratch: path.join(root, "worker-scratch"),
    /** `python_run` packages (#47): `python-packages/<lock hash>/`, made by `pnpm python:install`. Derived data. */
    pythonPackages: path.join(root, "python-packages"),
    /**
     * `audio_transcribe` (#173): the pinned packages (`audio-packages/<lock hash>-py3.12/`) and model weights
     * (`audio-models/<manifest hash>/`), both made by `pnpm audio:install` and read-only. Derived data.
     */
    audioPackages: path.join(root, "audio-packages"),
    audioModels: path.join(root, "audio-models"),
    /** `audio_transcribe` working folders (#173): `audio-scratch/<job id>`, removed when the call ends and at start. */
    audioScratch: path.join(root, "audio-scratch"),
    /** `youtube_audio_fetch` (#191): the pinned yt-dlp + deno (`youtube-packages/<lock hash>-py3.12/`, read-only). */
    youtubePackages: path.join(root, "youtube-packages"),
    /** `youtube_audio_fetch` working folders (#191): `youtube-scratch/<job id>`, removed when the call ends and at start. */
    youtubeScratch: path.join(root, "youtube-scratch"),
    /** `speech_generate` working folders (#248): `speech-scratch/<uuid>`, removed when the call ends and at start. */
    speechScratch: path.join(root, "speech-scratch"),
    /** `video_generate` downloads (#238 stage 3): `video-scratch/<uuid>`, removed when the job ends and at start. */
    videoScratch: path.join(root, "video-scratch"),
    /** `compose_video` jobs (#238 stage 4): `compose-scratch/<job id>/{in,work,out}`, removed when the job ends and at start. */
    composeScratch: path.join(root, "compose-scratch"),
    /** The frames of a moving picture's MP4 (#758): `motion-scratch/<uuid>`, removed when it is made and at start. */
    motionScratch: path.join(root, "motion-scratch"),
    /** `web_image_attach` decodes (#307): `web-image-scratch/<uuid>/{in,out}`, removed when the call ends and at start. */
    webImageScratch: path.join(root, "web-image-scratch"),
    /** Zips being unpacked (#372): `zip-scratch/<uuid>/{in,out}`, removed when the upload ends and at start. */
    zipScratch: path.join(root, "zip-scratch"),
    /**
     * 회의록 모드 (#273): the received pieces of each meeting and their decoded PCM, `meetings/<conversation id>/`.
     * Kept apart from every scratch folder (those are emptied at start) and outside every backup root; removed with
     * the conversation (deletion job) — and, from stage ④, once the final transcript is stored.
     */
    meetings: path.join(root, "meetings"),
    /** The meeting worker's step folders (`meeting-scratch/<uuid>`), removed when the step ends and at start. */
    meetingScratch: path.join(root, "meeting-scratch"),
    meetingDir: (conversationId: string) =>
      path.join(root, "meetings", assertSafeId("conversation", conversationId)),
    conversationFiles: (userId: string, conversationId: string) =>
      path.join(root, "files", assertSafeId("user", userId), assertSafeId("conversation", conversationId)),
    runtimeHome: (connectionId: string) =>
      path.join(root, "runtimes", assertSafeId("connection", connectionId)),
    uploadedFile: (userId: string, conversationId: string, fileId: string) =>
      path.join(
        root,
        "files",
        assertSafeId("user", userId),
        assertSafeId("conversation", conversationId),
        assertSafeId("file", fileId),
      ),
    artifactDir: (artifactId: string) => path.join(root, "artifacts", assertSafeId("artifact", artifactId)),
  };
}

export type StoragePaths = ReturnType<typeof storagePaths>;

/** Creates the layout with owner-only permissions. Safe to call on every start. */
export function ensureLayout(dataDir: string): StoragePaths {
  const p = storagePaths(dataDir);
  fs.mkdirSync(p.root, { recursive: true, mode: 0o700 });
  for (const dir of [p.root, p.files, p.artifacts, p.runtimes, p.sources]) {
    if (dir !== p.root) {
      const st = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) throw new Error(`storage directory must not be a symlink: ${dir}`);
      if (st && !st.isDirectory()) throw new Error(`storage path is not a directory: ${dir}`);
      if (!st) fs.mkdirSync(dir, { mode: 0o700 });
      if (!isInside(dir, p.root)) throw new Error(`storage directory escapes DATA_DIR: ${dir}`);
    }
    // Tighten permissions of pre-existing directories too (owner only).
    if ((fs.statSync(dir).mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
  }
  return p;
}

/**
 * A working-folder root `<dataDir>/<name>`, checked: a real folder (not a link) whose resolved path is exactly
 * `<resolved dataDir>/<name>`. `missing` when it does not exist; `bad` for anything else (a link, a file,
 * a folder that resolves elsewhere, an error reading it) — nothing below such a root is touched.
 */
export function scratchRoot(dataDir: string, root: string): { ok: string } | "missing" | "bad" {
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(root, { throwIfNoEntry: false });
  } catch {
    return "bad";
  }
  if (!st) return "missing";
  if (st.isSymbolicLink() || !st.isDirectory()) return "bad";
  try {
    const real = fs.realpathSync.native(root);
    const want = path.join(fs.realpathSync.native(dataDir), path.basename(root));
    return real === want ? { ok: real } : "bad";
  } catch {
    return "bad";
  }
}

/**
 * What a start-up sweep finds in `root` (`<dataDir>/<name>`, #518): nothing when there is no such folder yet; undefined
 * when it cannot be listed or is not a plain folder (`scratchRoot`) — the sweep then touches nothing and says so.
 */
export function scratchEntries(dataDir: string, root: string): string[] | undefined {
  const at = scratchRoot(dataDir, root);
  if (at === "missing") return [];
  if (at === "bad") return undefined;
  try {
    return fs.readdirSync(at.ok);
  } catch {
    return undefined;
  }
}
