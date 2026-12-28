import type { Item, PrGraphEntry } from "../../shared/api/report.ts";
import { currentObservation } from "./common-report.ts";
import type { Row } from "./report.ts";

function verification(entry: PrGraphEntry, item: Item) {
  const snapshot = entry.snapshot;
  const observation = currentObservation(entry, item);
  const { review, pr } = observation ?? {};
  const all = pr?.allChecks;
  const checks = pr?.checks;
  const current = !!snapshot?.head && !entry.stale && !entry.error;
  const reviewed =
    current &&
    review?.status === "answered" &&
    review.head === snapshot?.head &&
    review.verdict === "lgtm";
  const states = entry.runChecks?.head === snapshot?.head ? entry.runChecks?.states : undefined;

  function result() {
    if (entry.stale || entry.error || snapshot?.ciStale) return "CI未確認";
    if (
      snapshot?.ci === "CI失敗" ||
      snapshot?.ciState === "failure" ||
      (all?.failed ?? 0) > 0 ||
      (checks?.failed ?? 0) > 0
    ) {
      return "CI失敗";
    }
    if (
      snapshot?.ci === "CI待ち" ||
      snapshot?.ciState === "pending" ||
      (all?.pending ?? 0) > 0 ||
      (checks?.pending ?? 0) > 0
    ) {
      return "CI実行待ち";
    }
    if (!current || !Array.isArray(states) || !states.length) return "CI未確認";
    if (
      all &&
      (all.total !== states.length ||
        all.passed !== all.total ||
        all.pending !== 0 ||
        all.failed !== 0)
    ) {
      return "CI未確認";
    }
    if (
      states.some((state) =>
        [
          "FAILURE",
          "CANCELLED",
          "TIMED_OUT",
          "ERROR",
          "ACTION_REQUIRED",
          "STARTUP_FAILURE",
        ].includes(state),
      )
    ) {
      return "CI失敗";
    }
    if (states.includes("SKIPPED") || states.includes("NEUTRAL")) return "CIスキップあり";

    return states.every((state) => state === "SUCCESS") ? "CI成功" : "CI未確認";
  }

  const ci = result();
  const required =
    checks && Number.isSafeInteger(checks.required) && checks.required > 0
      ? "必須チェック " + checks.required + "件"
      : "必須チェックの指定は未確認";
  const conflict =
    !entry.stale && !entry.error && snapshot?.state === "OPEN" && snapshot.merge === "DIRTY";

  return { entry, ci, reviewed, required, conflict };
}

export function boardRow(row: Row) {
  const { item, kinds } = row;
  const checks = item.pullRequests.map((entry) => verification(entry, item));
  const conflicts = checks.filter((c) => c.conflict);
  const primary =
    conflicts[0]?.entry ??
    item.pullRequests.find((p) => p.snapshot?.state !== "MERGED") ??
    item.pullRequests[0];
  const title =
    (checks.length === 1 &&
      !primary?.titleStale &&
      !primary?.stale &&
      !primary?.error &&
      (primary?.title?.trim() || primary?.branches?.title?.trim())) ||
    item.title;
  const draft = item.completion.target === "draft_pr";
  const complete = item.completion.verified;
  const personal = kinds.length > 0 || item.nextActor === "person";
  const active = item.nextActor === "worker" || item.nextActor === "coordinator";
  const owner =
    kinds.includes("action") && kinds.includes("decision")
      ? "本人の判断・操作待ち"
      : personal
        ? kinds.includes("decision")
          ? "本人の判断待ち"
          : "本人の操作待ち"
        : active
          ? item.actor + "が対応中"
          : "担当は未確認";
  const conflict = conflicts
    .map(({ entry }) => {
      const prefix = checks.length > 1 ? "PR #" + entry.url.split("/").pop() + " " : "";

      return (
        prefix + (entry.branches?.baseName ? entry.branches.baseName + "との競合あり" : "競合あり")
      );
    })
    .join("、");
  const outcome = draft
    ? complete
      ? "Draft PR作成の依頼を完了"
      : "Draft PR作成の完了条件は未確認"
    : item.target + (complete ? "の目標を達成" : "の達成は未確認");
  const blocker = item.blocker === "必須チェックの設定は未確認" ? null : item.blocker;
  const failed = checks.some((c) => c.ci === "CI失敗" && c.entry.snapshot?.state === "OPEN");
  const finished =
    draft &&
    complete &&
    !personal &&
    !item.questions.length &&
    !blocker &&
    !failed &&
    checks.every(
      ({ entry }) =>
        !entry.error &&
        !entry.stale &&
        entry.snapshot?.state === "OPEN" &&
        entry.snapshot.draft &&
        !entry.snapshot.unresolvedThreads &&
        entry.snapshot.reviewDecision !== "CHANGES_REQUESTED",
    );
  const unconfirmedMerge =
    row.column === "merge" &&
    checks.some((c) => c.entry.snapshot?.state !== "MERGED" && c.ci !== "CI成功");
  const lane =
    conflict || unconfirmedMerge || (failed && !active) ? "self" : finished ? "done" : row.column;

  function nextAction() {
    if (conflict || personal) return owner;
    if (lane === "done") return "";
    if (active) return owner;
    if (failed) return "CIの修正待ち";
    if (unconfirmedMerge) return "CI要確認";

    return row.priority[0];
  }

  const action = nextAction();
  const note = kinds.length
    ? row.summary
    : blocker || (!draft && row.column !== "done" && row.column !== "merge" ? row.summary : "");

  return { ...row, checks, primary, title, lane, action, note, conflictText: conflict, outcome };
}

export type BoardRow = ReturnType<typeof boardRow>;
