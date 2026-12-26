import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONFIG_REFUSED,
  FRAME_RENDER,
  FRAME_RESULT,
  MAX_SOURCE,
  MAX_SVG,
} from "../src/chat/mermaid-config.js";

/**
 * The bundle's function for the PDF export (#183), mermaid itself replaced: what it draws and what it refuses. The real
 * bundle in the real browser: apps/server/test/artifact-export.test.ts.
 */
const mermaid = vi.hoisted(() => ({ initialize: vi.fn(), parse: vi.fn(), render: vi.fn() }));
vi.mock("mermaid", () => ({ default: mermaid }));

const SVG = (body = "") => `<svg id="x" width="100%" viewBox="0 0 120.5 80">${body}</svg>`;
const host = { replaceChildren: vi.fn() };
let drawForExport: (typeof import("../src/mermaid-frame/main.js"))["drawForExport"];

beforeEach(async () => {
  vi.stubGlobal("window", { addEventListener: vi.fn() });
  vi.stubGlobal("document", { getElementById: (id: string) => (id === "host" ? host : null) });
  mermaid.parse.mockResolvedValue({ diagramType: "flowchart-v2", config: {} });
  mermaid.render.mockResolvedValue({ svg: SVG() });
  ({ drawForExport } = await import("../src/mermaid-frame/main.js"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("the app's frame (#182), over the same drawing", () => {
  it("answers each request: the picture, a config refused, mermaid's error — ready for the next one", async () => {
    const postMessage = vi.fn();
    const addEventListener = vi.fn();
    vi.stubGlobal("window", { __agentleeAppOrigin: "https://app.invalid", addEventListener });
    vi.stubGlobal("parent", { postMessage });
    vi.resetModules();
    await import("../src/mermaid-frame/main.js");
    const ask = async (id: number) => {
      const data = { type: FRAME_RENDER, id, text: "flowchart LR", dark: true };
      const n = postMessage.mock.calls.length;
      addEventListener.mock.calls[0]![1]({ source: parent, origin: "https://app.invalid", data });
      await vi.waitFor(() => expect(postMessage.mock.calls.length).toBe(n + 1));
      return postMessage.mock.lastCall;
    };
    const answer = (id: number, m: object) => [{ type: FRAME_RESULT, id, ...m }, "https://app.invalid"];
    expect(await ask(1)).toEqual(answer(1, { svg: SVG() }));
    expect(mermaid.initialize.mock.lastCall![0]).toMatchObject({ themeVariables: { darkMode: true } });
    mermaid.parse.mockResolvedValueOnce({ config: { theme: "dark" } });
    expect(await ask(2)).toEqual(answer(2, { error: CONFIG_REFUSED }));
    mermaid.render.mockRejectedValueOnce(new Error("Parse error"));
    expect(await ask(3)).toEqual(answer(3, { error: "Parse error" }));
    expect(await ask(4)).toEqual(answer(4, { svg: SVG() }));
    expect(host.replaceChildren).toHaveBeenCalledTimes(4);
  });
});

describe("drawForExport (#183)", () => {
  it("draws the cleaned source with the app's light config, as an SVG fit for an image", async () => {
    const drawn = await drawForExport(
      "---\ntitle: x\n---\n%%{init: {'theme':'dark'}}%%\nflowchart LR\n A --> B\n",
      3,
    );
    expect(drawn).toEqual({
      svg: `<svg width="121" height="80" xmlns="http://www.w3.org/2000/svg" id="x" viewBox="0 0 120.5 80"></svg>`,
      width: 121,
      height: 80,
      text: "flowchart LR\n A --> B",
    });
    expect(mermaid.initialize.mock.lastCall![0]).toMatchObject({
      securityLevel: "strict",
      maxEdges: 500,
      themeVariables: { darkMode: false },
    });
    expect(mermaid.render).toHaveBeenCalledWith("mmd-3", "flowchart LR\n A --> B", host);
    expect(host.replaceChildren).toHaveBeenCalled();
  });

  it("refuses a config mermaid's own parser still finds: nothing is drawn", async () => {
    mermaid.parse.mockResolvedValue({ diagramType: "flowchart-v2", config: { theme: "dark" } });
    expect(await drawForExport("flowchart LR\n A --> B", 0)).toBeNull();
    expect(mermaid.render).not.toHaveBeenCalled();
  });

  it("nothing for a source that is empty or too long, does not parse, or draws too much", async () => {
    expect(await drawForExport("%%{init: {}}%%", 0)).toBeNull();
    expect(await drawForExport("x".repeat(MAX_SOURCE + 1), 0)).toBeNull();
    expect(mermaid.parse).not.toHaveBeenCalled();
    mermaid.parse.mockRejectedValueOnce(new Error("Parse error"));
    expect(await drawForExport("flowchart LR", 0)).toBeNull();
    const pad = (n: number) => SVG("x".repeat(n - SVG().length));
    mermaid.render.mockResolvedValueOnce({ svg: pad(MAX_SVG + 1) });
    expect(await drawForExport("flowchart LR", 0)).toBeNull();
    mermaid.render.mockResolvedValueOnce({ svg: pad(MAX_SVG) });
    expect(await drawForExport("flowchart LR", 0)).not.toBeNull();
  });
});
