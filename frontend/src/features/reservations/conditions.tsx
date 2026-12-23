import { useState } from "react";

export type ReservationDraft = {
  startsAt: string;
  endsAt: string;
  expiresAt: string;
  slotLimit: string;
  continuationLimit: string;
  target: "" | "research" | "implementation" | "draft_pr";
  operations: string[];
  stopCondition: string;
};

export type ReservationCandidate = {
  key: string;
  task: string;
  slotId: string;
  purpose: string;
  scope: string;
  repositories: string[];
  issues: string[];
  allowedOperations: string[];
  targets: Array<"research" | "implementation" | "draft_pr">;
};

const empty: ReservationDraft = {
  startsAt: "",
  endsAt: "",
  expiresAt: "",
  slotLimit: "",
  continuationLimit: "",
  target: "",
  operations: [],
  stopCondition: "",
};

function validInteger(value: string, min: number): boolean {
  return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) >= min;
}

function complete(value: ReservationDraft): boolean {
  return (
    value.startsAt !== "" &&
    value.endsAt !== "" &&
    value.expiresAt !== "" &&
    value.startsAt < value.endsAt &&
    value.endsAt <= value.expiresAt &&
    validInteger(value.slotLimit, 1) &&
    validInteger(value.continuationLimit, 0) &&
    value.target !== "" &&
    value.operations.length > 0 &&
    value.stopCondition.trim() !== ""
  );
}

const targets = { research: "調査", implementation: "実装", draft_pr: "Draft PR" };

export function ReservationConditions({
  candidate,
  pending,
  onPropose,
}: {
  candidate: ReservationCandidate;
  pending: boolean;
  onPropose: (conditions: ReservationDraft) => void;
}) {
  const [draft, setDraft] = useState(empty);
  const [reviewing, setReviewing] = useState(false);

  return (
    <section aria-label={`${candidate.task}の予約条件`}>
      <h3>{candidate.task}</h3>
      {reviewing ? (
        <>
          <p>条件案の提出後、別途、本人の確認が必要です。</p>
          <dl>
            {[
              ["枠", candidate.slotId],
              ["開始時刻", draft.startsAt],
              ["終了時刻", draft.endsAt],
              ["期限", draft.expiresAt],
              ["枠の上限", draft.slotLimit],
              ["続行上限", draft.continuationLimit],
              ["到達点", draft.target ? targets[draft.target] : ""],
              ["許可する操作", draft.operations.join("、")],
              ["終了条件", draft.stopCondition],
              ["目的", candidate.purpose],
              ["範囲", candidate.scope],
              ["リポジトリ", candidate.repositories.join("、") || "なし"],
              ["Issue", candidate.issues.join("、") || "なし"],
            ].map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <button type="button" disabled={pending} onClick={() => setReviewing(false)}>
            条件を修正
          </button>
          <button type="button" disabled={pending} onClick={() => onPropose(draft)}>
            この条件案を提出
          </button>
        </>
      ) : (
        <>
          {(
            [
              ["startsAt", "開始時刻", "datetime-local"],
              ["endsAt", "終了時刻", "datetime-local"],
              ["expiresAt", "期限", "datetime-local"],
              ["slotLimit", "枠の上限", "number"],
              ["continuationLimit", "続行上限", "number"],
              ["stopCondition", "終了条件", "text"],
            ] as const
          ).map(([key, label, type]) => (
            <label key={key}>
              {label}
              <input
                type={type}
                min={key === "slotLimit" ? 1 : key === "continuationLimit" ? 0 : undefined}
                value={draft[key]}
                onChange={(event) =>
                  setDraft((previous) => ({ ...previous, [key]: event.target.value }))
                }
              />
            </label>
          ))}
          <label>
            到達点
            <select
              value={draft.target}
              onChange={(event) =>
                setDraft((previous) => ({
                  ...previous,
                  target: event.target.value as ReservationDraft["target"],
                }))
              }
            >
              <option value="">選択してください</option>
              {candidate.targets.map((key) => (
                <option key={key} value={key}>
                  {targets[key]}
                </option>
              ))}
            </select>
          </label>
          <fieldset>
            <legend>許可する操作</legend>
            {candidate.allowedOperations.map((operation) => (
              <label key={operation}>
                <input
                  type="checkbox"
                  checked={draft.operations.includes(operation)}
                  onChange={(event) =>
                    setDraft((previous) => ({
                      ...previous,
                      operations: event.target.checked
                        ? [...previous.operations, operation]
                        : previous.operations.filter((item) => item !== operation),
                    }))
                  }
                />
                {operation}
              </label>
            ))}
          </fieldset>
          <button type="button" disabled={!complete(draft)} onClick={() => setReviewing(true)}>
            条件を確認
          </button>
        </>
      )}
    </section>
  );
}
