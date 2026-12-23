import type { Item, Pull, Report } from "../../shared/api/report.ts";
import { shortTime } from "../../shared/lib/short-time.ts";

export const empty: Report = {
  items: [],
  excluded: [],
  refreshing: false,
  team: [],
  drafts: {},
  consultations: [],
};

export const columns: [string, string][] = [
  ["self", "対応待ち"],
  ["work", "対応中"],
  ["stopped", "停止"],
  ["ci", "CI・マージ待ち"],
  ["done", "完了"],
];

function failedCi(pull: Pull) {
  return pull.ci?.includes("CI失敗") && pull.ciState !== "success";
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
  const requests = state.consultations.filter((r) => r.item === item.key);
  const pulls = item.common?.pulls ?? (item.observation?.pr ? [item.observation.pr] : []);
  const pendingPulls = item.common ? pulls.filter((pull) => pull.state !== "MERGED") : pulls;
  const conflict = pendingPulls.some((pull) => pull.merge === "DIRTY");
  const ciFailure = pendingPulls.find(failedCi);
  const unread =
    requests.some((r) => r.state === "unread") ||
    !!(
      item.common &&
      !state.legacy?.seen.some(
        (seen) => seen.target === item.key && seen.revision === item.common?.revision,
      )
    );
  const questionText = (() => {
    const obs = item.observation || {},
      worker = obs.worker || {};
    const q =
      obs.unassignedAction ||
      (Object.hasOwn(obs, "question")
        ? obs.question
        : item.workerThread &&
            item.workerThread === worker.thread &&
            item.workerTurn &&
            item.workerTurn === worker.turnId
          ? item.question
          : null);
    if (!q) return null;
    if (
      requests.some(
        (r) => r.worker === worker.thread && r.turn === worker.turnId && r.decision === q,
      )
    ) {
      return null;
    }

    return q;
  })();
  const allQuestionRows = (state.questions || []).filter((q) => q.item === item.key);
  const confirmedWorker =
    (!item.observation?.workerError && item.observation?.worker?.thread) || null;
  const questionRows = allQuestionRows.filter(
    (q) => !confirmedWorker || q.worker === confirmedWorker,
  );
  const previousQuestions = confirmedWorker
    ? allQuestionRows.filter((q) => q.worker !== confirmedWorker && q.state !== "completed")
    : [];
  const openDecisions = requests.filter(
    (r) =>
      r.decision &&
      !r.resolution &&
      r.state !== "closed" &&
      (!confirmedWorker || r.worker === confirmedWorker) &&
      !questionRows.some((q) => q.id === "legacy" && q.worker === r.worker && q.turn === r.turn),
  );
  const openQuestions = questionRows.filter((q) => q.state === "open");
  const reportQuestion = (() => {
    const q = questionText,
      dismissed = state.dismissedQuestions?.[item.key],
      worker = item.observation?.worker || {};
    if (!q) return false;
    if (typeof dismissed === "string") {
      return !(
        item.workerThread === worker.thread &&
        item.workerTurn &&
        item.workerTurn === worker.turnId &&
        dismissed === q
      );
    }

    return !(
      dismissed?.question === q &&
      dismissed?.worker === (worker.thread || null) &&
      dismissed?.turn === (worker.turnId || null)
    );
  })();
  const waiting =
    openQuestions.some((q) => q.data.recipient === "person") ||
    openDecisions.length > 0 ||
    !!(item.common && item.observation?.unassignedAction && !questionRows.length && reportQuestion);
  const coordinatorWaiting =
    openQuestions.some((q) => q.data.recipient !== "person") ||
    (!item.common && !questionRows.length && reportQuestion);
  const active = ["active", "inProgress"].includes(item.observation?.worker?.status ?? "");
  const questionKnown =
    Object.hasOwn(item.observation || {}, "question") ||
    questionRows.length > 0 ||
    !!(
      item.workerThread &&
      item.workerThread === item.observation?.worker?.thread &&
      item.workerTurn &&
      item.workerTurn === item.observation?.worker?.turnId
    );
  const done =
    questionKnown &&
    !item.error &&
    !item.observation?.workerError &&
    !item.observation?.reviewError &&
    (item.common
      ? item.observation?.completion === "verified"
      : item.observation?.pr?.state === "MERGED" || item.observation?.completion === "verified") &&
    (!item.common || (!conflict && !ciFailure)) &&
    !waiting &&
    !questionRows.some((q) => q.state === "claimed") &&
    !active;

  function status(item: Item) {
    const obs = item.observation || {},
      w = obs.worker || {};
    let parts = [];
    for (const p of pulls) {
      const prParts = [];
      const prefix = pulls.length > 1 ? `PR #${p.url.split("/").pop()}: ` : "";
      if (p.state === "MERGED") prParts.push("マージ済み");
      else if (p.state === "CLOSED") prParts.push("クローズ");
      else if (p.draft) prParts.push("Draft PR");
      if (p.merge === "DIRTY") prParts.push("競合");
      if (prParts.length) {
        parts.push(
          prefix + (obs.prError ? staleLabel("PRの状態", p.checked) : "") + prParts.join(" · "),
        );
      }
      if (p.ci) {
        parts.push(
          prefix + (p.ciStale || obs.prError ? staleLabel("CI結果", p.ciChecked) : "") + p.ci,
        );
      }
    }
    if (!pulls.length && obs.prRequired && !obs.prUrl) parts.push("PR未作成");
    if (w.status === "active" || w.status === "inProgress") {
      parts.push(
        (obs.workerError ? staleLabel("担当の状態", obs.workerChecked) : "") +
          (item.common?.nextActor === "統括役" ? "統括役が対応中" : "担当が対応中"),
      );
    }
    if (requests.some((r) => ["reserved", "unknown"].includes(r.state))) {
      parts.push("相談の送達を確認中");
    } else if (requests.some((r) => r.state === "sent")) parts.push("相談の回答待ち");
    if (obs.review?.stage) {
      parts.push(
        (obs.reviewError ? staleLabel("レビュー", obs.reviewChecked) : "") + obs.review.stage,
      );
    }

    return parts.join(" · ");
  }

  function staleLabel(name: string, checked?: string) {
    return checked
      ? shortTime(checked) + "時点の" + name + ": "
      : "前回確認の" + name + "（時刻不明）: ";
  }

  function priorityStatus(): [string, boolean] {
    const requested = openDecisions[0];
    const kind =
      openQuestions.find((q) => q.data.recipient === "person")?.data.kind ||
      (requested
        ? requested.decisionKind
        : item.observation?.unassignedAction
          ? "action"
          : item.observation?.questionKind || item.questionKind);
    const selfLabel =
      openQuestions.length && !openQuestions.some((q) => q.data.recipient === "person")
        ? "振り分け待ち"
        : kind === "decision"
          ? "判断待ち"
          : kind === "action"
            ? "操作依頼"
            : "確認事項";
    if (!["self", "stopped"].includes(column) && conflict) return ["競合", true];
    if (!["self", "stopped"].includes(column) && ciFailure) {
      return [(ciFailure.ciStale ? "前回確認: " : "") + "CI失敗", true];
    }
    const labels = {
      self: selfLabel,
      work: "対応中",
      stopped: "停止",
      ci: "CI・マージ待ち",
      done: "完了",
    };
    if (column === "work" && item.observation?.review?.status === "waiting") {
      return ["レビュー待ち", false];
    }
    if (column === "work" && item.observation?.completion === "unknown" && !active) {
      return ["統括確認待ち", false];
    }
    if (column === "ci" && item.observation?.draftPhase === "ci_pending") return ["CI待ち", false];

    return [labels[column], column === "stopped"];
  }

  function classify() {
    if (waiting) return "self";
    const obs = item.observation || {},
      p = obs.pr;
    if (!obs.reviewError && obs.review?.status === "failed") return "stopped";
    if (!obs.workerError && active) return "work";
    if (obs.completion === "stopped") return "stopped";
    if (coordinatorWaiting) return "work";
    if (!item.error && !obs.reviewError && obs.review?.status === "waiting") return "work";
    if (done) return "done";
    if (!item.error && questionRows.some((q) => q.state === "claimed")) return "work";
    if (!item.error && obs.draftPhase === "ci_pending") return "ci";
    if (!item.error && obs.draftPhase === "merge_pending") return "ci";
    if (["sent", "claimed"].includes(obs.handoff?.state ?? "")) return "work";
    if (item.error || obs.reviewError || !questionKnown) return "stopped";
    if (item.common) {
      if (!pulls.length && obs.completion === "unknown") return "work";

      return pendingPulls.length > 0 && pendingPulls.every(readyToMerge) ? "ci" : "stopped";
    }
    if (
      obs.completion === "unknown" &&
      !["stopped", "delivery_unknown"].includes(obs.handoff?.state ?? "")
    ) {
      return "work";
    }
    if (p && readyToMerge(p)) {
      return "ci";
    }

    return "stopped";
  }

  const column = classify();

  function itemSummary(item: Item) {
    const decisions = openDecisions,
      handoff = item.observation?.handoff;

    return (
      openQuestions.find((q) => q.data.recipient !== "coordinator")?.data.text ||
      (openQuestions.length ? "統括役の振り分け待ち" : "") ||
      decisions[0]?.decision ||
      (!questionRows.length && reportQuestion && questionText) ||
      (column === "work"
        ? handoff?.state === "claimed"
          ? "統括役が報告・コミット・検証結果を照合"
          : handoff?.state === "sent"
            ? "統括役が報告・コミット・検証結果を照合予定"
            : item.observation?.completionReason || item.observation?.review?.stage
        : column === "stopped"
          ? item.observation?.review?.status === "failed"
            ? item.observation.review.stage
            : handoff?.reason || item.observation?.completionReason || "統括役への引き取りが未開始"
          : column === "ci"
            ? pendingPulls
                .map((pull) =>
                  pendingPulls.length > 1
                    ? `PR #${pull.url.split("/").pop()}: ${pull.ci}`
                    : pull.ci,
                )
                .join(" · ")
            : "")
    );
  }

  return {
    item,
    column: column,
    priority: priorityStatus(),
    status: status(item),
    unread: unread,
    summary: itemSummary(item) || "",
    kinds: openQuestions.filter((q) => q.data.recipient === "person").map((q) => q.data.kind),
    questions: questionRows,
    previous: previousQuestions,
    decisions: openDecisions,
    question: questionText,
    history: requests,
    conflict,
    ciFailure,
  };
}

export type Row = ReturnType<typeof describe>;
