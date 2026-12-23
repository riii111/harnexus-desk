import type { Item, Pull, Report } from "../../shared/api/report.ts";

export const columns: [string, string][] = [
  ["self", "対応待ち"],
  ["work", "対応中"],
  ["stopped", "停止"],
  ["ci", "CI・マージ待ち"],
  ["done", "完了"],
];

function failedCi(pull: Pull) {
  return pull.ci?.includes("CI失敗");
}

function readyToMerge(pull: Pull) {
  return (
    pull.state === "OPEN" &&
    !pull.draft &&
    !!pull.ci &&
    !pull.ciStale &&
    !/未取得|未確認|未完了|キャンセル|失敗/.test(pull.ci) &&
    pull.merge !== "DIRTY"
  );
}

export function describe(state: Report, item: Item) {
  const { pulls, questions, nextActor, blocker, completion } = item;
  const pendingPulls = pulls.filter((p) => p.state !== "MERGED");
  const conflict = pendingPulls.some((p) => p.merge === "DIRTY");
  const ciFailure = pendingPulls.find(failedCi);
  const unread = !state.seen.some(
    (seen) => seen.target === item.key && seen.revision === item.revision,
  );
  const personal = questions.filter((q) => q.recipient === "person");
  const active = nextActor === "worker" || nextActor === "coordinator";

  function classify() {
    if (personal.length || (!questions.length && nextActor === "person")) return "self";
    if (active) return "work";
    if (!completion.verified && blocker) return "stopped";
    if (questions.length) return "work";
    if (completion.verified && !conflict && !ciFailure) return "done";
    if (!pulls.length) return "work";

    return pendingPulls.length && pendingPulls.every(readyToMerge) ? "ci" : "stopped";
  }

  const column = classify();

  function priorityStatus(): [string, boolean] {
    if (column === "self") {
      return [personal[0]?.kind === "decision" ? "判断待ち" : "操作依頼", false];
    }
    if (column === "stopped") return ["停止", true];
    if (conflict) return ["競合", true];
    if (ciFailure) return [(ciFailure.ciStale ? "前回確認: " : "") + "CI失敗", true];
    if (column === "work") {
      return [active || completion.verified ? "対応中" : "統括確認待ち", false];
    }

    return [column === "ci" ? "CI・マージ待ち" : "完了", false];
  }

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
    if (personal.length) return personal[0].text;
    if (questions.length) return "統括役の振り分け待ち";
    if (column === "self") return blocker || "本人の対応待ち";
    if (column === "ci") {
      return pendingPulls
        .map((p) => (pendingPulls.length > 1 ? `PR #${p.url.split("/").pop()}: ${p.ci}` : p.ci))
        .join(" · ");
    }

    return column === "done" ? "" : blocker || item.progress;
  }

  return {
    item,
    column,
    priority: priorityStatus(),
    status: parts.join(" · "),
    unread,
    summary: summary(),
    kinds: personal.map((q) => q.kind),
    conflict,
    ciFailure,
  };
}

export type Row = ReturnType<typeof describe>;
