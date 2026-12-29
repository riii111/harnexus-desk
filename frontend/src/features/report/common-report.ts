import type {
  CommonTask,
  TaskIdentity,
  CommonReport,
  Item,
  PrGraphEntry,
  Pull,
  Report,
} from "../../shared/api/report.ts";

export function taskKey(identity: TaskIdentity): string {
  return JSON.stringify([identity.parentThreadId, identity.generation, identity.taskId]);
}

export function coverageMissing(value: string | undefined) {
  return value !== undefined && !["complete", "observed", "reported"].includes(value);
}

export function currentObservation(entry: PrGraphEntry, task: CommonTask) {
  const snapshot = entry.snapshot;
  if (!snapshot?.head || !Array.isArray(task.observations)) return undefined;
  const matches = task.observations.filter(
    (row) => typeof row?.url === "string" && row.url.toLowerCase() === entry.url.toLowerCase(),
  );
  const row = matches.length === 1 ? matches[0] : undefined;
  const pr = row?.observation?.pr;
  if (
    !pr ||
    pr.head !== snapshot.head ||
    pr.state !== snapshot.state ||
    pr.draft !== snapshot.draft ||
    pr.mergeState !== snapshot.merge
  ) {
    return undefined;
  }

  return { pr, review: row?.review };
}

function withReview(entry: PrGraphEntry, task: CommonTask): PrGraphEntry {
  const snapshot = entry.snapshot;
  const pr = currentObservation(entry, task)?.pr;
  if (!snapshot || !pr) return entry;
  const contradictory =
    (snapshot.reviewDecision !== undefined && snapshot.reviewDecision !== pr.reviewDecision) ||
    (snapshot.unresolvedThreads !== undefined &&
      snapshot.unresolvedThreads !== pr.unresolvedThreads);
  if (contradictory) return { ...entry, stale: true };

  const checks = pr.checks;
  const passed =
    checks &&
    Number.isSafeInteger(checks.required) &&
    checks.required > 0 &&
    checks.passed === checks.required &&
    checks.pending === 0 &&
    checks.failed === 0;

  return {
    ...entry,
    snapshot: {
      ...snapshot,
      reviewDecision: pr.reviewDecision,
      unresolvedThreads: pr.unresolvedThreads,
      ciState: passed && snapshot.ci === "CI成功" ? (snapshot.ciState ?? "success") : "unknown",
    },
  };
}

function pull(entry: PrGraphEntry): Pull {
  const snapshot = entry.snapshot;

  return {
    url: entry.url,
    state: snapshot?.state || "UNKNOWN",
    head: snapshot?.head,
    base: snapshot?.base,
    draft: snapshot?.draft,
    merge: snapshot?.merge,
    ci: snapshot?.ci,
    ciStale: snapshot?.ciStale,
  };
}

export function project(report: CommonReport): Report {
  const graph = new Map<string, PrGraphEntry>();
  const items: Item[] = report.tasks.map((task) => {
    const key = taskKey(task.identity);
    const pullRequests = task.pullRequests.map((entry) => withReview(entry, task));
    const pulls = pullRequests.map(pull);
    for (const pr of pullRequests) graph.set(pr.url.toLowerCase(), pr);
    const actor = {
      person: "本人",
      coordinator: "統括役",
      worker: "担当",
      none: "なし",
      unknown: "未確認",
    }[task.nextActor];
    const target = {
      research: "調査",
      implementation: "実装",
      draft_pr: "Draft PR",
      merge: "マージ",
      unknown: "目標不明",
    }[task.completion.target];
    const technicalLines = [
      `目標: ${task.goal}`,
      ...task.artifacts.map((x) => `成果物: ${x}`),
      `担当の申告: ${task.completion.claimed}`,
      ...Object.entries(task.coverage || {})
        .filter(([, value]) => coverageMissing(value))
        .map(
          ([key]) =>
            `情報不足: ${
              (
                {
                  parentTasks: "親だけの作業",
                  claims: "担当の申告",
                  questions: "質問",
                  pullRequests: "PR",
                } as Record<string, string>
              )[key] || key
            }は未確認`,
        ),
    ];

    const blocker =
      task.coverage?.claims === "unavailable" && task.blocker === "完了申告と根拠は未記録"
        ? null
        : task.blocker;

    return {
      ...task,
      blocker,
      pullRequests,
      key,
      pulls,
      target,
      actor,
      technicalReport: technicalLines.join("\n"),
      report: [
        `進捗: ${task.progress}`,
        ...task.validation.map((x) => `検証: ${x}`),
        ...technicalLines,
      ].join("\n"),
    };
  });

  const coverage = report.coverage;
  const warnings =
    coverage?.parentTasks && !["complete", "observed"].includes(coverage.parentTasks)
      ? ["親だけの作業を含む対象の全体は未確認です。"]
      : [];

  return { items, seen: [], prGraph: [...graph.values()], warnings };
}
