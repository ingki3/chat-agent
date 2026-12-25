import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArtifactDetail, ArtifactExportFormat } from "@agentlee/shared";
import { references } from "../src/api.js";
import { artifactKey, useArtifactViewer } from "../src/artifacts/viewer.js";

/** The PNG/PDF of an artifact is saved under the name the server gave (#292), never one made from the title here. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const disposition = (name: string) =>
  `attachment; filename="x"; filename*=UTF-8''${encodeURIComponent(name)}`;
const file = (type: string, cd: string | undefined, body = "file") =>
  new Response(body, { headers: { "content-type": type, ...(cd ? { "content-disposition": cd } : {}) } });

/** Presses the viewer's export button on an artifact titled "화면의 제목"; `answer` is the server. */
async function saved(
  kind: ArtifactDetail["kind"],
  format: ArtifactExportFormat,
  answer: (url: string) => Response,
): Promise<{ names: string[]; asked: string[] }> {
  const names: string[] = [];
  const asked: string[] = [];
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(url);
    return answer(url);
  });
  vi.stubGlobal(
    "Image",
    class {
      src = "";
      decode = async () => {};
    },
  );
  vi.stubGlobal("document", {
    body: { append() {} },
    createElement: (tag: string) =>
      tag === "canvas"
        ? {
            getContext: () => ({ fillRect() {}, drawImage() {} }),
            toBlob: (done: (b: Blob) => void) => done(new Blob(["png"])),
          }
        : {
            download: "",
            click() {
              names.push(this.download);
            },
            remove() {},
          },
  });
  const v = {
    version: 1,
    contentHash: "h",
    bytes: 1,
    title: "화면의 제목",
    language: null,
    runId: null,
    revertedFrom: null,
    createdAt: 1,
  };
  const qc = new QueryClient();
  qc.setQueryData(artifactKey("a1"), {
    id: "a1",
    conversationId: "c1",
    messageId: null,
    runId: null,
    kind,
    title: v.title,
    language: null,
    latestVersion: 1,
    createdAt: 1,
    updatedAt: 1,
    versions: [v],
  } satisfies ArtifactDetail);
  let viewer: ReturnType<typeof useArtifactViewer> | undefined;
  function Page() {
    viewer = useArtifactViewer("a1");
    return null;
  }
  renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(Page)));
  await viewer!.exportAs(format);
  return { names, asked };
}

describe("the name an export is saved under (#292)", () => {
  it("the server's PNG and PDF: the name it gave, as it is", async () => {
    for (const [format, type] of [
      ["pdf", "application/pdf"],
      ["png", "image/png"],
    ] as const) {
      const name = `서버의 이름; 100% (1).${format}`;
      const r = await saved("html", format, () => file(type, disposition(name)));
      expect(r.names).toEqual([name]);
    }
  });

  it("no name, or one that cannot be read: artifact.<format>", async () => {
    for (const cd of [undefined, "attachment", "attachment; filename*=UTF-8''%E0%A4.pdf"])
      expect((await saved("markdown", "pdf", () => file("application/pdf", cd))).names).toEqual([
        "artifact.pdf",
      ]);
  });

  it("a chart's PNG drawn here: the name of the server's SVG with only its extension changed", async () => {
    const svg = '<svg viewBox="0 0 10 10"></svg>';
    for (const [cd, name] of [
      [disposition("월별.svg 매출.svg"), "월별.svg 매출.png"],
      [disposition("artifact.svg"), "artifact.png"],
      ["attachment", "artifact.png"],
    ] as const) {
      const r = await saved("chart", "png", () => file("image/svg+xml", cd, svg));
      expect(r.names).toEqual([name]);
      // Drawn in the browser: the server's renderer was not asked.
      expect(r.asked).toHaveLength(1);
    }
    // It cannot be drawn: the server's PNG, under the name that came with it.
    const r = await saved("chart", "png", (url) =>
      url.endsWith("/png")
        ? file("image/png", disposition("서버가 그린 것.png"))
        : new Response("", { status: 500 }),
    );
    expect(r.names).toEqual(["서버가 그린 것.png"]);
  });

  it("the references download reads the same header, and keeps its own name for when there is none", async () => {
    for (const [cd, name] of [
      [disposition("참고문헌-APA-2026-12-25.txt"), "참고문헌-APA-2026-12-25.txt"],
      ["attachment", "참고문헌.txt"],
      ["attachment; filename*=UTF-8''%E0%A4.txt", "참고문헌.txt"],
    ] as const) {
      vi.stubGlobal("fetch", async () => file("text/plain", cd));
      expect((await references.download("c1", "apa", false, "txt")).name).toBe(name);
    }
  });
});
