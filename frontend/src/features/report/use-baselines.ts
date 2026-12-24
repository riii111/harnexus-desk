import { useEffect, useRef, useState } from "react";

import type { CommonQuestion, Item } from "../../shared/api/report";
import type { Draft } from "./use-drafts";

export type Baseline = {
  id: string;
  url: string;
  tasks: string[];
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
      tasks: group.map((item) => item.identity.taskId),
      head: snap?.head || undefined,
      ci: snap?.ciStale ? undefined : snap?.ci || undefined,
      reviewDecision: snap?.reviewDecision,
      unresolvedThreads: snap?.unresolvedThreads,
      questions: group
        .filter(
          (item) =>
            item.coverage?.questions === undefined ||
            ["complete", "observed", "reported"].includes(item.coverage.questions),
        )
        .map((item) => ({
          task: item.identity.taskId,
          questions: item.questions
            .map((q) => ({
              id: q.id,
              text: q.text,
              kind: q.kind,
              recipient: q.recipient,
              reason: q.reason || "",
              options: (q.options || []).map((option) => ({
                text: option.text,
                reason: option.reason || "",
                recommended: option.recommended || false,
              })),
            }))
            .sort((a, b) => a.id.localeCompare(b.id)),
        }))
        .sort((a, b) => a.task.localeCompare(b.task)),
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
  if (previous.head && current.head && previous.head !== current.head) {
    result.push(`コミット: ${previous.head.slice(0, 7)} → ${current.head.slice(0, 7)}`);
  }
  compare("CI", previous.ci, current.ci);
  compare("レビュー", previous.reviewDecision, current.reviewDecision);
  compare("未解決", previous.unresolvedThreads, current.unresolvedThreads);
  for (const entry of current.questions) {
    const before = previous.questions.find((item) => item.task === entry.task);
    const canonical = (questions: CommonQuestion[]) =>
      questions
        .map((q) => [
          q.id,
          q.text,
          q.kind,
          q.recipient,
          q.reason || "",
          (q.options || []).map((option) => [
            option.text,
            option.reason || "",
            option.recommended || false,
          ]),
        ])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    if (
      !before ||
      JSON.stringify(canonical(before.questions)) === JSON.stringify(canonical(entry.questions))
    ) {
      continue;
    }
    const describe = (questions: CommonQuestion[]) =>
      questions
        .map((question) =>
          [
            question.text,
            `宛先: ${question.recipient}`,
            `種別: ${question.kind}`,
            question.reason,
            ...(question.options || []).map(
              (option) =>
                `${option.text}${option.recommended ? "（推奨）" : ""}${option.reason ? `: ${option.reason}` : ""}`,
            ),
          ]
            .filter(Boolean)
            .join(" / "),
        )
        .join("、") || "質問なし";
    result.push(`質問: ${describe(before.questions)} → ${describe(entry.questions)}`);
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

export function mergeBaselines(baselines: Baseline[], values: Baseline[]) {
  return values.map((value) => {
    const old = baselines.find((item) => item.id === value.id);
    if (!old) return value;

    return {
      ...value,
      questions: [
        ...old.questions.filter((entry) => !value.tasks.includes(entry.task)),
        ...value.questions,
      ],
    };
  });
}

export function useBaselines() {
  const [baselines, setBaselines] = useState<Baseline[]>([]);
  const [comments, setComments] = useState<Draft[]>([]);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const commentRequest = useRef(0);

  useEffect(() => {
    const seq = ++commentRequest.current;
    fetch("baselines")
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const data = await response.json();
        setBaselines(data.baselines);
        if (seq === commentRequest.current) setComments(data.comments);
        setReady(true);
      })
      .catch(() => setError("確認済みの版を読み取れませんでした。再読み込みしてください。"));
  }, []);

  async function refreshComments() {
    const seq = ++commentRequest.current;
    try {
      const response = await fetch("baselines");
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (seq === commentRequest.current) setComments(data.comments);
    } catch {
      if (seq === commentRequest.current) setError("前回の指摘を読み取れませんでした。");
    }
  }

  function merge(values: Baseline[]) {
    return mergeBaselines(baselines, values);
  }

  function apply(values: Baseline[]) {
    setBaselines((existing) => [
      ...existing.filter((old) => !values.some((value) => value.id === old.id)),
      ...values,
    ]);
  }

  async function save(values: Baseline[]) {
    if (!ready) return false;
    try {
      values = merge(values);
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

  return { baselines, comments, error, ready, save, apply, merge, refreshComments };
}

export type Baselines = ReturnType<typeof useBaselines>;
