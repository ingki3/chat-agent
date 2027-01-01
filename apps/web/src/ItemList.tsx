import type { ReactNode } from "react";
import { Link } from "react-router";
import { byDate } from "./list-view.js";

/** One thing of a list page: what its row says. */
export type ListItem = {
  id: string;
  to: string;
  icon: string;
  title: string;
  updatedAt: number;
  pinned?: boolean;
  /** What it is, in a few words ("회의 · Codex"). */
  meta: string;
  badge?: string | undefined;
  menu?: ReactNode;
};

const TIME = new Intl.DateTimeFormat("ko-KR", { hour: "numeric", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat("ko-KR", { month: "numeric", day: "numeric" });
const day = (at: number) => new Date(at).toDateString();

/** Things under their dates (#712 C3) as of `now` (when they were read). Nothing here knows what they are. */
export function ItemList({ now, ...p }: { items: readonly ListItem[]; now: number; testid: string }) {
  return (
    <div className="thing-groups">
      {byDate(p.items, now).map((g) => (
        <section key={g.label} className="things list">
          <h2>{g.label}</h2>
          {/* The role is said: Safari takes it from a list drawn without bullets. */}
          <ul role="list" aria-label={g.label}>
            {g.items.map((i) => (
              <li key={i.id} data-testid={p.testid}>
                <Link className="thing" to={i.to} title={i.title}>
                  <span className="thing-icon" aria-hidden>
                    {i.icon}
                  </span>
                  <b>{i.title}</b>
                  {i.badge && <span className="badge new-result">{i.badge}</span>}
                </Link>
                <span className="thing-meta small muted">{i.meta}</span>
                <time className="small muted" dateTime={new Date(i.updatedAt).toISOString()}>
                  {(day(i.updatedAt) === day(now) ? TIME : DAY).format(i.updatedAt)}
                </time>
                {i.menu}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

/** "더 보기" under a list read in pages: nothing once all of it was read. */
export function MoreButton(p: {
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: () => unknown;
}) {
  if (!p.hasNextPage) return null;
  return (
    <button
      type="button"
      className="ghost small more"
      disabled={p.isFetchingNextPage}
      onClick={() => void p.fetchNextPage()}
    >
      {p.isFetchingNextPage ? "불러오는 중…" : "더 보기"}
    </button>
  );
}
