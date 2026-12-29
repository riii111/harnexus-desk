import { useCallback, useRef, useState } from "react";

import type { Report, CommonReport, Item } from "../../shared/api/report";
import { prGraphRelations } from "../../shared/lib/pr-graph";
import { boardRow } from "./board";
import { project } from "./common-report";
import { columns, describe } from "./report";
import type { Baseline } from "./use-baselines";
import { useReportPolling } from "./use-report-polling";

type Source = "file" | "crew";
type Result<T> = { ok: true; value: T } | { ok: false; error: string; source?: Source };

async function request<T>(path: string, data?: unknown): Promise<Result<T>> {
  try {
    const response = await fetch(
      path,
      data === undefined
        ? {}
        : {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(data),
          },
    );
    const value = await response.json();

    return response.ok
      ? { ok: true, value }
      : { ok: false, error: value.error || "処理できませんでした", source: value.source };
  } catch {
    return { ok: false, error: "画面との通信に失敗しました" };
  }
}

export function useReport() {
  const [state, setState] = useState<Report>({ items: [], seen: [], prGraph: [], warnings: [] });
  const [selected, select] = useState<string | null>(null);
  const [failure, fail] = useState("");
  const [loadingError, setLoadingError] = useState("");
  const [lastSuccess, setLastSuccess] = useState<Date | null>(null);
  const [source, setSource] = useState<"file" | "crew" | null>(null);
  const { current: cache } = useRef({
    lastOpened: null as string | null,
    request: 0,
    applied: 0,
    serialized: "",
    positions: new Map<string, number>(),
    delay: 2000,
  });
  const load = useCallback(async () => {
    const seq = ++cache.request;
    const result = await request<{
      commonReport: CommonReport;
      seen: Report["seen"];
      source: "file" | "crew";
    }>("state");
    if (seq < cache.applied) return cache.delay;
    cache.applied = seq;
    if (!result.ok) {
      if (result.source) {
        cache.delay = result.source === "crew" ? 10000 : 2000;
        setSource(result.source);
      }
      setLoadingError(result.error);

      return cache.delay;
    }
    cache.delay = result.value.source === "crew" ? 10000 : 2000;
    setSource(result.value.source);
    setLastSuccess(new Date());
    setLoadingError("");
    const next = { ...project(result.value.commonReport), seen: result.value.seen };
    const serialized = JSON.stringify(next);
    if (serialized === cache.serialized) return cache.delay;
    cache.serialized = serialized;
    setState(next);

    return cache.delay;
  }, [cache]);

  useReportPolling(load);

  async function markRead(item: Item, baselines: Baseline[] = []) {
    fail("");
    const result = await request("mark-read", {
      target: item.key,
      revision: item.revision,
      baselines,
    });
    if (!result.ok) fail("既読にできませんでした。最新の報告を確認してください。");
    cache.applied = cache.request + 1;
    await load();

    return result.ok;
  }

  function open(key: string) {
    if (state.items.some((i) => i.key === key)) select(key);
  }

  function close() {
    cache.lastOpened = selected;
    select(null);
    requestAnimationFrame(() =>
      Array.from(document.querySelectorAll<HTMLElement>("[data-item-key]"))
        .find((el) => el.dataset.itemKey === selected)
        ?.focus(),
    );
  }

  const relations = prGraphRelations(state.prGraph);
  const items = state.items
    .map((item) => boardRow(describe(state, item, relations)))
    .sort((a, b) => Number(b.kinds.includes("decision")) - Number(a.kinds.includes("decision")));
  const unread = items.filter((row) => row.unread);

  function nextUnread() {
    if (unread.length) {
      open(
        unread[
          (unread.findIndex((r) => r.item.key === (selected ?? cache.lastOpened)) + 1) %
            unread.length
        ].item.key,
      );
    }
  }

  return {
    state,
    items,
    columns,
    selected,
    showingDetail: !!selected,
    stamp: state.items
      .map((i) => i.updatedAt)
      .filter(Boolean)
      .sort()
      .at(-1),
    failure,
    loadingError,
    lastSuccess,
    source,
    open,
    close,
    nextUnread,
    cache,
    markRead,
  };
}

export type Desk = ReturnType<typeof useReport>;
