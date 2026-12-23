import type { Item, PrGraphEntry, Pull, Question, Report } from "../../shared/api/report.ts";
import { empty } from "./report.ts";

export type TaskIdentity = { parentThreadId: string; generation: string; taskId: string };
export type CommonQuestion = {
  id: string;
  recipient: "person" | "coordinator";
  text: string;
  kind: "decision" | "action";
  reason?: string;
  options?: { text: string; recommended?: boolean; reason?: string }[];
};
export type CommonTask = {
  identity: TaskIdentity;
  title: string;
  group: string;
  goal: string;
  progress: string;
  artifacts: string[];
  validation: string[];
  blocker: string | null;
  nextActor: "person" | "coordinator" | "worker" | "none" | "unknown";
  updatedAt: string | null;
  revision: string;
  completion:
    | {
        target: "research" | "implementation" | "draft_pr" | "merge";
        claimed: string;
        verified: boolean;
      }
    | { target: "unknown"; claimed: string; verified: false };
  questions: CommonQuestion[];
  pullRequests: PrGraphEntry[];
};
export type CommonReport = { version: 1; tasks: CommonTask[] };

export function taskKey(identity: TaskIdentity): string {
  return JSON.stringify([identity.parentThreadId, identity.generation, identity.taskId]);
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
  const questions: Question[] = [];
  const graph = new Map<string, PrGraphEntry>();
  const items: Item[] = report.tasks.map((task) => {
    const key = taskKey(task.identity);
    const pulls = task.pullRequests.map(pull);
    for (const q of task.questions) {
      questions.push({
        id: q.id,
        item: key,
        worker: task.identity.parentThreadId,
        turn: task.identity.generation,
        state: "open",
        data: q,
      });
    }
    for (const pr of task.pullRequests) graph.set(pr.url.toLowerCase(), pr);
    const status =
      task.nextActor === "worker" || task.nextActor === "coordinator" ? "active" : "idle";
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
    const reportLines = [
      `目標: ${task.goal}`,
      `進捗: ${task.progress}`,
      ...task.artifacts.map((x) => `成果物: ${x}`),
      ...task.validation.map((x) => `検証: ${x}`),
      `担当の申告: ${task.completion.claimed}`,
      `次の担当: ${actor}`,
    ];

    return {
      key,
      group: task.group,
      title: task.title,
      summary: task.progress,
      checked: task.updatedAt ?? undefined,
      common: {
        ...task.identity,
        revision: task.revision,
        target,
        nextActor: actor,
        pullRequests: task.pullRequests.map((pr) => pr.url),
        pulls,
        verified: task.completion.verified,
      },
      observation: {
        worker: {
          thread: task.identity.parentThreadId,
          turnId: task.identity.generation,
          status,
          report: reportLines.join("\n"),
        },
        question: null,
        unassignedAction:
          task.nextActor === "person" && !task.questions.length
            ? task.blocker || "本人の対応待ち"
            : undefined,
        completion: task.completion.verified ? "verified" : task.blocker ? "stopped" : "unknown",
        completionReason: task.blocker || undefined,
        pr: pulls[0],
      },
    };
  });

  return { ...empty, readOnly: true, items, questions, prGraph: [...graph.values()] };
}
