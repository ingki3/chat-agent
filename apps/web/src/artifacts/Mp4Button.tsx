import { useState } from "react";
import { ACCOUNT_HEADER } from "@agentlee/shared";
import { ApiError, errorField, servedName, sessionRefused } from "../api.js";
import { useOutbox, type Outbox } from "../chat/outbox.js";
import { saveBlob } from "../chat/visual/save.js";

/**
 * The MP4 of a moving picture (#758), which may take a minute and a half: asked for as the account whose screen it was
 * pressed on, and saved only while that account is confirmed still (`Outbox.sure`).
 */
export async function saveMp4(
  url: string,
  who: Pick<Outbox, "account" | "sure">,
  save: (file: Blob, res: Response) => void,
): Promise<void> {
  const headers: Record<string, string> = who.account ? { [ACCOUNT_HEADER]: who.account } : {};
  const res = await fetch(url, { credentials: "same-origin", redirect: "manual", headers });
  if (res.status !== 200 || res.headers.get("content-type") !== "video/mp4") {
    const code = errorField(await res.json().catch(() => null));
    sessionRefused(res.status, code, url, who.account ?? undefined);
    throw new ApiError(res.status, code ?? "unknown");
  }
  const file = await res.blob();
  if (!who.sure) throw new ApiError(0, "account_unsure");
  save(file, res);
}

/** Why there is none: by the answer's code, or by its status where what stands between kept the code. */
export function mp4ErrorText(e: unknown): string {
  const { code, status } = e instanceof ApiError ? e : { code: "", status: 0 };
  if (code === "export_busy") return "다른 그림의 MP4를 만들고 있어요. 잠시 뒤 다시 눌러 주세요.";
  if (code === "account_unsure")
    return "로그인을 다시 확인하고 있어 저장하지 않았어요. 잠시 뒤 다시 눌러 주세요.";
  if (status === 504 || status === 413)
    return "그림이 무거워 MP4로 만들지 못했어요. 더 짧거나 단순하게 고쳐 달라고 해 보세요.";
  return "MP4 파일을 만들지 못했어요. 잠시 뒤 다시 해 보세요.";
}

/** One version's "MP4" button; left for another screen of the app, what it asked for is saved all the same. */
export function Mp4Button({ id, version }: { id: string; version: number }) {
  const outbox = useOutbox();
  const [making, setMaking] = useState(false);
  const [error, setError] = useState<string>();
  const make = async () => {
    setMaking(true);
    setError(undefined);
    try {
      await saveMp4(`/a/${encodeURIComponent(id)}/v/${version}/mp4`, outbox, (file, res) =>
        saveBlob(file, servedName(res) ?? "artifact.mp4"),
      );
    } catch (e) {
      setError(mp4ErrorText(e));
    } finally {
      setMaking(false);
    }
  };
  return (
    <>
      <button type="button" disabled={making} onClick={() => void make()} data-testid="artifact-export-mp4">
        {making ? "만드는 중…" : "MP4"}
      </button>
      {error && (
        <p role="alert" className="small mp4-error" data-testid="artifact-mp4-error">
          {error}
        </p>
      )}
    </>
  );
}
