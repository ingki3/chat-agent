import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT } from "../../src/config.js";

/**
 * The diagram bundle as the app's build makes it (`vite.frame.config.ts`), into a folder of its own: the tests' machine
 * may have no build (CI's test shards make none), or an old one. The shared package from its source, for the same reason.
 */
export async function buildDiagramBundle(): Promise<string> {
  const { build } = await import("vite");
  const web = path.join(REPO_ROOT, "apps", "web");
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-diagram-bundle-"));
  try {
    await build({
      root: web,
      configFile: path.join(web, "vite.frame.config.ts"),
      logLevel: "error",
      resolve: {
        alias: {
          "@agentlee/shared/visual-palette": path.join(REPO_ROOT, "packages/shared/src/visual/palette.ts"),
        },
      },
      build: { outDir },
    });
    return fs.readFileSync(path.join(outDir, "mermaid-frame.js"), "utf8");
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}
