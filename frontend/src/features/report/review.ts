import type { PrGraphEntry } from "../../shared/api/report.ts";
import { prGraphRelations } from "../../shared/lib/pr-graph.ts";
import { describe, type Row } from "./report.ts";
import { changes, snapshots, type Baseline } from "./use-baselines.ts";

export type ReviewEntry = {
  key: string;
  url?: string;
  title: string;
  rows: Row[];
  label: string;
  summary: string;
  section: "attention" | "candidate" | "work" | "unknown" | "done" | "consultation";
  dependents: PrGraphEntry[];
};

export function isReviewUnread(entry: ReviewEntry, baselines: Baseline[]) {
  if (!entry.url) return entry.rows.some((row) => row.unread);

  return snapshots(
    entry.rows.map((row) => row.item),
    entry.url,
  ).some((version) => {
    const baseline = baselines.find((value) => value.id === version.id);

    return baseline ? changes(baseline, version).length > 0 : entry.rows.some((row) => row.unread);
  });
}

export function reviewEntries(rows: Row[], graph: PrGraphEntry[]): ReviewEntry[] {
  const entries = new Map<string, ReviewEntry>();
  const relations = prGraphRelations(graph);
  for (const row of rows) {
    const pulls = row.item.pullRequests;
    if (!pulls.length) {
      entries.set(row.item.key, {
        key: row.item.key,
        title: row.item.title,
        rows: [row],
        label: row.priority[0],
        summary: row.summary,
        section: "consultation",
        dependents: [],
      });
      continue;
    }
    for (const pull of pulls) {
      const key = pull.url.toLowerCase();
      let entry = entries.get(key);
      if (!entry) {
        const dependentUrls = new Set(
          relations.dependencies.filter((edge) => edge.from === key).map((edge) => edge.to),
        );
        for (const [child, parent] of relations.parents) {
          if (parent === key) dependentUrls.add(child);
        }
        entry = {
          key,
          url: pull.url,
          title: pull.title || pull.branches?.title || row.item.title,
          rows: [],
          label: "進行中",
          summary: "",
          section: "work",
          dependents: [...dependentUrls].flatMap((url) => {
            const dependent = relations.byUrl.get(url);

            return dependent &&
              !dependent.error &&
              !dependent.stale &&
              dependent.snapshot?.state === "OPEN"
              ? [dependent]
              : [];
          }),
        };
        entries.set(key, entry);
      }
      entry.rows.push(row);
    }
  }
  for (const entry of entries.values()) {
    if (!entry.url) continue;
    const relevant = entry.rows.filter(
      (row) => row.item.pullRequests[0]?.url.toLowerCase() === entry.key,
    );
    const personal = relevant.some((row) =>
      row.item.questions.some((q) => q.recipient === "person"),
    );
    const pull = graph.find((pr) => pr.url.toLowerCase() === entry.key);
    const perPr = entry.rows.map((row) =>
      describe(
        { items: [], seen: [], prGraph: graph, warnings: [] },
        {
          ...row.item,
          pullRequests: row.item.pullRequests.filter((pr) => pr.url.toLowerCase() === entry.key),
          pulls: row.item.pulls.filter((pr) => pr.url.toLowerCase() === entry.key),
          questions: relevant.includes(row) ? row.item.questions : [],
          nextActor:
            !relevant.includes(row) &&
            row.item.nextActor === "person" &&
            row.item.questions.some((q) => q.recipient === "person")
              ? "none"
              : row.item.nextActor,
        },
        relations,
      ),
    );
    entry.label = personal
      ? relevant.find((row) => row.kinds.includes("decision"))?.priority[0] || "操作依頼"
      : perPr[0].priority[0];
    entry.summary =
      relevant
        .map((row) => row.summary)
        .filter(Boolean)
        .join(" · ") || perPr[0].summary;
    if (personal) entry.section = "attention";
    else if (pull?.error || pull?.stale || !pull?.snapshot?.state) entry.section = "unknown";
    else if (pull.snapshot.state === "MERGED") entry.section = "done";
    else if (perPr.some((row) => row.column === "self")) entry.section = "attention";
    else if (perPr.some((row) => row.column === "merge")) entry.section = "candidate";
    else entry.section = "work";
    if (!personal) {
      const classified = perPr.find(
        (row) =>
          row.column ===
          (entry.section === "attention"
            ? "self"
            : entry.section === "candidate"
              ? "merge"
              : "work"),
      );
      entry.label =
        entry.section === "done"
          ? "マージ済み"
          : entry.section === "unknown"
            ? "PR未確認"
            : classified?.priority[0] || entry.label;
      entry.summary = classified?.summary || entry.summary;
    }
  }

  return [...entries.values()].sort((a, b) => {
    const rank = { attention: 0, candidate: 1, work: 2, unknown: 3, consultation: 4, done: 5 };
    const difference = rank[a.section] - rank[b.section];
    if (difference) return difference;
    if (a.section === "attention") {
      const hasQuestion = (entry: ReviewEntry) =>
        entry.rows.some(
          (row) =>
            row.item.pullRequests[0]?.url.toLowerCase() === entry.key &&
            row.item.questions.some((q) => q.recipient === "person"),
        );

      return (
        Number(hasQuestion(b)) - Number(hasQuestion(a)) ||
        (graph.some((entry) => entry.error || entry.stale)
          ? 0
          : b.dependents.length - a.dependents.length)
      );
    }

    return 0;
  });
}
