import type { Item, Report } from "../../shared/api/report.ts";
import { prGraphRelations, prStatus } from "../../shared/lib/pr-graph.ts";

export const columns: [string, string][] = [
  ["self", "要対応"],
  ["work", "進行中"],
  ["merge", "マージ可能"],
  ["done", "完了"],
];

export function describe(state: Report, item: Item, relations = prGraphRelations(state.prGraph)) {
  const { pulls, questions, nextActor, blocker, completion } = item;
  const pendingPulls = pulls.filter((p) => p.state !== "MERGED");
  const conflict = pendingPulls.some((p) => p.merge === "DIRTY");
  const ciFailure = pendingPulls.find((p) => p.ci?.includes("CI失敗"));
  const unread = !state.seen.some(
    (seen) => seen.target === item.key && seen.revision === item.revision,
  );
  const personal = questions.filter((q) => q.recipient === "person");
  const active = nextActor === "worker" || nextActor === "coordinator";

  const decision = personal.find((q) => q.kind === "decision");
  const pending = item.pullRequests.filter((entry) => entry.snapshot?.state !== "MERGED");
  const statuses = pending.map((entry) => prStatus(entry, relations));
  const failed =
    conflict ||
    ciFailure ||
    statuses.some((s) => s.ci === "failure" || s.review === "CHANGES_REQUESTED");
  const uncertain = item.pullRequests.some(
    (entry) =>
      entry.stale || entry.error || (entry.snapshot?.state !== "MERGED" && entry.snapshot?.ciStale),
  );
  const openWaiting =
    completion.verified &&
    completion.target === "draft_pr" &&
    pending.length > 0 &&
    !uncertain &&
    !failed &&
    !blocker &&
    pending.every(
      (entry) =>
        !entry.snapshot?.unresolvedThreads &&
        (!entry.snapshot?.ci || entry.snapshot.ci === "CI成功"),
    ) &&
    statuses.every((s) => s.state === "Draft" && s.ci !== "pending" && s.ci !== "unknown");
  const ready =
    pending.length > 0 &&
    !uncertain &&
    !failed &&
    pending.every((entry) => !entry.snapshot?.ci || entry.snapshot.ci === "CI成功") &&
    statuses.every((s) => s.candidate && s.review === "APPROVED");

  function classify(): [string, string, boolean] {
    if (decision) return ["self", "判断待ち", false];
    if (personal.length) return ["self", "操作依頼", false];
    if (active || questions.length) return ["work", "進行中", false];
    if (openWaiting) return ["self", "Open待ち", false];
    if (nextActor === "person") return ["self", "操作依頼", false];
    if (
      blocker ||
      failed ||
      uncertain ||
      statuses.some((s) => s.state === "Closed" || s.state === "未確認")
    ) {
      return ["self", "要確認", true];
    }
    if (ready) return ["merge", "マージ可能", false];
    if (pending.length) {
      if (statuses.some((s) => s.state === "Draft") && completion.verified) {
        return ["self", "要確認", true];
      }

      return ["work", "進行中", false];
    }
    if (completion.verified) return ["done", "完了", false];

    return ["work", "統括確認待ち", false];
  }

  const [column, label, warning] = classify();
  const priority: [string, boolean] = [label, warning];
  const prLabels = statuses.map((s, index) => {
    const entry = pending[index];
    const prefix = pulls.length > 1 ? "#" + entry.url.split("/").pop() + " " : "";
    if (entry.error || entry.stale) return prefix + "PR未確認";
    if (s.state !== "Open") return prefix + s.state;
    if (entry.snapshot?.draft !== false) return prefix + "Draft状態未確認";
    const review =
      s.review === "APPROVED"
        ? "承認済み"
        : s.review === "CHANGES_REQUESTED"
          ? "変更依頼"
          : s.review === "REVIEW_REQUIRED"
            ? "レビュー待ち"
            : "レビュー未確認";

    const reason = s.blockers.find((reason) => reason !== review);

    return [prefix + "Open", review, reason].filter(Boolean).join(" · ");
  });
  const parts: string[] = [];
  for (const p of pulls) {
    const prParts = [];
    const prefix = pulls.length > 1 ? `PR #${p.url.split("/").pop()}: ` : "";
    if (p.state === "MERGED") prParts.push("マージ済み");
    else if (p.state === "CLOSED") prParts.push("クローズ");
    else if (p.draft) prParts.push("Draft PR");
    if (p.merge === "DIRTY") prParts.push("競合");
    if (prParts.length) parts.push(prefix + prParts.join(" · "));
    if (p.ci) parts.push(prefix + (p.ciStale ? "前回確認のCI結果（時刻不明）: " : "") + p.ci);
  }
  if (active) parts.push(item.actor + "が対応中");

  function summary() {
    if (personal.length) return (decision ?? personal[0]).text;
    if (questions.length) return "統括役の振り分け待ち";
    if (label === "Open待ち") return "Draftを確認し、Ready for reviewに変更してください";
    if (column === "self") return blocker || item.progress;
    if (column === "merge") {
      return pendingPulls
        .map((p) => (pendingPulls.length > 1 ? `PR #${p.url.split("/").pop()}: ${p.ci}` : p.ci))
        .join(" · ");
    }

    return column === "done" ? "" : blocker || item.progress;
  }

  return {
    item,
    column,
    priority,
    prLabels,
    status: parts.join(" · "),
    unread,
    summary: summary(),
    kinds: personal.map((q) => q.kind),
    conflict,
    ciFailure,
  };
}

export type Row = ReturnType<typeof describe>;
