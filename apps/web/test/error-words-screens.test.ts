import { createElement as h, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_MEDIA_SETTINGS } from "@agentlee/shared";
import { MediaAdmin } from "../src/admin/MediaAdmin.js";
import { RuntimesAdmin } from "../src/admin/RuntimesAdmin.js";
import { SystemAdmin } from "../src/admin/SystemAdmin.js";
import { access, admin, ApiError, connections } from "../src/api.js";
import { RuntimeConnections } from "../src/pages/RuntimeConnections.js";
import { UserAdmin } from "../src/UserAdmin.js";
import { FakeElement, stage } from "./helpers/fake-page.js";

/** #570: the two screens that keep a failure and draw it later say what its status said, not its code. */
type Node = FakeElement & { kids: Node[]; nodeValue?: string };
type Props = Record<string, (e?: object) => void>;
let page: ReturnType<typeof stage> | undefined;
afterEach(() => {
  page?.unmount();
  page = undefined;
  vi.restoreAllMocks();
});

async function show(view: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  // React DOM reads a <select>'s options as it mounts.
  Object.assign(FakeElement.prototype, { options: [] });
  page = stage(() => h(QueryClientProvider, { client: qc }, view));
  const doc = page.win.document as unknown as { createTextNode: (s: string) => unknown };
  doc.createTextNode = (s: string) =>
    Object.assign(new FakeElement("span", page!.win.document as never), { nodeType: 3, nodeValue: s });
  Object.assign(page.win, { location: { pathname: "/admin" } });
  const tick = async () => {
    for (let i = 0; i < 4; i++) {
      await page!.caughtUp();
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const all = (n: Node): Node[] => [n, ...n.kids.flatMap(all)];
  const said = (n: Node) =>
    all(n)
      .map((x) => x.nodeValue ?? x.textContent)
      .join("");
  const nodes = () => all(page!.box as unknown as Node);
  /** Does `what` of the element found, as its event would. */
  const act = async (what: string, find: (n: Node) => boolean) => {
    const el = nodes().find(find)! as unknown as Record<string, Props>;
    el[Object.keys(el).find((x) => x.startsWith("__reactProps"))!]![what]!({ preventDefault: () => {} });
    await tick();
  };
  const click = (label: string) => act("onClick", (n) => n.nodeName === "BUTTON" && said(n) === label);
  await tick();
  return { act, click, text: () => said(page!.box as unknown as Node) };
}

it("media settings: a save answered 502 from in front of the server", async () => {
  vi.spyOn(admin, "media").mockResolvedValue({
    key: {
      source: "none",
      last4: null,
      limitUsd: null,
      limitRemainingUsd: null,
      usageUsd: null,
      checkedAt: null,
      generation: "g:1",
    },
    settings: DEFAULT_MEDIA_SETTINGS,
    settingsRevision: "R1",
    youthStrictModeration: true,
    compose: { ready: true, checkedAt: 1 },
  });
  const save = vi.spyOn(admin, "saveMediaSettings").mockRejectedValue(new ApiError(502, "unknown"));
  const s = await show(h(MediaAdmin));
  await s.act("onSubmit", (n) => n.attrs.get("aria-label") === "미디어 생성 설정");
  expect(save).toHaveBeenCalledTimes(1);
  expect(s.text()).toContain("서버가 잠시 답하지 않아요. 잠시 뒤 다시 확인해 주세요.");
  expect(s.text()).not.toContain("unknown");
});

/** The family screen, a deactivation confirmed: what its Access result says. */
async function deactivated() {
  vi.stubGlobal("confirm", () => true);
  vi.spyOn(admin, "users").mockResolvedValue([
    { id: "u2", name: "Test", email: "t@example.com", role: "member", youth: false, active: true },
  ] as never);
  const off = vi.spyOn(admin, "deactivate").mockResolvedValue(undefined as never);
  const s = await show(h(UserAdmin, { selfId: "u1" }));
  await s.click("비활성화");
  return { ...s, off };
}
const preview = {
  mode: "auto",
  revision: "r",
  final: [],
  add: [],
  remove: [],
  drift: null,
  policyName: null,
};

it.each([
  [500, "internal_error", "서버에서 문제가 생겼어요. 잠시 뒤 다시 확인해 주세요."],
  [504, "unknown", "서버의 답이 늦어 결과를 확인하지 못했어요. 잠시 뒤 다시 확인해 주세요."],
])("family accounts: saved, then the Access list answered %i", async (status, code, words) => {
  vi.spyOn(access, "preview").mockResolvedValue(preview as never);
  vi.spyOn(access, "apply").mockRejectedValue(new ApiError(status, code));
  const s = await deactivated();
  await s.click("확인하고 저장·반영");
  expect(s.off).toHaveBeenCalledTimes(1);
  expect(s.text()).toContain(
    `저장했지만 Access에 반영 안 됨 — ${words} 관리자 → Access 탭에서 다시 시도하세요.`,
  );
  expect(s.text()).not.toContain(code);
});

it("family accounts: saved with no preview, nothing more to say", async () => {
  vi.spyOn(access, "preview").mockRejectedValue(new ApiError(502, "unknown"));
  const s = await deactivated();
  expect(s.text()).toContain("Access 목록을 읽지 못했어요(서버가 잠시 답하지 않아요.");
  await s.click("저장");
  expect(s.text()).toContain("저장했지만 Access에 반영 안 됨. 관리자 → Access 탭에서 다시 시도하세요.");
});

/** A connection test (#570 C4): its last result and the one just asked for, on both screens. */
const connection = {
  id: "c1",
  runtime: "codex",
  authType: "api_key",
  label: "L",
  status: "failed",
  lastTestAt: 1,
  lastTestCode: "no_connection",
};
const result = { status: "failed", code: "runtime_policy", checks: {} };
const NO_CONNECTION = "이 연결을 지금 쓸 수 없어요. 키나 로그인, 사용 권한이 바뀌었는지 확인해 주세요";
const POLICY = "런타임이 허용된 범위를 벗어나 테스트를 멈췄어요";
const NO_LOGIN =
  "지금 쓰는 키나 계정으로 연결할 수 없어요. 만료됐는지, 결제나 계정에 문제가 없는지 확인해 주세요";
const CANCELLED = "연결이 바뀌거나 해제되어 테스트를 멈췄어요";

it("my connections: a test's result in words", async () => {
  vi.spyOn(connections, "list").mockResolvedValue([connection] as never);
  vi.spyOn(connections, "test").mockResolvedValue(result as never);
  const s = await show(h(RuntimeConnections, { isAdmin: false }));
  expect(s.text()).toContain(`테스트: ${NO_CONNECTION}`);
  await s.click("테스트");
  expect(s.text()).toContain(`테스트: ${POLICY}`);
  expect(s.text()).not.toMatch(/no_connection|runtime_policy/);
});

it("the admin's connections: a test's result in the same words", async () => {
  vi.spyOn(admin, "runtimes").mockResolvedValue([]);
  vi.spyOn(admin, "users").mockResolvedValue([]);
  vi.spyOn(admin, "sharedConnections").mockResolvedValue([connection] as never);
  vi.spyOn(admin, "testShared").mockResolvedValue(result as never);
  const s = await show(h(RuntimesAdmin));
  expect(s.text()).toContain(`마지막 테스트: ${NO_CONNECTION}`);
  await s.click("테스트");
  expect(s.text()).toContain(`테스트 실패: ${POLICY}`);
  expect(s.text()).not.toMatch(/no_connection|runtime_policy/);
});

it.each([
  ["failed", "no_connection", `L (테스트 실패 · 마지막 테스트: ${NO_CONNECTION})`],
  ["passed", "ok", "L (사용 가능 · 마지막 테스트: 통과)"],
  ["untested", null, "L (테스트 필요)"],
  [
    "failed",
    "new_code",
    "L (테스트 실패 · 마지막 테스트: 까닭을 알 수 없는 결과예요. 다시 테스트해 주세요. (new_code))",
  ],
  ["expired", "runtime_auth", `L (연결 끊김 · ${NO_LOGIN})`],
])(
  "the system screen: a shared connection in the same words: %s, %s",
  async (status, lastTestCode, words) => {
    vi.spyOn(admin, "system").mockResolvedValue({
      version: "0",
      startedAt: 0,
      uptimeSec: 0,
      tunnel: { state: "unconfigured", readyConnections: null },
      disk: { totalBytes: null, freeBytes: null, databaseBytes: null },
      workers: [],
      recentErrors: [],
      skillFailures: [],
      runtimes: [
        {
          runtime: "codex",
          registered: true,
          shared: [{ ...connection, status, lastTestCode }],
          personal: { passed: 0, untested: 0, failed: 0, expired: 0 },
        },
      ],
    } as never);
    const s = await show(h(SystemAdmin));
    expect(s.text()).toContain(`공용: ${words}`);
  },
);

/** Refused during a run, after a test it passed (#615): the stored code is not a test's result. */
const refused = { ...connection, status: "expired", lastTestCode: "runtime_auth" };

it("the admin's connections: one cut off during a run is not called a test's result", async () => {
  vi.spyOn(admin, "runtimes").mockResolvedValue([]);
  vi.spyOn(admin, "users").mockResolvedValue([]);
  vi.spyOn(admin, "sharedConnections").mockResolvedValue([refused] as never);
  const s = await show(h(RuntimesAdmin));
  expect(s.text()).toContain(` · ${NO_LOGIN}`);
  expect(s.text()).not.toContain("테스트: ");
});

it("my connections: one cut off during a run is not called a test's result, a test just asked for is", async () => {
  vi.spyOn(connections, "list").mockResolvedValue([refused] as never);
  vi.spyOn(connections, "test").mockResolvedValue({ ...result, code: "runtime_auth" } as never);
  const s = await show(h(RuntimeConnections, { isAdmin: false }));
  expect(s.text()).toContain(NO_LOGIN);
  expect(s.text()).not.toContain("테스트: ");
  await s.click("테스트");
  expect(s.text()).toContain(`테스트: ${NO_LOGIN}`);
});

/** Stopped while the connection still says "passed" from an earlier test: the status is not this test's result. */
const usable = { ...connection, status: "passed", lastTestCode: "ok" };
const stopped = { status: "passed", code: "cancelled", checks: {} };

it("my connections: a test stopped on a connection that had passed is not a pass", async () => {
  vi.spyOn(connections, "list").mockResolvedValue([usable] as never);
  vi.spyOn(connections, "test").mockResolvedValue(stopped as never);
  const s = await show(h(RuntimeConnections, { isAdmin: false }));
  expect(s.text()).toContain("테스트: 통과");
  await s.click("테스트");
  expect(s.text()).toContain(`테스트: ${CANCELLED}`);
  expect(s.text()).not.toContain("통과");
});

it.each([
  ["cancelled", `테스트 실패: ${CANCELLED}`],
  ["ok", "테스트를 통과했어요."],
])("the admin's connections: a test just asked for is judged by its own result: %s", async (code, words) => {
  vi.spyOn(admin, "runtimes").mockResolvedValue([]);
  vi.spyOn(admin, "users").mockResolvedValue([]);
  vi.spyOn(admin, "sharedConnections").mockResolvedValue([usable] as never);
  vi.spyOn(admin, "testShared").mockResolvedValue({ ...stopped, code } as never);
  const s = await show(h(RuntimesAdmin));
  await s.click("테스트");
  expect(s.text()).toContain(words);
  expect(s.text().includes("테스트를 통과했어요.")).toBe(code === "ok");
});
