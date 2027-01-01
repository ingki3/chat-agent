import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { TEST_ENV, noExternalKeys } from "./apps/server/test/setup/no-external-keys.js";
import { PRODUCTION_SETTINGS } from "./apps/server/test/setup/production-settings.js";

// No external key reaches the e2e run (#312, S3): emptied as this config loads — the workers start without them — and
// given empty to the server below (dotenv told not to override them), which refuses to start with one (`loadConfig`).
noExternalKeys();

const PORT = Number(process.env.E2E_PORT ?? 3100);
/** Backups (#37) never go into the repository: a throwaway folder in the system temp dir, emptied per run. */
const BACKUP_DIR = path.join(os.tmpdir(), `agentlee-e2e-backups-${PORT}`);

/** Tests that load the server for seconds: run in projects of their own, after the others (see `projects`). */
const HEAVY = /@heavy/;
/**
 * CI (#219) runs the heavy projects in a job of their own, on a server of their own: they then need only the setup.
 * Locally, and in one run, they wait for desktop and mobile instead. (A shard keeps a dependency's tests whole, so
 * with desktop and mobile as dependencies every shard would run all of them.)
 */
const HEAVY_DEPS = process.env.E2E_HEAVY_ALONE === "1" ? ["setup"] : ["desktop", "mobile"];

/**
 * 회의록 모드's meeting-tab capture (#277, e2e/meeting-tab.spec.ts): a browser of its own. The full Chromium (the
 * headless shell refuses tab capture), the tab chosen by its title (no picker), the microphone a synthetic tone file
 * (never the fake device's picker answer — with it, a share would be a fake screen). Playwright's `--mute-audio`
 * silences the captured tab too: it is dropped, and `--disable-audio-output` keeps every sound off the speakers.
 */
const MEETING_TAB_TITLE = "MEETING-TAB-E2E";
const MEETING_TAB_SPEC = /meeting-tab\.spec\.ts/;
/**
 * The system's sound (#301, e2e/meeting-system.spec.ts): the opposite options — the browser answers the share itself
 * with a fake screen whose sound is the same tone file — so a browser, and a project, of its own.
 */
const MEETING_SYSTEM_SPEC = /meeting-system\.spec\.ts/;
const MEETING_SHARE_SPECS = [MEETING_TAB_SPEC, MEETING_SYSTEM_SPEC];
const FAKE_MIC = path.join(os.tmpdir(), "agentlee-e2e-mic-330hz-v1.wav");
/** Five minutes of a 330 Hz tone at -10 dBFS, 16 kHz mono (made once; every run of the project reads the same file). */
function fakeMic(): string {
  const rate = 16_000;
  const n = rate * 300;
  const size = 44 + n * 2;
  if (fs.existsSync(FAKE_MIC) && fs.statSync(FAKE_MIC).size === size) return FAKE_MIC;
  const b = Buffer.alloc(size);
  b.write("RIFF", 0);
  b.writeUInt32LE(size - 8, 4);
  b.write("WAVE", 8);
  b.write("fmt ", 12);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++)
    b.writeInt16LE(Math.round(10_362 * Math.sin((2 * Math.PI * 330 * i) / rate)), 44 + i * 2);
  // Written whole, then moved into place: a worker reading it never sees half a file.
  const tmp = `${FAKE_MIC}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, b);
  fs.renameSync(tmp, FAKE_MIC);
  return FAKE_MIC;
}

// Runs against the production build (pnpm build first). One port for UI + API, as in production.
export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // Principle T7 (#377): no test is retried by itself — a failure shows; the failed job is re-run by hand, once.
  retries: 0,
  // In CI also every test's time, for the run summary and the shard's log (#377, principle T6).
  reporter: process.env.CI
    ? [["github"], ["html", { open: "never" }], ["json", { outputFile: "e2e-results.json" }]]
    : "list",
  use: { baseURL: `http://127.0.0.1:${PORT}`, trace: "retain-on-failure" },
  projects: [
    // Creates the admin through the first-run screen and the family accounts; everything else depends on it.
    { name: "setup", testMatch: /first-run\.setup\.ts/, use: { ...devices["Desktop Chrome"] } },
    {
      name: "desktop",
      use: { ...devices["Desktop Chrome"] },
      dependencies: ["setup"],
      grepInvert: HEAVY,
      testIgnore: MEETING_SHARE_SPECS,
    },
    {
      name: "mobile",
      use: { ...devices["Pixel 7"] },
      dependencies: ["setup"],
      grepInvert: HEAVY,
      testIgnore: MEETING_SHARE_SPECS,
    },
    // Tests tagged @heavy keep the one server busy for seconds (e.g. a reply with 30 real citation calls, #150):
    // they run after everything else, so the timing-sensitive specs (streaming, scrolling) never share the server
    // with them.
    {
      name: "desktop-heavy",
      use: { ...devices["Desktop Chrome"] },
      dependencies: HEAVY_DEPS,
      grep: HEAVY,
      testIgnore: MEETING_SHARE_SPECS,
    },
    {
      name: "mobile-heavy",
      use: { ...devices["Pixel 7"] },
      dependencies: HEAVY_DEPS,
      grep: HEAVY,
      testIgnore: MEETING_SHARE_SPECS,
    },
    // The meeting-tab capture (#277): after desktop and mobile as the heavy ones (it never shares the server's one
    // recording with e2e/meeting.spec.ts); in CI, in a job of its own (E2E_HEAVY_ALONE=1, ci.yml).
    {
      name: "meeting-tab",
      testMatch: MEETING_TAB_SPEC,
      dependencies: HEAVY_DEPS,
      use: {
        ...devices["Desktop Chrome"],
        channel: "chromium",
        launchOptions: {
          ignoreDefaultArgs: ["--mute-audio"],
          args: [
            "--disable-audio-output",
            "--autoplay-policy=no-user-gesture-required",
            `--auto-select-tab-capture-source-by-title=${MEETING_TAB_TITLE}`,
            "--use-fake-device-for-media-stream",
            `--use-file-for-fake-audio-capture=${fakeMic()}%noloop`,
          ],
        },
      },
    },
    // After it, on the same server (one recording at a time).
    {
      name: "meeting-system",
      testMatch: MEETING_SYSTEM_SPEC,
      dependencies: ["meeting-tab"],
      use: {
        ...devices["Desktop Chrome"],
        channel: "chromium",
        launchOptions: {
          ignoreDefaultArgs: ["--mute-audio"],
          args: [
            "--disable-audio-output",
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
            `--use-file-for-fake-audio-capture=${fakeMic()}%noloop`,
          ],
        },
      },
    },
  ],
  webServer: {
    // Production mode requires a master key: create a throwaway one for the e2e run.
    // Fresh data every run: the first-run (admin setup) screen only exists while there are no users.
    command: `rm -rf .e2e "${BACKUP_DIR}" && node apps/server/dist/cli/keygen.js && node apps/server/dist/index.js`,
    url: `http://127.0.0.1:${PORT}/api/health`,
    env: {
      ...TEST_ENV,
      NODE_ENV: "production",
      // Production mode is refused without a public address and an admin email of its own (#401).
      ...PRODUCTION_SETTINGS,
      PORT: String(PORT),
      DATA_DIR: "./.e2e/data",
      MASTER_KEY_PATH: "./.e2e/master.key",
      BACKUP_DIR,
      // Scripted runtime so streaming can be tested end to end.
      FAKE_RUNTIME: "1",
      // …also as "Codex", so a runtime switch runs end to end (#53, e2e/runtime-switch.spec.ts).
      FAKE_RUNTIME_CODEX: "1",
      // A meeting's final pass and minutes wait at gates the meeting e2e releases (#273 stage ④, e2e/meeting.spec.ts).
      FAKE_MEETING_HOLD: "1",
      // A `hold-…` file's extraction waits 30 s (#372 C7(b): a zip is unpacked without waiting for it).
      FAKE_EXTRACT_HOLD: "1",
      // The map frame loads the scripted stand-in of Naver's map script from this server (#362) — never Naver.
      FAKE_MAP_SDK: "1",
      // Production mode with the scripted runtimes is refused unless this says it is the e2e run.
      FAKE_RUNTIME_IN_PRODUCTION: "e2e",
      // Public artifact links (#204, e2e/public-links.spec.ts).
      PUBLIC_LINKS_ENABLED: "1",
      // 토론 (#665, e2e/discussion.spec.ts): off unless 1.
      DISCUSSION_ENABLED: "1",
    },
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
