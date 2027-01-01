/** How a list page is drawn (#712 C8): rows or cards. Each page's own choice, stored per browser like the theme. */
export type ListView = "list" | "cards";
const key = (page: string) => `agentlee.view.${page}`;

export function getListView(page: string, first: ListView): ListView {
  try {
    const v = localStorage.getItem(key(page));
    return v === "list" || v === "cards" ? v : first;
  } catch {
    return first;
  }
}

export function setListView(page: string, view: ListView): void {
  try {
    localStorage.setItem(key(page), view);
  } catch {
    // Private mode etc.: the choice holds while the page is open.
  }
}

const MONTH = new Intl.DateTimeFormat("ko-KR", { year: "numeric", month: "long" });

/** By when each last changed, on this device's clock (#712 C3): pinned, today, 7 days, 30 days, then each month. */
export function byDate<T extends { updatedAt: number; pinned?: boolean }>(
  items: readonly T[],
  now: number,
): { label: string; items: T[] }[] {
  const d = new Date(now);
  const daysAgo = (n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() - n).getTime();
  const [today, week, month] = [daysAgo(0), daysAgo(7), daysAgo(30)] as const;
  const label = ({ pinned, updatedAt: at }: T) => {
    if (pinned) return "고정";
    if (at >= today) return "오늘";
    if (at >= week) return "지난 7일";
    return at >= month ? "지난 30일" : MONTH.format(at);
  };
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const l = label(item);
    const group = groups.get(l);
    if (group) group.push(item);
    else groups.set(l, [item]);
  }
  return [...groups].map(([l, its]) => ({ label: l, items: its }));
}
