import { useCallback, useRef, useState } from "react";

import type { Item } from "../../shared/api/report";
import {
  latestDraft,
  post,
  rejectedDraft,
  rememberDraft,
  saveDraft,
} from "./common-response-drafts";
import {
  useFailedResponseDrafts,
  useResponseClock,
  useResponseLoad,
  useResponseTimer,
} from "./use-common-response";

type Snapshot = { status: string; revision?: string; expiresAt?: string; questions?: Question[] };
type Question = {
  id: string;
  text: string;
  options: string[];
  consumed: boolean;
  expiresAt: string;
};
type Draft = {
  kind: string;
  question_id: string;
  read_revision: string;
  snapshot: Snapshot;
  body: { option?: string; text?: string };
  version: number;
  id?: string;
};
type Operation = {
  id: string;
  kind: string;
  question_id: string;
  state: string;
  snapshotRevision: string;
  response: { option?: string; text?: string };
};
type Context = {
  snapshot: Snapshot;
  local: { drafts: Draft[]; operations: Operation[]; archived?: Draft[] };
};

function Form({
  item,
  snapshot,
  draft,
  blocked,
  question,
  refresh,
  now,
}: {
  item: Item;
  snapshot: Snapshot;
  draft?: Draft;
  blocked: boolean;
  question?: Question;
  refresh: () => Promise<void>;
  now: number;
}) {
  const revision = item.common?.revision || "";
  const stale =
    !!draft &&
    (draft.read_revision !== revision ||
      JSON.stringify(draft.snapshot) !== JSON.stringify(snapshot));
  const old = draft?.body.option || draft?.body.text || "";
  const inputFor = (text: string) => ({
    target: item.key,
    revision,
    snapshot,
    response: question
      ? { kind: "answer", questionId: question.id, option: text }
      : { kind: "consultation", text },
  });
  const [value, setValue] = useState(
    () => latestDraft(inputFor(""), draft?.version ?? 0) ?? (stale ? "" : old),
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pending = useRef<(() => void) | undefined>(undefined);
  const sending = useRef(false);
  const changed = useRef(false);
  const latest = useRef(value);
  const response = (text: string) => inputFor(text).response;
  const save = (text: string) => {
    clearTimeout(timer.current);
    pending.current = undefined;

    return saveDraft(inputFor(text), draft?.version ?? 0).then((saved) => {
      if (saved && latest.current === text) changed.current = false;
      setError(
        saved ? "" : "下書きを現在の対象に保存できませんでした。旧下書きを確認してください。",
      );

      return saved;
    });
  };
  const edit = (text: string) => {
    changed.current = true;
    latest.current = text;
    rememberDraft(inputFor(text));
    setValue(text);
    clearTimeout(timer.current);
    pending.current = () => void save(text);
    timer.current = setTimeout(() => pending.current?.(), 350);
  };

  useResponseTimer(timer, pending);

  const send = async () => {
    if (sending.current || !value.trim()) return;
    sending.current = true;
    setBusy(true);
    try {
      if (!(await save(value))) return;
      await post("response-send", {
        target: item.key,
        revision,
        snapshot,
        response: response(value),
      });
      await refresh();
    } catch {
      setError("送達を確認できません。送達状態を照会してください。");
      await refresh();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  const active =
    snapshot.status === "registered" &&
    !!snapshot.expiresAt &&
    Date.parse(snapshot.expiresAt) > now &&
    (!question || (!question.consumed && Date.parse(question.expiresAt) > now));
  const rejected = rejectedDraft(inputFor(value));

  return (
    <section className="thread">
      <h3>{question ? `${question.text}への回答` : "統括役への追加相談"}</h3>
      {!question && <p>追加相談は参考情報です。操作の許可にはなりません。</p>}
      {stale && (
        <p className="warning">
          以前の質問:{" "}
          {draft.snapshot.questions?.find((entry) => entry.id === draft.question_id)?.text ||
            "追加相談"}
          。下書き: {old}。現在の内容を確認して入力し直してください。
        </p>
      )}
      {question ? (
        <select
          aria-label={`${question.text}の選択肢`}
          value={value}
          disabled={!active || blocked || busy}
          onChange={(event) => edit(event.target.value)}
          onBlur={() => {
            if (changed.current) void save(value);
          }}
        >
          <option value="">選択してください</option>
          {question.options.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      ) : (
        <textarea
          aria-label="統括役への追加相談"
          value={value}
          disabled={!active || blocked || busy}
          onChange={(event) => edit(event.target.value)}
          onBlur={() => {
            if (changed.current) void save(value);
          }}
        />
      )}
      {error && <p className="warning">{error}</p>}
      {rejected && (
        <p className="warning">
          保存できなかった入力です。現在の下書きを確認して入力し直してください。
        </p>
      )}
      <button
        disabled={!active || blocked || busy || rejected || !value.trim()}
        onClick={() => void send()}
      >
        親へ送る
      </button>
    </section>
  );
}

export function CommonResponses({ item }: { item: Item }) {
  const revision = item.common?.revision || "";
  const now = useResponseClock();
  const [context, setContext] = useState<Context>();
  const [error, setError] = useState("");
  const refresh = useCallback(async () => {
    try {
      setContext(await post<Context>("response-context", { target: item.key, revision }));
      setError("");
    } catch {
      setError("回答先を確認できません。画面を更新してください。");
    }
  }, [item.key, revision]);

  useResponseLoad(refresh);

  const failures = useFailedResponseDrafts(item.key, refresh);

  if (!context) return <p>{error || "回答先を確認中です。"}</p>;
  const { snapshot, local } = context;
  const blocked = (question?: Question) =>
    local.operations.some(
      (operation) =>
        operation.state !== "done" &&
        !(
          question &&
          operation.state === "not_sent" &&
          operation.kind === "answer" &&
          operation.question_id !== question.id &&
          operation.snapshotRevision !== snapshot.revision
        ),
    );
  const status = async (operation: Operation) => {
    try {
      await post("response-status", { target: item.key, revision, id: operation.id });
      await refresh();
    } catch {
      setError("送達状態を照会できません。");
    }
  };
  const retry = async (operation: Operation) => {
    try {
      await post("response-retry", { target: item.key, revision, snapshot, id: operation.id });
      await refresh();
    } catch {
      setError("再試行できません。対象と送達状態を確認してください。");
      await refresh();
    }
  };

  return (
    <section>
      {error && <p className="warning">{error}</p>}
      {snapshot.status !== "registered" && (
        <p>回答先を確認できないため閲覧のみです（{snapshot.status}）。</p>
      )}
      {snapshot.status !== "registered" &&
        local.drafts.map((draft) => (
          <p key={draft.kind + draft.question_id}>
            以前の質問:{" "}
            {draft.snapshot.questions?.find((entry) => entry.id === draft.question_id)?.text ||
              "追加相談"}
            。保存済みの下書き: {draft.body.option || draft.body.text}
          </p>
        ))}
      {snapshot.status === "registered" &&
        local.drafts
          .filter(
            (draft) =>
              draft.kind === "answer" &&
              !snapshot.questions?.some((question) => question.id === draft.question_id),
          )
          .map((draft) => (
            <p key={draft.question_id}>
              以前の質問:{" "}
              {draft.snapshot.questions?.find((entry) => entry.id === draft.question_id)?.text ||
                draft.question_id}
              。保存済みの下書き: {draft.body.option}
            </p>
          ))}
      {(local.archived || []).map((draft) => (
        <p key={draft.id}>
          旧版の下書き:{" "}
          {draft.snapshot.questions?.find((question) => question.id === draft.question_id)?.text ||
            "追加相談"}{" "}
          · {draft.body.option || draft.body.text}
        </p>
      ))}
      {failures.map((draft) => (
        <p className="warning" key={draft.id}>
          保存できなかった旧版の下書き:{" "}
          {draft.snapshot.questions?.find((question) => question.id === draft.response.questionId)
            ?.text || "追加相談"}{" "}
          · {draft.response.option || draft.response.text}
        </p>
      ))}
      {local.operations.map((operation) => (
        <p key={operation.id}>
          送達状態: {operation.state} · 内容: {operation.response.option || operation.response.text}{" "}
          <button onClick={() => void status(operation)}>照会</button>
          {operation.state === "not_sent" &&
            snapshot.status === "registered" &&
            operation.snapshotRevision === snapshot.revision && (
              <button onClick={() => void retry(operation)}>同じ内容を再試行</button>
            )}
        </p>
      ))}
      {local.operations.length > 0 && <p>送達の確認は統括役の作業完了や承認を意味しません。</p>}
      {snapshot.status === "registered" && (
        <>
          {snapshot.questions?.map((question) => (
            <Form
              key={JSON.stringify([question.id, snapshot])}
              item={item}
              snapshot={snapshot}
              question={question}
              now={now}
              draft={local.drafts.find(
                (draft) => draft.kind === "answer" && draft.question_id === question.id,
              )}
              blocked={
                blocked(question) ||
                local.operations.some(
                  (operation) =>
                    operation.kind === "answer" && operation.question_id === question.id,
                )
              }
              refresh={refresh}
            />
          ))}
          <Form
            key={JSON.stringify(["consultation", snapshot])}
            item={item}
            snapshot={snapshot}
            now={now}
            draft={local.drafts.find((draft) => draft.kind === "consultation")}
            blocked={blocked()}
            refresh={refresh}
          />
        </>
      )}
    </section>
  );
}
