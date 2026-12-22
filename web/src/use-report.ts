import { useCallback, useEffect, useRef, useState } from "react";
import {
  columns,
  describe,
  empty,
  identity,
  type Report,
  type Choice,
  type Question,
} from "./report";

type Dialog = { kind: "scope" | "team" } | { kind: "message"; title: string; text: string };
type Reply = { reused?: boolean; id?: string; waiting?: number };
type Result<T> = { ok: true; value: T } | { ok: false; error: string };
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
      : { ok: false, error: value.error || "処理できませんでした" };
  } catch {
    return { ok: false, error: "画面との通信に失敗しました" };
  }
}

export function useReport() {
  const [state, setState] = useState(empty);
  const [selected, select] = useState<string | null>(null);
  const [modal, dialog] = useState<Dialog | null>(null);
  const [failure, fail] = useState("");
  const [notice, notify] = useState("");
  const [loadingError, setLoadingError] = useState("");
  const [, redraw] = useState(0);
  const update = () => redraw((x) => x + 1);
  const { current: cache } = useRef({
    revision: 0,
    request: 0,
    applied: 0,
    serialized: "",
    drafts: new Map<string, { body: string; mode: string; message: string; worker?: string }>(),
    choices: new Map<string, Choice>(),
    saves: new Map<string, Promise<boolean>>(),
    timers: new Map<string, ReturnType<typeof setTimeout>>(),
    busy: new Set<string>(),
    retries: new Map<string, { input: string; id: string }>(),
    positions: new Map<string, number>(),
    reports: new Set<string>(),
  });
  const load = useCallback(async () => {
    const seq = ++cache.request,
      revision = cache.revision;
    const result = await request<Report>("state");
    if (seq < cache.applied || revision !== cache.revision) return;
    cache.applied = seq;
    if (!result.ok) {
      setLoadingError(result.error);
      return;
    }
    setLoadingError("");
    const next = result.value;
    const serialized = JSON.stringify(next);
    if (serialized === cache.serialized) return;
    cache.serialized = serialized;
    setState(next);
    select((key) =>
      next.items.some((i) => i.key === key && !next.excluded.includes(i.group)) ? key : null,
    );
  }, [cache]);
  useEffect(() => {
    void load();
    const timer = setInterval(load, 2000);
    return () => clearInterval(timer);
  }, [load]);
  async function post(path: string, input: unknown) {
    fail("");
    const result = await request<Reply>(path, input);
    if (!result.ok) {
      fail(result.error);
      return null;
    }
    return result.value;
  }
  async function change(path: string, input: unknown) {
    const result = await post(path, input);
    if (result) {
      cache.revision++;
      await load();
    }
    return result;
  }
  function enqueue(key: string, path: string, input: unknown) {
    const task = (cache.saves.get(key) || Promise.resolve()).then(
      async () => !!(await post(path, input)),
    );
    cache.saves.set(key, task);
    return task;
  }
  function draft(key: string) {
    return cache.drafts.get(key)?.body ?? state.drafts[key]?.body ?? "";
  }
  async function flush(key: string) {
    clearTimeout(cache.timers.get(key));
    cache.timers.delete(key);
    const value = cache.drafts.get(key);
    if (!value) return true;
    const ok = await enqueue(key, "draft", { item: key, body: value.body, mode: value.mode });
    if (value === cache.drafts.get(key)) {
      value.message = ok
        ? value.body
          ? "下書きを保存しました"
          : ""
        : "下書きを保存できませんでした";
      update();
    }
    return ok;
  }
  function edit(key: string, body: string) {
    cache.drafts.set(key, {
      body,
      worker: state.items.find((i) => i.key === key)?.observation?.worker?.thread,
      mode: key === "__team__" ? "質問" : "相談",
      message: body ? "下書きを保存中" : "",
    });
    clearTimeout(cache.timers.get(key));
    cache.timers.set(
      key,
      setTimeout(() => flush(key), 350),
    );
    update();
  }
  function choice(q: Question) {
    return cache.choices.get(JSON.stringify(identity(q))) || q.draft || {};
  }
  function saveChoice(q: Question, value: Choice) {
    const key = JSON.stringify(identity(q));
    cache.choices.set(key, value);
    update();
    return enqueue(key, "question-draft", { ...identity(q), draft: value });
  }
  async function submit(key: string, path: string, input: object, q?: Question) {
    if (cache.busy.has(key)) return;
    cache.busy.add(key);
    update();
    try {
      const serialized = JSON.stringify(input);
      const retry = cache.retries.get(key);
      const id = retry?.input === serialized ? retry.id : crypto.randomUUID();
      cache.retries.set(key, { input: serialized, id });
      if (q) {
        if (!(await saveChoice(q, choice(q)))) return;
      } else if (!(await flush(key))) return;
      const result = await post(path, { ...input, id });
      if (!result) return;
      cache.retries.delete(key);
      cache.revision++;
      if (q) cache.choices.delete(key);
      else cache.drafts.delete(key);
      await load();
      return result;
    } finally {
      cache.busy.delete(key);
      update();
    }
  }
  function message(title: string, text: string) {
    dialog({ kind: "message", title, text });
  }
  async function copy(text: string) {
    if (!text.trim()) return;
    try {
      await navigator.clipboard.writeText(text);
      notify("コピーしました");
    } catch {
      message("コピー", text);
    }
  }
  function open(key: string) {
    if (state.items.some((i) => i.key === key && !state.excluded.includes(i.group))) select(key);
  }
  function close() {
    select(null);
    requestAnimationFrame(() =>
      Array.from(document.querySelectorAll<HTMLElement>("[data-item-key]"))
        .find((el) => el.dataset.itemKey === selected)
        ?.focus(),
    );
  }
  const items = state.items.map((item) => {
    const row = describe(state, item);
    return {
      ...row,
      hasDraft:
        !!draft(item.key).trim() ||
        row.questions.some(
          (q) => q.state !== "completed" && (choice(q).choice || choice(q).other?.trim()),
        ),
    };
  });
  const visible = items.filter((r) => !state.excluded.includes(r.item.group));
  const unread = visible.filter((r) => r.unread);
  function nextUnread() {
    if (unread.length)
      open(unread[(unread.findIndex((r) => r.item.key === selected) + 1) % unread.length].item.key);
  }
  return {
    state,
    items,
    columns,
    selected,
    showingDetail: !!selected,
    stamp: state.items
      .map((i) => i.checked)
      .filter(Boolean)
      .sort()
      .at(-1),
    failure: failure || loadingError,
    notice,
    modal,
    dialog,
    message,
    copy,
    open,
    close,
    nextUnread,
    scope: () => dialog({ kind: "scope" }),
    team: () => dialog({ kind: "team" }),
    missing: () =>
      message(
        "未取得",
        visible
          .filter((r) => r.item.error)
          .map((r) => r.item.title + "：" + r.item.error)
          .join("\n"),
      ),
    refresh: () => change("refresh", {}),
    change,
    enqueue,
    submit,
    cache,
    choice,
    saveChoice,
    draft,
    edit,
    flush,
  };
}
export type Desk = ReturnType<typeof useReport>;
