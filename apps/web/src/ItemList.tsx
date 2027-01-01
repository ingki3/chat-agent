import { useSyncExternalStore, type ReactNode } from "react";
import type { FetchStatus } from "@tanstack/react-query";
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

/** This device's date: looked at every minute, and what shows it drawn again only once it is another. */
const startOfToday = () => new Date().setHours(0, 0, 0, 0);
const everyMinute = (look: () => void) => {
  const timer = setInterval(look, 60_000);
  return () => clearInterval(timer);
};

/** Things under their dates (#712 C3). Nothing here knows what they are. */
export function ItemList(p: { items: readonly ListItem[]; testid: string }) {
  const today = useSyncExternalStore(everyMinute, startOfToday);
  return (
    <div className="thing-groups">
      {byDate(p.items, today).map((g) => (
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
                  {(day(i.updatedAt) === day(today) ? TIME : DAY).format(i.updatedAt)}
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

type Pages = {
  fetchStatus: FetchStatus;
  fetchNextPage: (options: { cancelRefetch: boolean }) => unknown;
};
/** Reads the next page, unless the list is being read: never cuts that off, also begun since this was last drawn. */
export const readOn = ({ fetchStatus, fetchNextPage }: Pages) => {
  if (fetchStatus === "idle") void fetchNextPage({ cancelRefetch: false });
};

/**
 * "더 보기" under a list read in pages: nothing once all of it was read. It waits for any read under way, which it would
 * cut off, or held offline — still there to hold the focus.
 */
export function MoreButton(p: Pages & { hasNextPage: boolean; isFetchingNextPage: boolean }) {
  if (!p.hasNextPage) return null;
  return (
    <button
      type="button"
      className="ghost small more"
      aria-disabled={p.fetchStatus !== "idle" || undefined}
      onClick={() => readOn(p)}
    >
      {p.isFetchingNextPage ? "불러오는 중…" : "더 보기"}
    </button>
  );
}
