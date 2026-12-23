import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";

import {
  ReservationConditions,
  type ReservationDraft,
} from "../../features/reservations/conditions";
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
  consumed: "消費済み",
  cancelled: "取消済み",
  stopped: "停止済み",
  expired: "期限切れ",
  unknown: "状態不明",
};

async function action(name: string, data: unknown) {
  const response = await fetch(name, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  if (response.status === 409) {
    const body: unknown = await response.json();
    if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
      throw new Rejected();
    }
  }
  if (!response.ok) throw Error("操作結果を確認できません");
  const result: unknown = await response.json();
  if (name !== "select") {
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
  }

  return result;
}

class Rejected extends Error {}

function App() {
  const { snapshot, error, setError, refresh } = useReservationState();
  const [selected, setSelected] = useState<string[]>([]);
  const [editing, setEditing] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState<{ operationId: string; key: string } | null>(null);
  const busy = useRef(false);

  async function submit(
    name: string,
    data: { operationId?: string; key?: string; [key: string]: unknown },
  ) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    try {
      const result = await action(name, data);
      if (
        name !== "select" &&
        result &&
        typeof result === "object" &&
        "status" in result &&
        result.status === "unknown"
      ) {
        throw Error("unknown");
      }
      await refresh();
      if (name === "propose") {
        setEditing((keys) => keys.filter((key) => key !== (data as { key: string }).key));
      }
    } catch (failure) {
      if (failure instanceof Rejected) {
        setError("入力または対象版を確認してください。");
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
    if (!uncertain?.operationId || busy.current) return;
    busy.current = true;
    setPending(true);
    try {
      const result = await action("status", { operationId: uncertain.operationId });
      if (
        !result ||
        typeof result !== "object" ||
        !("status" in result) ||
        result.status === "unknown" ||
        !("operationId" in result) ||
        result.operationId !== uncertain.operationId ||
        typeof result.status !== "string" ||
        !labels[result.status]
      ) {
        throw Error("unknown");
      }
      await refresh();
      setEditing((keys) => keys.filter((key) => key !== uncertain.key));
      setUncertain(null);
    } catch {
      setError("操作結果はまだ確認できません。同じ操作の照会だけを続けてください。");
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  function propose(candidate: Candidate, draft: ReservationDraft) {
    const convert = (value: string) => new Date(value).toISOString();
    void submit("propose", {
      operationId: crypto.randomUUID(),
      key: candidate.key,
      expectedRevision: candidate.reservation?.revision ?? null,
      draft: {
        ...draft,
        startsAt: convert(draft.startsAt),
        endsAt: convert(draft.endsAt),
        expiresAt: convert(draft.expiresAt),
        slotLimit: Number(draft.slotLimit),
        continuationLimit: Number(draft.continuationLimit),
      },
    });
  }

  return (
    <main className="reservation-preview">
      <h1>予約条件の試験</h1>
      <p>架空の候補と模擬結果を使います。この画面から実際の予約はできません。</p>
      {error && <p role="alert">{error}</p>}
      {uncertain?.operationId && (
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
                      !!uncertain ||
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
                  {candidate.task}
                </label>
              ))}
              <button
                type="button"
                disabled={!selected.length || pending || !!uncertain}
                onClick={() => void submit("select", { keys: selected })}
              >
                選択を確定
              </button>
            </>
          ) : (
            snapshot.candidates
              .filter((candidate) => snapshot.selected?.includes(candidate.key))
              .map((candidate) => (
                <section key={candidate.key}>
                  {candidate.reservation && (
                    <>
                      <h2>{candidate.task}</h2>
                      <p>状態：{labels[candidate.reservation.status] ?? "照会不能"}</p>
                      {["awaiting_confirmation", "parent_pending", "ready"].includes(
                        candidate.reservation.status,
                      ) && (
                        <button
                          type="button"
                          disabled={pending || !!uncertain}
                          onClick={() => setEditing((keys) => [...keys, candidate.key])}
                        >
                          条件を変更
                        </button>
                      )}
                      {["awaiting_confirmation", "parent_pending", "ready", "consumed"].includes(
                        candidate.reservation.status,
                      ) && (
                        <button
                          type="button"
                          disabled={pending || !!uncertain}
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
                  {(!candidate.reservation || editing.includes(candidate.key)) && (
                    <ReservationConditions
                      candidate={candidate}
                      pending={pending || !!uncertain}
                      onPropose={(draft) => propose(candidate, draft)}
                    />
                  )}
                </section>
              ))
          )}
        </>
      )}
    </main>
  );
}

createRoot(document.getElementById("reservation")!).render(<App />);
