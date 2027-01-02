import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { VIDEO_ENDED, videoEndText, VideoJob, VideoJobRefusal } from "@agentlee/shared";
import { answerLost, ApiError, errorText, files, videoJobs } from "../api.js";
import {
  audioText,
  canPlayMp4,
  lengthText,
  newestJob,
  usdText,
  VIDEO_STATUS_TEXT,
  videoPollMs,
} from "./video-card.js";
import { onStreamOpen } from "../build-version.js";
import { usePart } from "../closed.js";
import { pressFailed } from "../press-failed.js";

const key = (id: string) => ["video-job", id] as const;
type Notice = { kind: "changed" | "error"; error: unknown; pressed: VideoJob };

function useOnline(): boolean {
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  return online;
}

/** Follows the job live (server-sent events) while it can still change; a page that cannot falls back to polling. */
function useVideoJob(id: string) {
  const qc = useQueryClient();
  const [polling, setPolling] = useState(false);
  const q = usePart({
    queryKey: key(id),
    queryFn: () => videoJobs.get(id),
    structuralSharing: (old: unknown, next: unknown) =>
      newestJob(old as VideoJob | undefined, next as VideoJob),
    // Review r1: a card waiting for approval is read again now and then (another tab, the admin's change, its
    // expiry); a running job without a live stream (no EventSource, or it failed) is polled until it ends.
    refetchInterval: (query) =>
      videoPollMs(query.state.data?.status, polling, typeof EventSource !== "undefined"),
    retry: (n, e) => !(e instanceof ApiError && (e.status === 403 || e.status === 404)) && n < 2,
  });
  const status = q.data?.status;
  // Waiting for approval changes only when someone acts (or it expires): a stream is opened once it runs.
  const live = !!status && !VIDEO_ENDED.has(status) && status !== "awaiting_approval";
  useEffect(() => {
    if (!live || typeof EventSource === "undefined") return;
    const es = new EventSource(videoJobs.eventsUrl(id));
    // The stream's own headers cannot be read: its server's build is asked for when it (re)connects (#262).
    es.addEventListener("open", onStreamOpen);
    es.addEventListener("job", (e) => {
      const parsed = VideoJob.safeParse(JSON.parse((e as MessageEvent<string>).data));
      if (parsed.success) qc.setQueryData<VideoJob>(key(id), (old) => newestJob(old, parsed.data));
    });
    es.onerror = () => {
      es.close();
      setPolling(true);
    };
    return () => es.close();
  }, [id, live, qc]);
  return q;
}

/**
 * The confirmation card of `video_generate` (#238 stage 3): what would be made — model, length, resolution, aspect
 * ratio, sound, the most it may cost — and 승인 / 닫기; the length can be changed here to another the model makes, each
 * with the most it may cost (#772). Nothing is made or paid until the owner approves it here (their own request names
 * the card's version); then its progress, live, and the video in a player (an old browser gets the download). The job
 * runs on the server: leaving the page changes nothing. Offline, 승인 is disabled.
 */
export function VideoCard({ jobId }: { jobId: string }) {
  const qc = useQueryClient();
  const q = useVideoJob(jobId);
  const online = useOnline();
  const [notice, setNotice] = useState<Notice | null>(null);
  const settle = (e: unknown, pressed: VideoJob) => {
    const body = e instanceof ApiError ? VideoJobRefusal.safeParse(e.body) : undefined;
    if (body?.success && body.data.job) qc.setQueryData<VideoJob>(key(jobId), body.data.job);
    else void pressFailed(qc, key(jobId), e);
    const changed =
      e instanceof ApiError &&
      (e.code === "video_job_changed" ||
        e.code === "video_estimate_changed" ||
        e.code === "video_card_refreshed");
    setNotice({ kind: changed ? "changed" : "error", error: e, pressed });
  };
  const approve = useMutation({
    mutationFn: (job: VideoJob) => videoJobs.approve(jobId, job),
    onMutate: () => setNotice(null),
    onSuccess: (j) => qc.setQueryData<VideoJob>(key(jobId), (old) => newestJob(old, j)),
    onError: settle,
  });
  const dismiss = useMutation({
    mutationFn: (job: VideoJob) => videoJobs.dismiss(jobId, job.version),
    onMutate: () => setNotice(null),
    onSuccess: (j) => qc.setQueryData<VideoJob>(key(jobId), (old) => newestJob(old, j)),
    onError: settle,
  });
  const setLength = useMutation({
    mutationFn: (p: { job: VideoJob; to: number }) => videoJobs.setLength(jobId, p.job.version, p.to),
    onMutate: () => setNotice(null),
    onSuccess: (j) => qc.setQueryData<VideoJob>(key(jobId), (old) => newestJob(old, j)),
    onError: (e, p) => settle(e, p.job),
  });
  /** The picture this card has on show (its file id): an approval sends it, so it must have been seen. */
  const [shown, setShown] = useState<string | null>(null);
  const job = q.data;
  const headId = `video-card-${jobId}`;
  if (q.isError)
    return (
      <div className="video-card small muted" data-testid="video-card">
        {q.error instanceof ApiError && q.error.status === 403
          ? "영상 확인 카드는 대화 주인만 볼 수 있어요."
          : `영상 확인 카드를 불러오지 못했어요. ${errorText(q.error)}`}
      </div>
    );
  if (!job)
    return (
      <div className="video-card small muted" data-testid="video-card">
        영상 확인 카드를 불러오는 중…
      </div>
    );
  const acting = approve.isPending || dismiss.isPending;
  const busy = acting || setLength.isPending;
  /** The length and its bound on show: while another is being saved, that one's (승인 waits until it is). */
  const to = setLength.isPending ? setLength.variables.to : undefined;
  const { durationSec, estimateUsd } = job.lengths.find((l) => l.durationSec === to) ?? job;
  const pressed = notice && answerLost(notice.error) ? notice.pressed : job;
  const moved = pressed.status !== job.status || pressed.version !== job.version;
  const waiting = job.status === "awaiting_approval";
  const seen = !job.firstFrameFileId || shown === job.firstFrameFileId;
  const running = !waiting && !VIDEO_ENDED.has(job.status);
  return (
    <section
      className="video-card"
      data-testid="video-card"
      data-status={job.status}
      aria-labelledby={headId}
    >
      <div className="row">
        <span aria-hidden>🎬</span>
        <b id={headId} className="grow">
          영상 만들기
        </b>
        <span
          className={`badge ${job.status === "done" ? "ok" : job.status === "failed" ? "err" : waiting ? "" : "gray"}`}
          data-testid="video-card-status"
        >
          {VIDEO_STATUS_TEXT[job.status]}
        </span>
      </div>
      {q.note}
      {job.firstFrameFileId ? (
        <FirstFrame fileId={job.firstFrameFileId} waiting={waiting} onShown={setShown}>
          <p className="video-prompt small">{job.prompt}</p>
        </FirstFrame>
      ) : (
        <p className="video-prompt small">{job.prompt}</p>
      )}
      <dl className="sched-facts small">
        <dt>모델</dt>
        <dd>{job.model}</dd>
        <dt>길이</dt>
        <dd data-testid="video-card-duration">
          {waiting && job.lengths.length > 0 ? (
            <select
              className="video-length"
              aria-label="영상 길이"
              value={durationSec}
              disabled={acting || !online}
              onChange={(e) => !busy && setLength.mutate({ job, to: Number(e.target.value) })}
              data-testid="video-card-length"
            >
              {job.lengths.map((l) => (
                <option key={l.durationSec} value={l.durationSec}>
                  {`${l.durationSec}초 · 최대 ${usdText(l.estimateUsd)}`}
                </option>
              ))}
            </select>
          ) : (
            `${job.durationSec}초`
          )}
          {waiting && !setLength.isPending && lengthText(job) && (
            <p className="muted small" data-testid="video-card-asked">
              {lengthText(job)}
            </p>
          )}
        </dd>
        <dt>해상도</dt>
        <dd data-testid="video-card-resolution">{job.resolution}</dd>
        <dt>화면비</dt>
        <dd>{job.aspectRatio ?? "모델 기본값"}</dd>
        <dt>소리</dt>
        <dd>{audioText(job.audio)}</dd>
        <dt>{job.costUsd === null ? "예상 최대 비용" : "비용"}</dt>
        <dd data-testid="video-card-cost">
          {job.costUsd === null ? `최대 ${usdText(estimateUsd)}` : usdText(job.costUsd)}
        </dd>
      </dl>
      {waiting && (
        <>
          <p className="muted small">
            승인하면 바로 OpenRouter에 보내고, 승인한 뒤에는 취소할 수 없어요. 몇 분 걸릴 수 있고 이 화면을
            닫아도 서버에서 계속 만들어요. 오늘 미디어 예산에서 최대 비용만큼을 먼저 잡아 두고, 끝나면 실제
            비용으로 바꿔요.
          </p>
          <div className="row wrap">
            <button
              type="button"
              className="primary"
              disabled={busy || !online || !seen}
              onClick={() => approve.mutate(job)}
              data-testid="video-card-approve"
            >
              {approve.isPending ? "보내는 중…" : "승인하고 만들기"}
            </button>
            <button
              type="button"
              disabled={busy || !online}
              onClick={() => dismiss.mutate(job)}
              data-testid="video-card-dismiss"
            >
              닫기
            </button>
          </div>
          {!online && (
            <p className="muted small" role="status" data-testid="video-card-offline">
              인터넷에 연결되면 승인할 수 있어요.
            </p>
          )}
        </>
      )}
      {running && (
        <p className="small" role="status" data-testid="video-card-progress">
          {VIDEO_STATUS_TEXT[job.status]}
          {job.progress !== null && job.status === "in_progress" ? ` (${job.progress}%)` : ""} — 60분 안에
          끝나지 않으면 멈춰요. 승인한 뒤에는 취소할 수 없어요.
        </p>
      )}
      {job.status === "done" && job.file && <Player file={job.file} />}
      {job.status === "done" && !job.file && (
        <p className="muted small">영상 파일이 이 대화에서 지워졌어요.</p>
      )}
      {job.errorCode && (job.status === "failed" || job.status === "expired") && (
        <p
          className={job.status === "failed" ? "error small" : "muted small"}
          data-testid="video-card-reason"
        >
          {videoEndText(job.errorCode, job.costUsd, job.firstFrameFileId !== null)}
        </p>
      )}
      {notice?.kind === "changed" && (
        <p className="notice warn small" role="alert" data-testid="video-card-changed">
          {errorText(notice.error)}
        </p>
      )}
      {notice?.kind === "error" && !moved && (
        <p className="error small" role="alert" data-testid="video-card-error">
          {errorText(notice.error)}
        </p>
      )}
    </section>
  );
}

/**
 * The picture the video starts from, small, beside the prompt: an approval sends it along, so 승인 waits until it is on
 * show (`onShown`: its file id, null when it is not).
 */
function FirstFrame(p: {
  fileId: string;
  waiting: boolean;
  onShown: (fileId: string | null) => void;
  children: ReactNode;
}) {
  const [state, setState] = useState<"loading" | "shown" | "failed">("loading");
  const [tries, setTries] = useState(0);
  const said = {
    loading: `그림을 불러오는 중…${p.waiting ? " 그림이 보이면 승인할 수 있어요." : ""}`,
    shown: `이 그림에서 시작해요.${p.waiting ? " 승인하면 그림도 영상 모델에 보내요." : ""}`,
    failed: `그림을 불러오지 못했어요.${p.waiting ? " 그림이 보여야 승인할 수 있어요." : ""}`,
  }[state];
  return (
    <div className="video-frame" data-testid="video-card-frame" data-state={state}>
      {state !== "failed" && (
        <img
          key={tries}
          src={files.url(p.fileId, true)}
          alt="첫 장면 그림"
          onLoad={() => {
            setState("shown");
            p.onShown(p.fileId);
          }}
          onError={() => {
            setState("failed");
            p.onShown(null);
          }}
        />
      )}
      <div>
        {p.children}
        <p className="muted small" role="status">
          {said}
        </p>
        {state === "failed" && (
          <button
            type="button"
            className="small"
            onClick={() => {
              setState("loading");
              setTries(tries + 1);
            }}
          >
            다시 불러오기
          </button>
        )}
      </div>
    </div>
  );
}

/** The video in place (`?inline=1`: only a video job's checked MP4 is served so), or — can't play MP4 — its download. */
function Player({ file }: { file: NonNullable<VideoJob["file"]> }) {
  const [playable] = useState(canPlayMp4);
  const [failed, setFailed] = useState(false);
  return (
    <div className="video-player" data-testid="video-card-player">
      {playable && !failed ? (
        <video
          className="video-el"
          controls
          preload="metadata"
          playsInline
          src={files.url(file.fileId, true)}
          aria-label={`${file.name} 재생`}
          onError={() => setFailed(true)}
          data-testid="video-card-video"
        />
      ) : (
        <p className="muted small" data-testid="video-card-no-player">
          이 브라우저에서는 영상을 바로 재생할 수 없어요. 내려받아 보세요.
        </p>
      )}
      <a
        className="chip small fileref"
        href={files.url(file.fileId)}
        download
        data-testid="video-card-download"
      >
        📎 {file.name} 내려받기
      </a>
    </div>
  );
}
