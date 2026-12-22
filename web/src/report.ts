import type { PrGraphEntry } from "./pr-graph.ts";

export type Worker = {
  thread?: string;
  turnId?: string;
  report?: string;
  status?: string;
  sendable?: boolean;
  reason?: string;
};
export type Pull = {
  url: string;
  state: string;
  head?: string;
  base?: string;
  draft?: boolean;
  merge?: string;
  ci?: string;
  ciStale?: boolean;
  ciState?: string;
  checked?: string;
  ciChecked?: string;
};
export type Observation = {
  worker?: Worker;
  pr?: Pull;
  workerError?: string;
  workerChecked?: string;
  prError?: string;
  reviewError?: string;
  reviewChecked?: string;
  review?: { status: string; stage: string };
  completion?: string;
  completionReason?: string;
  testEvidence?: string;
  handoff?: { state: string; reason?: string };
  draftPhase?: string;
  prUrl?: string;
  prRequired?: boolean;
  unassignedAction?: string;
  question?: string | null;
  questionKind?: string;
};
export type Item = {
  key: string;
  group: string;
  title: string;
  error?: string;
  observation?: Observation;
  workerThread?: string;
  workerTurn?: string;
  question?: string;
  questionKind?: string;
  questionReason?: string;
  dependencies?: string[];
  summary?: string;
  checked?: string;
  reportRecordedAt?: string;
};
export type Choice = { choice?: string; other?: string };
export type Option = { text: string; kind?: string; recommended?: boolean; reason?: string };
export type Question = {
  id: string;
  item: string;
  worker: string;
  turn: string;
  state: string;
  pending?: boolean;
  answer?: { body?: string; hold?: boolean; request?: string };
  draft?: Choice;
  data: {
    recipient: string;
    text: string;
    kind: string;
    reason?: string;
    notify?: boolean;
    options?: Option[];
  };
};
export type RequestRow = {
  id: string;
  item: string;
  worker: string;
  turn?: string;
  baseline?: string;
  wire_format?: string;
  body: string;
  answer?: string;
  created: number;
  state: string;
  decision?: string;
  decisionKind?: string;
  pr?: string;
  head?: string;
  base?: string;
};
export type Report = {
  items: Item[];
  excluded: string[];
  hideDone?: boolean;
  refreshing: boolean;
  prGraph?: PrGraphEntry[];
  team: { id: string; state: string; body: string; answer?: string; targets: string }[];
  teamSelected?: string[];
  drafts: Record<string, { body: string; mode: string; worker?: string | null }>;
  consultations: RequestRow[];
  questions?: Question[];
  dismissedQuestions?: Record<
    string,
    string | { question: string; worker: string | null; turn: string | null }
  >;
};

export const empty: Report = {
  items: [],
  excluded: [],
  refreshing: false,
  team: [],
  drafts: {},
  consultations: [],
};

export function identity(q: Question) {
  return { item: q.item, worker: q.worker, turn: q.turn, questionId: q.id };
}

export function displayed(item: Item) {
  const p = item.observation?.pr;

  return {
    worker: item.observation?.worker?.thread || null,
    pr: p?.url || null,
    base: p?.base || null,
    head: p?.head || null,
  };
}

export function shortTime(value: string | number) {
  return new Date(value).toLocaleString(undefined, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export const columns: [string, string][] = [
  ["self", "対応待ち"],
  ["work", "対応中"],
  ["stopped", "停止"],
  ["ci", "CI・マージ待ち"],
  ["done", "完了"],
];

export function describe(state: Report, item: Item) {
  const requests = state.consultations.filter((r) => r.item === item.key);
  const unread = requests.some((r) => r.state === "unread");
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
    openQuestions.length > 0 ||
    (!questionRows.length && reportQuestion) ||
    openDecisions.length > 0;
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
    (item.observation?.pr?.state === "MERGED" || item.observation?.completion === "verified") &&
    !waiting &&
    !questionRows.some((q) => q.state === "claimed") &&
    !active;

  function status(item: Item) {
    const obs = item.observation || {},
      p = obs.pr,
      w = obs.worker || {};
    let parts = [];
    if (p) {
      const prParts = [];
      if (p.state === "MERGED") prParts.push("マージ済み");
      else if (p.state === "CLOSED") prParts.push("クローズ");
      else if (p.draft) prParts.push("Draft PR");
      if (p.merge === "DIRTY") prParts.push("競合");
      if (prParts.length) {
        parts.push((obs.prError ? staleLabel("PRの状態", p.checked) : "") + prParts.join(" · "));
      }
      if (p.ci) {
        parts.push((p.ciStale || obs.prError ? staleLabel("CI結果", p.ciChecked) : "") + p.ci);
      }
    } else if (obs.prRequired && !obs.prUrl) parts.push("PR未作成");
    if (w.status === "active" || w.status === "inProgress") {
      parts.push(
        (obs.workerError ? staleLabel("担当の状態", obs.workerChecked) : "") + "担当が対応中",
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
    const pull = item.observation?.pr;
    if (!["self", "stopped"].includes(column) && pull?.merge === "DIRTY") return ["競合", true];
    if (
      !["self", "stopped"].includes(column) &&
      pull?.ci?.includes("CI失敗") &&
      pull?.ciState !== "success"
    ) {
      return [(pull.ciStale ? "前回確認: " : "") + "CI失敗", true];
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
    if (column === "ci" && item.observation?.draftPhase === "ci_pending") return ["CI待ち", false];

    return [labels[column], column === "stopped"];
  }

  function classify() {
    if (waiting) return "self";
    const obs = item.observation || {},
      p = obs.pr;
    if (!obs.reviewError && obs.review?.status === "failed") return "stopped";
    if (!obs.workerError && active) return "work";
    if (!item.error && !obs.reviewError && obs.review?.status === "waiting") return "work";
    if (done) return "done";
    if (!item.error && questionRows.some((q) => q.state === "claimed")) return "work";
    if (!item.error && obs.draftPhase === "ci_pending") return "ci";
    if (obs.completion === "stopped") return "stopped";
    if (["sent", "claimed"].includes(obs.handoff?.state ?? "")) return "work";
    if (item.error || obs.reviewError || !questionKnown) return "stopped";
    if (
      p?.state === "OPEN" &&
      !p.draft &&
      p.ci &&
      !p.ciStale &&
      !/未取得|未確認|未完了|キャンセル|失敗/.test(p.ci) &&
      p.merge !== "DIRTY"
    ) {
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
            : item.observation?.review?.stage
        : column === "stopped"
          ? item.observation?.review?.status === "failed"
            ? item.observation.review.stage
            : handoff?.reason || item.observation?.completionReason || "統括役への引き取りが未開始"
          : column === "ci"
            ? item.observation?.pr?.ci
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
  };
}

export type Row = ReturnType<typeof describe>;
