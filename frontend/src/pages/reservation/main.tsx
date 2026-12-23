import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";

import {
  ReservationConditions,
  type ReservationDraft,
} from "../../features/reservations/conditions";
import { SavedConditions } from "../../features/reservations/saved-conditions";
import {
  useReservationState,
  type Candidate,
} from "../../features/reservations/use-reservation-state";

import "../../shared/styles/style.css";
import "./reservation.css";

const labels: Record<string, string> = {
  awaiting_confirmation: "本人の確認待ち",
  parent_pending: "親の確保待ち",
  ready: "親を確保済み",
  declined: "本人が拒否済み",
  consumed: "消費済み",
  cancelled: "取消済み",
  stopped: "停止済み",
  expired: "期限切れ",
  unknown: "状態不明",
};
const actors: Record<string, string> = {
  person: "本人",
  coordinator: "統括役",
  worker: "担当",
  none: "なし",
  unknown: "未確認",
};

type OperationResult = {
  operationId: string;
  reservationId: string;
  revision: string;
  status: string;
};
type Edit = { revision: string; status: string };

async function action(name: string, data: unknown): Promise<OperationResult | null> {
  const response = await fetch(name, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  if (response.status === 409) {
    const body: unknown = await response.json();
    if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
      throw new Rejected(body.error);
    }
  }
  if (!response.ok) throw Error("操作結果を確認できません");
  const result: unknown = await response.json();
  if (name === "select") return null;
  if (
    !result ||
    typeof result !== "object" ||
    !data ||
    typeof data !== "object" ||
    !("operationId" in data) ||
    !("operationId" in result) ||
    result.operationId !== data.operationId ||
    !("reservationId" in result) ||
    typeof result.reservationId !== "string" ||
    !result.reservationId ||
    !("revision" in result) ||
    typeof result.revision !== "string" ||
    !result.revision ||
    !("status" in result) ||
    typeof result.status !== "string" ||
    !labels[result.status]
  ) {
    throw Error("invalid response");
  }

  return result as OperationResult;
}

class Rejected extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

function App() {
  const { snapshot, error, setError, refresh } = useReservationState();
  const [selected, setSelected] = useState<string[]>([]);
  const [editing, setEditing] = useState<Record<string, Edit>>({});
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState<{ operationId: string; key: string } | null>(null);
  const busy = useRef(false);

  const unresolved = uncertain || snapshot?.pendingOperation || null;

  async function submit(
    name: string,
    data: { operationId?: string; key?: string; [key: string]: unknown },
  ) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    try {
      const result = await action(name, data);
      if (result?.status === "unknown") {
        throw Error("unknown");
      }
      await refresh();
      if ((name === "propose" || name === "cancel") && data.key) {
        setEditing((edits) => {
          const next = { ...edits };
          delete next[data.key!];

          return next;
        });
      }
    } catch (failure) {
      if (failure instanceof Rejected) {
        if (failure.code === "revision_changed" && data.key) {
          setEditing((edits) => {
            const next = { ...edits };
            delete next[data.key!];

            return next;
          });
          if (await refresh()) {
            setError(
              "予約の版が変わりました。保存済みの条件を確認して、変更をやり直してください。",
            );
          }
        } else {
          setError("入力または対象版を確認してください。");
        }
      } else if (data.operationId && data.key) {
        setUncertain({ operationId: data.operationId, key: data.key });
        setError("操作結果を確認できません。同じ操作の状態を照会してください。");
      } else {
        setError("選択を確認できません。画面を再読み込みしてください。");
        setUncertain({ operationId: "", key: "" });
      }
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  async function reconcile() {
    if (!unresolved?.operationId || busy.current) return;
    busy.current = true;
    setPending(true);
    try {
      const result = await action("status", { operationId: unresolved.operationId });
      if (!result || result.status === "unknown") {
        throw Error("unknown");
      }
      await refresh();
      setEditing((edits) => {
        const next = { ...edits };
        delete next[unresolved.key];

        return next;
      });
      setUncertain(null);
    } catch {
      setError("操作結果はまだ確認できません。同じ操作の照会だけを続けてください。");
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  function propose(candidate: Candidate, draft: ReservationDraft, revision: string | null) {
    const convert = (value: string) => new Date(value).toISOString();
    void submit("propose", {
      operationId: crypto.randomUUID(),
      key: candidate.key,
      expectedRevision: revision,
      draft: {
        ...draft,
        startsAt: snapshot?.connected ? draft.startsAt : convert(draft.startsAt),
        endsAt: snapshot?.connected ? draft.endsAt : convert(draft.endsAt),
        expiresAt: convert(draft.expiresAt),
        slotLimit: Number(draft.slotLimit),
        continuationLimit: Number(draft.continuationLimit),
      },
    });
  }

  return (
    <main className="reservation-preview">
      <h1>予約条件の試験</h1>
      <p>
        {snapshot?.connected
          ? "隔離した候補とホストを使います。本人確認と実際の予約はできません。"
          : "架空の候補と模擬結果を使います。この画面から実際の予約はできません。"}
      </p>
      {error && <p role="alert">{error}</p>}
      {unresolved?.operationId && (
        <button type="button" disabled={pending} onClick={() => void reconcile()}>
          操作結果を照会
        </button>
      )}
      {snapshot && (
        <>
          <p>
            枠 {snapshot.slot.id}：{snapshot.slot.startsAt} 〜 {snapshot.slot.endsAt} / 空き{" "}
            {snapshot.available} 件
          </p>
          <p>
            枠の総上限 {snapshot.slot.limit} 件 / 続行上限 {snapshot.slot.maxContinuations} 回 /
            期限 {snapshot.slot.expiresAt} まで
          </p>
          {snapshot.selected === null ? (
            <>
              <h2>対象を選択</h2>
              {snapshot.candidates.map((candidate) => (
                <label key={candidate.key}>
                  <input
                    type="checkbox"
                    checked={selected.includes(candidate.key)}
                    disabled={
                      pending ||
                      !!unresolved ||
                      (!selected.includes(candidate.key) && selected.length >= snapshot.available)
                    }
                    onChange={(event) =>
                      setSelected((previous) =>
                        event.target.checked
                          ? [...previous, candidate.key]
                          : previous.filter((key) => key !== candidate.key),
                      )
                    }
                  />
                  {candidate.task} <small>{candidate.key}</small>
                </label>
              ))}
              <button
                type="button"
                disabled={!selected.length || pending || !!unresolved}
                onClick={() => void submit("select", { keys: selected })}
              >
                選択を確定
              </button>
            </>
          ) : (
            snapshot.candidates
              .filter((candidate) => snapshot.selected?.includes(candidate.key))
              .map((candidate) => {
                const edit = editing[candidate.key];
                const current = candidate.reservation;
                const stale =
                  !!edit &&
                  (!current ||
                    edit.revision !== current.revision ||
                    edit.status !== current.status);

                return (
                  <section key={candidate.key}>
                    {candidate.reservation && (
                      <>
                        <h2>{candidate.task}</h2>
                        <p>状態：{labels[candidate.reservation.status] ?? "照会不能"}</p>
                        <SavedConditions proposal={candidate.reservation.proposal} />
                        {candidate.morningUnavailable && <p>対応する朝報を確認できません。</p>}
                        {candidate.morningReport && (
                          <section aria-label="朝報">
                            <h3>朝報</h3>
                            <p>進捗：{candidate.morningReport.progress}</p>
                            <p>停止理由：{candidate.morningReport.blocker || "未確認"}</p>
                            <p>
                              次に動く人：{actors[candidate.morningReport.nextActor] ?? "未確認"}
                            </p>
                            {Object.values(candidate.morningReport.coverage || {}).some(
                              (value) => !["complete", "observed", "reported"].includes(value),
                            ) && <p>一部の報告情報は未確認です。</p>}
                            {candidate.morningReport.questions
                              .filter((question) => question.recipient === "person")
                              .map((question) => (
                                <p key={question.id}>本人への質問：{question.text}</p>
                              ))}
                            <p>
                              到達確認：
                              {candidate.morningReport.completion.verified ? "確認済み" : "未確認"}
                              {candidate.morningReport.completion.reason &&
                                `（${candidate.morningReport.completion.reason}）`}
                            </p>
                          </section>
                        )}
                        {["awaiting_confirmation", "parent_pending", "ready", "declined"].includes(
                          candidate.reservation.status,
                        ) && (
                          <button
                            type="button"
                            disabled={pending || !!unresolved}
                            onClick={() =>
                              setEditing((edits) => ({
                                ...edits,
                                [candidate.key]: {
                                  revision: candidate.reservation!.revision,
                                  status: candidate.reservation!.status,
                                },
                              }))
                            }
                          >
                            条件を変更
                          </button>
                        )}
                        {[
                          "awaiting_confirmation",
                          "parent_pending",
                          "ready",
                          "declined",
                          "consumed",
                        ].includes(candidate.reservation.status) && (
                          <button
                            type="button"
                            disabled={pending || !!unresolved}
                            onClick={() =>
                              void submit("cancel", {
                                operationId: crypto.randomUUID(),
                                key: candidate.key,
                                revision: candidate.reservation?.revision,
                              })
                            }
                          >
                            取消
                          </button>
                        )}
                      </>
                    )}
                    {stale && (
                      <p role="alert">
                        予約の版または状態が変わりました。保存済みの条件を確認して、変更をやり直してください。
                      </p>
                    )}
                    {((!current && !edit) || (edit && !stale)) && (
                      <ReservationConditions
                        key={`${candidate.key}:${edit?.revision ?? "new"}:${edit?.status ?? "new"}`}
                        candidate={candidate}
                        slot={snapshot.slot}
                        fixedSlot={snapshot.connected}
                        pending={pending || !!unresolved}
                        onPropose={(draft) => propose(candidate, draft, edit?.revision ?? null)}
                      />
                    )}
                  </section>
                );
              })
          )}
        </>
      )}
    </main>
  );
}

createRoot(document.getElementById("reservation")!).render(<App />);
