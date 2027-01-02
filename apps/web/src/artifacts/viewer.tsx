import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ARTIFACT_CUT_HEADER,
  ARTIFACT_EXPORTS,
  ARTIFACT_HTML_DOWNLOAD,
  ARTIFACT_REDACTED_NOTICE,
  artifactRewriteNotice,
  artifactDownloadPath,
  artifactExportPath,
  artifactRawPath,
  type ArtifactDetail,
  type ArtifactExportFormat,
  type ArtifactKind,
  type ArtifactVersionInfo,
  SHARE_REVOKE_NOTICE,
} from "@agentlee/shared";
import { ApiError, artifacts, errorText, files, ResponseReadError, servedName } from "../api.js";
import { ShareButton } from "../shares/ShareDialog.js";
import { ConvertMenu, convertAsks } from "./ConvertMenu.js";
import { Mp4Button } from "./Mp4Button.js";
import { PublicLinkButton } from "../public-links/PublicLinkDialog.js";
import { RichText } from "../chat/RichText.js";
import { onStreamOpen } from "../build-version.js";
import { readFresh, useGeneration, useRounds } from "../rounds.js";

/**
 * The artifact viewer of the `/a/:id` page (#27, #172): the sandboxed frame — or, for markdown and code, the chat's
 * safe markdown renderer (#172) — the version picker, revert, downloads and PNG/PDF export (#51). The frame is
 * defined here only.
 */

/**
 * The frame's sandbox: scripts run, but with an opaque origin — no allow-same-origin (no cookies, storage, API or
 * parent page), no top navigation, popups or forms. The original's response also carries a sandboxing CSP (#27).
 */
export const ARTIFACT_SANDBOX = "allow-scripts";

export const KIND_LABEL: Record<ArtifactDetail["kind"], string> = {
  html: "HTML",
  svg: "SVG",
  markdown: "마크다운",
  code: "코드",
  chart: "차트",
  table: "표",
  document: "문서",
};

type Named = Pick<ArtifactVersionInfo, "report" | "deck" | "motion">;
/** A version with a name of its own: a 깊이 조사 report (#386), a deck (#738), a moving picture (#758). */
export const ownName = (v: Named | undefined) =>
  v?.report ? "깊이 조사 보고서" : v?.deck ? "발표 자료" : v?.motion ? "움직이는 그림" : undefined;
/** What a version is called: its own name, or its kind's. */
export const kindLabel = (kind: ArtifactDetail["kind"], v: Named | undefined) =>
  ownName(v) ?? KIND_LABEL[kind];

const KIND_ICON: Record<ArtifactDetail["kind"], string> = {
  html: "🌐",
  svg: "🖼",
  markdown: "📝",
  code: "💻",
  chart: "📊",
  table: "📋",
  document: "📄",
};
export const kindIcon = (kind: ArtifactDetail["kind"], v: Named | undefined) =>
  v?.motion ? "🎬" : KIND_ICON[kind];

export const artifactKey = (id: string) => ["artifact", id] as const;
/** "내가 만든 것" (#28). */
export const MY_ARTIFACTS_KEY = ["my-artifacts"] as const;

/** The refusal shown for an artifact that cannot be loaded. */
export function artifactErrorText(error: unknown): string {
  // An answer this page cannot read says why (another build: reload, #262).
  if (error instanceof ResponseReadError) return errorText(error);
  const status = error instanceof ApiError ? error.status : 0;
  if (error instanceof ApiError && error.code === "artifact_redacted") return ARTIFACT_REDACTED_NOTICE;
  return status === 403
    ? "이 아티팩트를 볼 권한이 없어요."
    : status === 404
      ? "아티팩트를 찾을 수 없어요."
      : "불러오지 못했어요.";
}

/** Saves a blob as a file (a temporary link; the object URL is released right after). */
function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** An exported file and the name it is saved under: the server's (#292) — never one made from the title here. */
type Exported = { blob: Blob; name: string; cut?: boolean };

/**
 * Chart → PNG in the browser (#51): the chart's SVG (the server-drawn download, no script) is drawn on a canvas.
 * Nothing of the sandboxed frame is touched — the SVG is fetched again from the owner-only download, and the PNG
 * takes its name with the extension changed.
 */
export async function captureChartPng(id: string, version: number): Promise<Exported> {
  const res = await fetch(artifactDownloadPath(id, version), {
    credentials: "same-origin",
    redirect: "manual",
  });
  if (!isFile(res, "image/svg+xml")) throw new Error(`download ${res.status}`);
  const name = (servedName(res) ?? "artifact.svg").replace(/\.svg$/, ".png");
  const svg = await res.text();
  const box = /viewBox="0 0 (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"/.exec(svg);
  const w = Number(box?.[1] ?? 760);
  const h = Number(box?.[2] ?? 420);
  // Fixed size instead of width="100%" (an image has no container to fill); dark text on white.
  const sized = svg
    .replace(/^<svg /, `<svg width="${w}" height="${h}" color="#23211d" `)
    .replace(' width="100%"', "");
  const url = URL.createObjectURL(new Blob([sized], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = 2;
    const canvas = document.createElement("canvas");
    canvas.width = w * scale;
    canvas.height = h * scale;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("no canvas");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("no png"))), "image/png"),
    );
    return { blob, name };
  } finally {
    URL.revokeObjectURL(url);
  }
}

const EXPORT_TYPES: Record<ArtifactExportFormat, string> = { png: "image/png", pdf: "application/pdf" };

/**
 * Only the file itself counts: exactly 200 with the expected type. An expired session or gate answers with a
 * redirect to a login page (refused: `redirect: "manual"` gives an opaque response) or an HTML/JSON error —
 * never saved as a .png/.pdf.
 */
function isFile(res: Response, type: string): boolean {
  if (res.type === "opaqueredirect" || res.status !== 200) return false;
  const got = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  return got === type;
}

/** The server's isolated renderer (#51): the file, or an error with the server's code. */
async function serverExport(id: string, version: number, format: ArtifactExportFormat): Promise<Exported> {
  const res = await fetch(artifactExportPath(id, version, format), {
    credentials: "same-origin",
    redirect: "manual",
  });
  if (!isFile(res, EXPORT_TYPES[format])) throw new Error(`export ${res.status}`);
  return {
    blob: await res.blob(),
    name: servedName(res) ?? `artifact.${format}`,
    cut: res.headers.has(ARTIFACT_CUT_HEADER),
  };
}

/** Said once the browser is given a cut PNG to save (#706): what to take instead (an SVG has no PDF). */
const cutText = (kind: ArtifactKind) =>
  `방금 받은 PNG에 다 들어가지 않았어요. ${
    ARTIFACT_EXPORTS[kind].includes("pdf") ? "PDF로 받아" : "원본을 내려받아"
  } 보세요.`;

export type ArtifactViewer = ReturnType<typeof useArtifactViewer>;

/** Who holds the chosen version: the artifact page keeps it in the address (`?v=`); undefined = the newest. */
export type VersionControl = {
  version: number | undefined;
  setVersion: (v: number | undefined) => void;
  /**
   * `version` is an explicit pin (`?v=N`, e.g. an answer's finance chart, #306): when the artifact no longer has it for
   * this viewer (gone, or outside their share), a notice — never another version in its place.
   */
  pinned?: boolean;
};

/**
 * One artifact as a viewer shows it. The chosen version is the viewer's own, or `control`'s (the panel's address).
 * Nothing chosen (or a version that does not exist) shows the newest one and follows it: a later edit shows at once.
 */
/**
 * Follows access to the artifact and the version on screen (#29, `GET /api/artifacts/:id/access?version=`): for the
 * owner the stream ends at once (`owner`); for someone it is shared with it stays open (`ready`).
 * - `revoked` — or, after `ready` (or once the artifact was shown), a stream that ended and cannot come back
 *   (403/404 on reconnect) — means no share shows it any more: `onLost`.
 * - `scope` means a share went but another still shows the artifact, without the version on screen (review #117):
 *   everything cached of the artifact is reset, so the frame goes and only the allowed versions are fetched again.
 * Someone never allowed (whose page never showed it) gets 403 at once and keeps the page's own "no permission" answer.
 */
export function useAccessWatch(
  id: string,
  opts: {
    shown: boolean;
    version: number | undefined;
    lost: boolean;
    onLost: () => void;
    /** The server said the caller owns it (the "가족에게 공유" button shows for the owner only). */
    onOwner?: () => void;
  },
): void {
  const qc = useQueryClient();
  const shownRef = useRef(opts.shown);
  const onLostRef = useRef(opts.onLost);
  const onOwnerRef = useRef(opts.onOwner);
  useEffect(() => {
    shownRef.current = opts.shown;
    onLostRef.current = opts.onLost;
    onOwnerRef.current = opts.onOwner;
  });
  const { lost, version } = opts;
  useEffect(() => {
    if (lost || typeof EventSource === "undefined") return;
    const q = version === undefined ? "" : `?version=${version}`;
    const es = new EventSource(`/api/artifacts/${encodeURIComponent(id)}/access${q}`);
    // The stream's own headers cannot be read: its server's build is asked for when it (re)connects (#262).
    es.addEventListener("open", onStreamOpen);
    let owner = false;
    // Lost only means something once it was had: someone never allowed sees the page's own refusal instead.
    let had = false;
    es.addEventListener("ready", () => {
      had = true;
    });
    es.addEventListener("owner", () => {
      owner = true;
      es.close();
      onOwnerRef.current?.();
    });
    es.addEventListener("scope", () => {
      es.close();
      // The version on screen is no longer shared: drop it (and every cached version) and load what still is.
      void qc.resetQueries({ queryKey: artifactKey(id) });
    });
    const gone = () => {
      es.close();
      onLostRef.current();
      // Nothing of it stays in the page's cache: the frame goes, and no cached version can be shown again.
      qc.removeQueries({ queryKey: artifactKey(id) });
    };
    es.addEventListener("revoked", gone);
    es.onerror = () => {
      if ((had || shownRef.current) && !owner && es.readyState === EventSource.CLOSED) gone();
    };
    return () => es.close();
  }, [id, lost, version, qc]);
}

export function useArtifactViewer(id: string, control?: VersionControl) {
  const qc = useQueryClient();
  const key = artifactKey(id);
  const [revoked, setRevoked] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const query = useQuery({
    queryKey: key,
    queryFn: () => artifacts.get(id),
    retry: false,
    enabled: !revoked,
    // Re-read in confirmation rounds below, never on the cache's own schedule.
    staleTime: 0,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  });

  if (query.isSuccess && !loaded) setLoaded(true);
  const data = query.data;
  const [own, setOwn] = useState<number | undefined>();
  const chosen = control ? control.version : own;
  const setPicked = control ? control.setVersion : setOwn;
  const picked = data?.versions.some((v) => v.version === chosen) ? chosen : undefined;
  // A pinned version the viewer no longer has: a notice in its place, never the newest instead (#306 review).
  const missing = !!data && !!control?.pinned && chosen !== undefined && picked === undefined;
  const [exporting, setExporting] = useState<ArtifactExportFormat | undefined>();
  const [exportError, setExportError] = useState<string | undefined>();
  /** The PNG just saved ends at the height limit (#706). */
  const [exportCut, setExportCut] = useState(false);
  const revert = useMutation({
    mutationFn: (version: number) => artifacts.revert(id, version),
    onSuccess: (d) => {
      qc.setQueryData(key, d);
      // The list names the newest version (its kind, its number): read again too (#386).
      void qc.invalidateQueries({ queryKey: MY_ARTIFACTS_KEY });
      setPicked(undefined);
    },
  });
  const version = data && !missing ? (picked ?? data.latestVersion) : undefined;
  // Never trusted from the cache (#306 replan RX2): on mount, window focus, the tab shown again and back online, a
  // round cancels any read on its way and reads the detail again; the title and the body show only once the current
  // round's own read succeeded (`confirmed`), so a document or title from before a rescrub is not shown again.
  // A detail read on its way before this page mounted (a card's, another screen's) may carry what was true before a
  // rescrub: the first round never takes it (#306 review).
  const [readBeforeMount] = useState(() => qc.getQueryState(key)?.fetchStatus === "fetching");
  const check = useRounds(
    // The first round joins the read this page starts as it mounts (one read, not two) unless one was on its way
    // before; any later round cancels a read on its way and reads again.
    ({ n, current, signal }) =>
      readFresh(qc, key, () => artifacts.get(id), n === 1 && !readBeforeMount, current, signal),
    // Confirmed for this artifact **and version**: another version is a resume round, and nothing confirmed for the
    // one before shows for it, from its first render on (#306 review).
    // An explicit pin (`?v=N`) is the key from the first round on: no round for an unknown version first.
    { enabled: !revoked, key: `${id}:${(control?.pinned ? control.version : version) ?? "-"}` },
  );
  // A detail read paused offline (an invalidation, a run followed) is not a confirmation either (#306 review): the title
  // is the fixed one and the body hidden until a round succeeds again (back online).
  const confirmed = check.confirmed && !query.isError && query.fetchStatus !== "paused";
  const [owner, setOwner] = useState(false);
  useAccessWatch(id, {
    shown: loaded,
    version,
    lost: revoked,
    onLost: () => setRevoked(true),
    onOwner: () => setOwner(true),
  });
  const info = data?.versions.find((v) => v.version === version);
  // A fixed title until the detail is confirmed again (a title masked since must not show from the cache).
  const title = confirmed ? (info?.title ?? data?.title ?? "") : "아티팩트";
  // A chart's PNG is drawn here first; the server renders it only when that fails. Everything else is the server's.
  const exportAs = async (format: ArtifactExportFormat) => {
    if (!data || version === undefined) return;
    setExporting(format);
    setExportError(undefined);
    setExportCut(false);
    try {
      let file: Exported | undefined;
      if (format === "png" && data.kind === "chart")
        file = await captureChartPng(data.id, version).catch(() => undefined);
      file ??= await serverExport(data.id, version, format);
      saveBlob(file.blob, file.name);
      setExportCut(!!file.cut);
    } catch {
      setExportError(`${format.toUpperCase()} 파일을 만들지 못했어요. 잠시 뒤 다시 해 보세요.`);
    } finally {
      setExporting(undefined);
    }
  };
  // A pick goes back to "follow the newest" when it is the newest.
  const pick = (v: number) => setPicked(data && v === data.latestVersion ? undefined : v);
  return {
    // Access lost (#29): nothing of the artifact is shown any more.
    revoked,
    /** The caller owns it, said by the access stream and by the detail both: sharing is offered (#52, #646). */
    owner: owner && !!data?.mine,
    data: revoked ? undefined : data,
    error: query.error,
    version,
    /** The pinned version is not (or no longer) there for this viewer. */
    missing,
    /** The detail was read after the screen last came back: the body may show what it names. */
    confirmed,
    title,
    pick,
    revert,
    exporting,
    exportError,
    exportCut,
    exportAs,
  };
}

/**
 * "크게 보기" (#478): the app shows the HTML artifact's own frame alone — the document cannot by itself, and its sandbox
 * stays as it is —, with the keys going to it at once. Refused, nothing changes. Escape: `ArtifactPage`.
 * `framed`: the frame is there. Until it is, the button waits in its place — not `disabled`, which would drop the focus.
 * Held while the frame comes, a press is any button's: the mouse and Space count when let go, Enter only by its repeats.
 * A frame only checked again (hidden) is there: the first press is heard.
 */
function FullViewButton({ framed }: { framed: boolean }) {
  const open = async () => {
    const frame = document.querySelector<HTMLIFrameElement>("iframe.artifact-frame");
    try {
      await frame?.requestFullscreen();
      frame?.focus();
    } catch {
      // The page stays as it was.
    }
  };
  return (
    <button
      type="button"
      aria-disabled={!framed || undefined}
      onClick={framed ? () => void open() : undefined}
      data-testid="artifact-full"
    >
      크게 보기
    </button>
  );
}

/** Version picker, full view, downloads (original, HTML), PNG/PDF export, other formats, sharing and revert. */
export function ArtifactToolbar({ v, framed }: { v: ArtifactViewer; framed: boolean }) {
  const { data, version } = v;
  if (v.revoked || !data || version === undefined) return null;
  // A redacted version (#53 review) has nothing to download, export or restore.
  const redacted = isRedactedVersion(v);
  const motion = !redacted && !!versionOnScreen(v)?.motion;
  // The menu keeps its place while the detail is read again (#563): gone, it took the press that brought the focus back
  // from the frame with it, or moved the buttons beside it from under one. What is in it waits for that read (`ready`).
  const asks = redacted ? [] : convertAsks(data, v.owner);
  return (
    <>
      <div className="artifact-bar row">
        <label>
          버전{" "}
          <select
            value={version}
            onChange={(e) => v.pick(Number(e.target.value))}
            data-testid="artifact-version"
          >
            {[...data.versions].reverse().map((x) => (
              <option key={x.version} value={x.version}>
                v{x.version}
                {x.revertedFrom ? ` (v${x.revertedFrom} 복원)` : ""}
                {x.version === data.latestVersion ? " · 최신" : ""}
                {x.redacted ? " · 가림" : ""}
              </option>
            ))}
          </select>
        </label>
        {/* What may come late (the menu, then the owner's buttons, the revert on a line of its own) stands after what is
            there from the start, and moves none of it (#601). */}
        {data.kind === "html" &&
          !redacted &&
          typeof document !== "undefined" &&
          document.fullscreenEnabled && <FullViewButton framed={framed} />}
        {data.kind !== "document" && !redacted && (
          <span className="row">
            <a
              href={artifactDownloadPath(data.id, version)}
              download
              data-testid="artifact-download"
              title="원본 파일"
            >
              {data.kind === "html" ? "HTML 내려받기" : "원본 내려받기"}
            </a>
            {motion && <span className="small muted">앱 밖에서는 MP4로 보세요</span>}
            {ARTIFACT_HTML_DOWNLOAD.has(data.kind) && (
              <a
                href={artifactDownloadPath(data.id, version, "html")}
                download
                data-testid="artifact-download-html"
              >
                HTML
              </a>
            )}
          </span>
        )}
        {(redacted ? [] : ARTIFACT_EXPORTS[data.kind]).map((format) => (
          <button
            key={format}
            type="button"
            disabled={!!v.exporting}
            onClick={() => void v.exportAs(format)}
            data-testid={`artifact-export-${format}`}
          >
            {v.exporting === format ? "만드는 중…" : format.toUpperCase()}
          </button>
        ))}
        {data.mp4 && motion && <Mp4Button key={`${data.id}:${version}`} id={data.id} version={version} />}
        {asks.length > 0 && <ConvertMenu data={data} version={version} asks={asks} ready={v.confirmed} />}
        {v.owner && (
          // The title as confirmed again (a fixed one until then, #306 review).
          <ShareButton item={{ kind: "artifact", id: data.id, title: v.title }} className="small ghost" />
        )}
        {v.owner && !redacted && data.kind !== "document" && (
          <PublicLinkButton artifactId={data.id} version={version} title={v.title} className="small ghost" />
        )}
        {version !== data.latestVersion && !redacted && (
          <div className="old-version">
            <button
              type="button"
              disabled={v.revert.isPending}
              onClick={() => v.revert.mutate(version)}
              data-testid="artifact-revert"
            >
              이 버전으로 되돌리기
            </button>
          </div>
        )}
      </div>
      {v.exportError && (
        <p role="alert" className="small" data-testid="artifact-export-error">
          {v.exportError}
        </p>
      )}
      {v.exportCut && (
        <p role="alert" className="small" data-testid="artifact-export-cut">
          {cutText(data.kind)}
        </p>
      )}
      {v.revert.isError && (
        <p role="alert" className="small">
          {/* An answer this page cannot read is not a failed revert: it says why (another build: reload, #262). */}
          {v.revert.error instanceof ResponseReadError ? errorText(v.revert.error) : "되돌리지 못했어요."}
        </p>
      )}
    </>
  );
}

/**
 * A `document` artifact (#49): the generated file it names, as a download of the original (#22's route — owner
 * only, never shown inline). The preview comes with the file viewer (#24).
 */
function DocumentBody({
  id,
  version,
  hash,
  confirmed,
}: {
  id: string;
  version: number;
  /** The version's content hash as last checked: a rescrubbed reference is read again (#306 review). */
  hash: string;
  /** The detail was read again since the screen came back: only then is the file's name shown. */
  confirmed: boolean;
}) {
  // Its own key: the cached value is the document reference, not the version's content.
  const query = useQuery({
    queryKey: [...artifactKey(id), "v", version, "document", hash],
    queryFn: () => artifacts.document(id, version),
    retry: false,
  });
  const ref = confirmed ? query.data : undefined;
  return (
    <div className="empty">
      {ref ? (
        <p>
          <a href={files.url(ref.fileId)} download data-testid="document-download">
            📄 {ref.name} 내려받기
          </a>
        </p>
      ) : (
        <p>
          {!query.isError || !confirmed
            ? "문서를 불러오는 중이에요."
            : query.error instanceof ResponseReadError
              ? errorText(query.error) // an answer (or its document reference) this page cannot read (#262)
              : "문서를 불러오지 못했어요."}
        </p>
      )}
      <p className="muted small">문서 미리보기는 준비 중이에요.</p>
    </div>
  );
}

/** Backticks enough to fence `text` (one more than its longest run, at least three). */
export function fenceFor(text: string): string {
  // A loop, not Math.max(...runs): a long text has more runs than a call can take arguments (review #175).
  let longest = 0;
  let run = 0;
  for (let i = 0; i < text.length; i++) {
    run = text.charCodeAt(i) === 96 ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  return "`".repeat(Math.max(3, longest + 1));
}

/** Code as one fenced block (the fence computed once). */
export const fenced = (content: string, lang: string) => {
  const fence = fenceFor(content);
  return `${fence}${lang}\n${content}\n${fence}`;
};

/**
 * A markdown or code artifact (#172), rendered by the app with the chat's markdown renderer — the same policy as a
 * reply (FR-3.2): raw HTML is text, links only http(s)/mailto/in-page and open in a new tab, images are links (no
 * request), KaTeX without `trust`. Nothing of it runs: no frame needed. Code is one fenced block, highlighted. The
 * text comes from the version's JSON (`GET /api/artifacts/:id/versions/:v`), cached under the artifact's key: a lost
 * share (#29) drops it with the rest.
 */
function TextBody({
  id,
  version,
  kind,
  language,
  hash,
  hidden,
  report,
}: {
  id: string;
  version: number;
  kind: "markdown" | "code";
  language: string | null;
  /** The version's content hash as last checked: a rescrubbed version is read again (#306 review). */
  hash: string;
  /** The detail is being read again: nothing of the version is shown meanwhile. */
  hidden: boolean;
  /** A 깊이 조사 report: the same text in its frame (#386, `.artifact-doc.report`). */
  report: boolean;
}) {
  const query = useQuery({
    queryKey: [...artifactKey(id), "v", version, hash],
    queryFn: () => artifacts.version(id, version),
    retry: false,
  });
  if (query.isError)
    return (
      <div className="empty" role="alert">
        <p>{artifactErrorText(query.error)}</p>
      </div>
    );
  if (!query.data) return <div className="empty muted">불러오는 중…</div>;
  const content = query.data.content;
  const lang = language && /^[a-z0-9+#._-]+$/.test(language) ? language : "";
  const text = kind === "markdown" ? content : fenced(content, lang);
  return (
    <div
      className={report ? "artifact-doc report" : "artifact-doc"}
      data-testid="artifact-text"
      data-kind={kind}
      data-version={version}
      style={hidden ? { visibility: "hidden" } : undefined}
    >
      <RichText text={text} visual={kind === "markdown"} />
    </div>
  );
}

/** Whether the version on screen is redacted (#53 review: its content is never loaded). */
const isRedactedVersion = (v: Pick<ArtifactViewer, "data" | "version">) =>
  !!v.data?.versions.find((x) => x.version === v.version)?.redacted;

/** The version on screen, as the list of versions has it. */
export const versionOnScreen = (v: Pick<ArtifactViewer, "data" | "version">) =>
  v.data?.versions.find((x) => x.version === v.version);
/** Whether it is a 깊이 조사 report (#386: its frame). */
export const isReportVersion = (v: Pick<ArtifactViewer, "data" | "version">) => !!versionOnScreen(v)?.report;

/**
 * The chosen version: markdown and code rendered by the app, the sandboxed frame for the rest, or the document's
 * download — or the notice of a redacted version (nothing of it is requested).
 */
export function ArtifactBody({ v, generation }: { v: ArtifactViewer; generation: number }) {
  const { data, version } = v;
  if (v.revoked) return <ArtifactRevoked />;
  if (!data || version === undefined) return null;
  if (isRedactedVersion(v)) return <ArtifactRedacted v={v} />;
  if (data.kind === "document")
    return (
      <DocumentBody
        id={data.id}
        version={version}
        hash={data.versions.find((x) => x.version === version)?.contentHash ?? ""}
        confirmed={v.confirmed}
      />
    );
  if (data.kind === "markdown" || data.kind === "code")
    return (
      <TextBody
        key={`${data.id}:${version}`}
        id={data.id}
        version={version}
        kind={data.kind}
        language={data.versions.find((x) => x.version === version)?.language ?? data.language}
        hash={data.versions.find((x) => x.version === version)?.contentHash ?? ""}
        hidden={!v.confirmed}
        report={isReportVersion(v)}
      />
    );
  const frame = (
    <OriginalFrame
      id={data.id}
      version={version}
      title={v.title}
      generation={generation}
      confirmed={v.confirmed}
    />
  );
  return versionOnScreen(v)?.motion ? <div className="motion-stage">{frame}</div> : frame;
}

/**
 * The sandboxed original of a version (#306 review): a new frame whenever the version's content hash or title changes
 * as confirmed (compared in memory — nothing of them goes into the address; the original is `no-store`), so a
 * document from before a rescrub (the page shows the title too) never stays on screen; none before the first
 * confirmation, and hidden while a check runs.
 */
function OriginalFrame({
  id,
  version,
  title,
  generation,
  confirmed,
}: {
  id: string;
  version: number;
  title: string;
  /** `useGeneration`'s: 0 while there is no frame to show. */
  generation: number;
  confirmed: boolean;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  // Hidden while it is checked, it cannot have the focus: in full view (#478) it gets it once it shows again.
  useEffect(() => {
    if (confirmed && frame.current && document.fullscreenElement === frame.current) frame.current.focus();
  }, [confirmed]);
  if (!generation) return <div className="empty muted">불러오는 중…</div>;
  return (
    <iframe
      key={`${id}:${version}:${generation}`}
      ref={frame}
      className="artifact-frame"
      title={title}
      src={artifactRawPath(id, version)}
      style={confirmed ? undefined : { visibility: "hidden" }}
      sandbox={ARTIFACT_SANDBOX}
      referrerPolicy="no-referrer"
      data-testid="artifact-frame"
      data-version={version}
    />
  );
}

/**
 * The page's body under its top bar. A lost share comes first (#29, review #117): the viewer has no data then, which
 * must not read as "loading".
 */
export function ViewerBody({ v }: { v: ArtifactViewer }) {
  if (v.revoked) return <ArtifactRevoked />;
  if (v.error)
    return (
      <div className="empty" role="alert">
        <p>{artifactErrorText(v.error)}</p>
      </div>
    );
  if (!v.data) return <div className="empty muted">불러오는 중…</div>;
  if (v.missing)
    return (
      <div className="empty" role="alert" data-testid="artifact-version-missing">
        <p>이 버전은 볼 수 없어요. 지워졌거나 더 이상 나에게 공유되지 않아요.</p>
      </div>
    );
  return <ShownVersion v={v} />;
}

/** The toolbar and the version under it, which both follow whether its frame is there (#478 "크게 보기"). */
function ShownVersion({ v }: { v: ArtifactViewer }) {
  const shown = isRedactedVersion(v) ? undefined : v.data?.versions.find((x) => x.version === v.version);
  // The artifact and version are part of what is confirmed: a restored version with the same title and content is
  // still another frame, made only once it is confirmed (#306 review). A redacted one ends the frame before it at once.
  const signature = shown ? `${v.data!.id}:${v.version}\u0000${shown.contentHash}\u0000${shown.title}` : "";
  const made = useGeneration(signature, v.confirmed || !signature);
  const generation = signature ? made : 0;
  return (
    <>
      <ArtifactToolbar v={v} framed={generation > 0} />
      <ArtifactBody v={v} generation={generation} />
    </>
  );
}

/** What replaces a redacted version (#53 review): no frame, nothing of it is requested. */
export function ArtifactRedacted({ v }: { v: Pick<ArtifactViewer, "data" | "version"> }) {
  const info = v.data?.versions.find((x) => x.version === v.version);
  return (
    <div className="empty" role="alert" data-testid="artifact-redacted">
      <p>{info?.rewritable ? artifactRewriteNotice(v.data!.id, info.version) : ARTIFACT_REDACTED_NOTICE}</p>
    </div>
  );
}

/** What replaces a shared artifact once the share no longer shows it (#29): the frame is gone. */
export function ArtifactRevoked() {
  return (
    <div className="empty" role="alert" data-testid="artifact-revoked">
      <p>공유가 꺼졌거나 더 이상 나에게 공유되지 않아요.</p>
      <p className="muted small">{SHARE_REVOKE_NOTICE}</p>
    </div>
  );
}
