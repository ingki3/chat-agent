import { useInfiniteQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router";
import { artifactPath, type MyArtifact } from "@agentlee/shared";
import { artifacts, errorText } from "../api.js";
import { onceEach } from "../conversation-list.js";
import { ItemList, MoreButton, useListView, type ListItem } from "../ItemList.js";
import type { ListView } from "../list-view.js";
import { TopBar } from "../Shell.js";
import { KIND_ICON, kindLabel, MY_ARTIFACTS_KEY } from "../artifacts/viewer.js";

const TABS = [
  ["mine", "내가 만든 것"],
  ["shared", "공유받은 것"],
] as const;
type Tab = (typeof TABS)[number][0];

const item = (a: MyArtifact): ListItem => ({
  id: a.id,
  to: artifactPath(a.id),
  icon: KIND_ICON[a.kind],
  title: a.title,
  updatedAt: a.updatedAt,
  meta: `${kindLabel(a.kind, a.report)} · v${a.latestVersion}`,
  from: { to: `/c/${encodeURIComponent(a.conversationId)}`, title: a.conversationTitle },
});

/**
 * `/artifacts` (#28, PRD FR-6.6): the artifacts I made, across conversations, by date, newest change first — each opens on
 * its own page (#172), with its conversation one link away; drawn as `모든 대화` is (#712). "공유받은 것" is filled by family sharing (#52). The tab is in the address (`?tab=`).
 */
export function ArtifactsPage() {
  const [params, setParams] = useSearchParams();
  const [view, viewPick] = useListView("artifacts", "cards");
  const tab: Tab = params.get("tab") === "shared" ? "shared" : "mine";
  return (
    <>
      <TopBar title="🧩 아티팩트">{tab === "mine" && viewPick}</TopBar>
      <div className="page wide">
        <div className="tabs" role="tablist" aria-label="아티팩트 목록">
          {TABS.map(([t, label]) => (
            <button
              key={t}
              type="button"
              role="tab"
              id={`artifacts-tab-${t}`}
              aria-selected={tab === t}
              aria-controls={`artifacts-panel-${t}`}
              className={tab === t ? "on" : ""}
              onClick={() => setParams(t === "mine" ? {} : { tab: t }, { replace: true })}
            >
              {label}
            </button>
          ))}
        </div>
        <div role="tabpanel" id={`artifacts-panel-${tab}`} aria-labelledby={`artifacts-tab-${tab}`}>
          {tab === "mine" ? (
            <Mine view={view} />
          ) : (
            <div className="empty" data-testid="artifacts-shared-empty">
              <p>아직 공유받은 아티팩트가 없어요.</p>
              <p className="muted small">가족이 아티팩트를 공유하면 여기에 모여요.</p>
            </div>
          )}
        </div>
      </div>
    </>
  );
}

function Mine({ view }: { view: ListView }) {
  const q = useInfiniteQuery({
    queryKey: MY_ARTIFACTS_KEY,
    queryFn: ({ pageParam }) => artifacts.mine(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  if (q.isError)
    return (
      <div className="notice err" role="alert">
        목록을 불러오지 못했어요. {errorText(q.error)}
      </div>
    );
  if (!q.data) return <div className="empty muted">불러오는 중…</div>;
  const items = onceEach(q.data.pages.flatMap((p) => p.items)).map(item);
  if (!items.length)
    return (
      <div className="empty" data-testid="artifacts-empty">
        <p>아직 만든 아티팩트가 없어요.</p>
        <p className="muted small">대화에서 차트·표·HTML 페이지를 만들어 달라고 해 보세요.</p>
      </div>
    );
  return (
    <div className="thing-page" data-testid="artifact-list">
      <ItemList items={items} view={view} testid="artifact-item" />
      <MoreButton {...q} />
    </div>
  );
}
