import { useEffect, useRef, useState } from "react";

import type { CommonQuestion, Item } from "../../shared/api/report";

export type Draft = {
  id: string;
  parent: string;
  generation: string;
  task: string;
  title: string;
  url: string;
  head: string;
  question: CommonQuestion | null;
  text: string;
  selection?: string;
  location: string;
  copiedAt: string | null;
};

function questionText(question: CommonQuestion, includeOptions = true) {
  return [
    question.text,
    `宛先: ${question.recipient} / 種別: ${question.kind}`,
    question.reason && `理由: ${question.reason}`,
    ...(includeOptions ? question.options || [] : []).map(
      (option) =>
        `選択肢: ${option.text}${option.recommended ? "（推奨）" : ""}${option.reason ? ` — ${option.reason}` : ""}`,
    ),
  ]
    .filter(Boolean)
    .join("\n");
}

export function draftFor(
  item: Item,
  url: string | undefined,
  question: CommonQuestion | null,
): Draft {
  const { parentThreadId, generation, taskId } = item.identity;
  const pull = item.pullRequests.find((pr) => pr.url.toLowerCase() === url?.toLowerCase());

  return {
    id: JSON.stringify([
      parentThreadId,
      generation,
      taskId,
      question ? ["question", question.id] : ["comment", url || ""],
    ]),
    parent: parentThreadId,
    generation,
    task: taskId,
    title: item.title,
    url: url || "",
    head: pull?.snapshot?.head || "",
    question,
    text: "",
    location: "",
    copiedAt: null,
  };
}

export function difference(draft: Draft, items: Item[]): string[] {
  const item = items.find(
    (entry) =>
      entry.identity.parentThreadId === draft.parent &&
      entry.identity.generation === draft.generation &&
      entry.identity.taskId === draft.task,
  );
  if (!item) return ["対象が報告から消えました"];
  const changes: string[] = [];
  if (draft.url) {
    const pull = item.pullRequests.find((pr) => pr.url.toLowerCase() === draft.url.toLowerCase());
    if (!pull) changes.push("PRが報告から消えました");
    else if ((pull.snapshot?.head || "") !== draft.head) {
      changes.push(`コミット: ${draft.head || "不明"} → ${pull.snapshot?.head || "不明"}`);
    }
  }
  if (draft.question) {
    const question = item.questions.find((q) => q.id === draft.question?.id);
    if (!question) changes.push("質問が報告から消えました");
    else if (JSON.stringify(question) !== JSON.stringify(draft.question)) {
      changes.push(`質問が変更されました: ${questionText(question)}`);
    }
  }

  return changes;
}

export function draftText(draft: Draft, items: Item[]): string {
  const changes = difference(draft, items);

  return [
    `【${draft.title}】`,
    `タスク: ${draft.task}`,
    draft.url && `PR: ${draft.url}`,
    draft.url && `確認したコミット: ${draft.head || "不明"}`,
    draft.question &&
      `質問 (${draft.question.id}): ${questionText(draft.question, !draft.selection)}`,
    draft.location && `場所: ${draft.location}`,
    ...changes.map((change) => `旧版: ${change}`),
    draft.selection && `選択: ${draft.selection}`,
    draft.text,
  ]
    .filter(Boolean)
    .join("\n");
}

export function useDrafts(onCopied: () => void) {
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [unsaved, setUnsaved] = useState(0);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const pending = useRef(new Map<string, { path: string; value: unknown }>());
  const current = useRef<Draft[]>([]);

  function replace(next: Draft[]) {
    current.current = next;
    setDrafts(next);
  }

  useEffect(() => {
    fetch("drafts")
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const result = await response.json();
        replace(result.drafts);
        setReady(true);
      })
      .catch(() => setError("下書きを読み取れませんでした。再読み込みしてください。"));
  }, []);

  function retry() {
    queue.current = queue.current.then(async () => {
      for (const [id, operation] of pending.current) {
        try {
          const response = await fetch(operation.path, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(operation.value),
          });
          if (!response.ok) throw new Error();
          if (pending.current.get(id) === operation) pending.current.delete(id);
        } catch {
          // Keep failed changes until a later retry succeeds.
        }
      }
      setUnsaved(pending.current.size);
    });
  }

  function enqueue(id: string, path: string, value: unknown) {
    pending.current.set(id, { path, value });
    retry();
  }

  function save(draft: Draft, keepEmpty = false) {
    if (!draft.text.trim() && !draft.location.trim() && !draft.selection) {
      if (keepEmpty) {
        replace([
          ...current.current.filter((entry) => entry.id !== draft.id),
          { ...draft, copiedAt: null },
        ]);
        enqueue(draft.id, "delete-draft", { id: draft.id });
      } else {
        remove(draft.id);
      }

      return;
    }
    const next = { ...draft, copiedAt: null };
    replace([...current.current.filter((entry) => entry.id !== next.id), next]);
    enqueue(next.id, "draft", next);
  }

  function remove(id: string) {
    replace(current.current.filter((entry) => entry.id !== id));
    enqueue(id, "delete-draft", { id });
  }

  async function copy(group: Draft[], items: Item[]) {
    const text = group.map((draft) => draftText(draft, items)).join("\n\n");
    try {
      await queue.current;
      if (pending.current.size) throw new Error();
      await navigator.clipboard.writeText(text);
      const time = new Date().toISOString();
      const response = await fetch("copied-drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ drafts: group, time }),
      });
      if (!response.ok) throw new Error();
      replace(
        current.current.map((draft) =>
          group.some((copied) => JSON.stringify(copied) === JSON.stringify(draft))
            ? { ...draft, copiedAt: time }
            : draft,
        ),
      );

      onCopied();

      return { ok: true, text };
    } catch {
      return { ok: false, text };
    }
  }

  return { drafts, ready, error, unsaved, retry, save, remove, copy };
}

export type Drafts = ReturnType<typeof useDrafts>;
