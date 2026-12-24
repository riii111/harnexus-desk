import { useEffect, useState } from "react";

import type { CommonQuestion, Item } from "../../shared/api/report";
import type { Draft } from "./use-drafts";

export type Baseline = {
  id: string;
  url: string;
  head?: string;
  ci?: string;
  reviewDecision?: string | null;
  unresolvedThreads?: number | null;
  questions: { task: string; questions: CommonQuestion[] }[];
};

export function baselineId(item: Item, url: string) {
  return JSON.stringify([
    item.identity.parentThreadId,
    item.identity.generation,
    url.toLowerCase(),
  ]);
}

export function snapshots(items: Item[], url: string): Baseline[] {
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    if (!item.pullRequests.some((pr) => pr.url.toLowerCase() === url.toLowerCase())) continue;
    const id = baselineId(item, url);
    groups.set(id, [...(groups.get(id) || []), item]);
  }

  return [...groups].map(([id, group]) => {
    const pr = group[0].pullRequests.find((pull) => pull.url.toLowerCase() === url.toLowerCase());
    const snap = !pr?.stale && !pr?.error ? pr?.snapshot : undefined;

    return {
      id,
      url,
      head: snap?.head || undefined,
      ci: snap?.ciStale ? undefined : snap?.ci || undefined,
      reviewDecision: snap?.reviewDecision,
      unresolvedThreads: snap?.unresolvedThreads,
      questions: group.map((item) => ({ task: item.identity.taskId, questions: item.questions })),
    };
  });
}

export function changes(previous: Baseline | undefined, current: Baseline) {
  if (!previous) return [];
  const result: string[] = [];
  const compare = (label: string, before: unknown, after: unknown) => {
    if (
      before !== undefined &&
      before !== null &&
      before !== "" &&
      after !== undefined &&
      after !== null &&
      after !== "" &&
      JSON.stringify(before) !== JSON.stringify(after)
    ) {
      result.push(`${label}: ${before} → ${after}`);
    }
  };
  compare("コミット", previous.head, current.head);
  compare("CI", previous.ci, current.ci);
  compare("レビュー", previous.reviewDecision, current.reviewDecision);
  compare("未解決", previous.unresolvedThreads, current.unresolvedThreads);
  if (JSON.stringify(previous.questions) !== JSON.stringify(current.questions)) {
    result.push("質問の内容が変わりました");
  }

  return result;
}

export function compareUrl(url: string, previous?: string, current?: string) {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/[1-9][0-9]*$/.exec(url);
  if (
    !match ||
    !previous ||
    !current ||
    !/^[0-9a-f]{40}$/i.test(previous) ||
    !/^[0-9a-f]{40}$/i.test(current)
  ) {
    return url;
  }

  return `https://github.com/${match[1]}/${match[2]}/compare/${previous}..${current}`;
}

export function useBaselines(drafts: Draft[]) {
  const [baselines, setBaselines] = useState<Baseline[]>([]);
  const [comments, setComments] = useState<Draft[]>([]);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);

  useEffect(() => {
    fetch("baselines")
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const data = await response.json();
        setBaselines(data.baselines);
        setComments(data.comments);
        setReady(true);
      })
      .catch(() => setError("確認済みの版を読み取れませんでした。再読み込みしてください。"));
  }, []);

  useEffect(() => {
    if (!ready) return;
    fetch("baselines")
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const data = await response.json();
        setComments(data.comments);
      })
      .catch(() => setError("前回の指摘を読み取れませんでした。"));
  }, [drafts, ready]);

  function apply(values: Baseline[]) {
    setBaselines((existing) => [
      ...existing.filter((old) => !values.some((value) => value.id === old.id)),
      ...values,
    ]);
  }

  async function save(values: Baseline[]) {
    if (!ready) return false;
    try {
      const response = await fetch("baselines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baselines: values }),
      });
      if (!response.ok) throw new Error();
      apply(values);
      setError("");

      return true;
    } catch {
      setError("確認済みの版を保存できませんでした。もう一度お試しください。");

      return false;
    }
  }

  return { baselines, comments, error, ready, save, apply };
}

export type Baselines = ReturnType<typeof useBaselines>;
