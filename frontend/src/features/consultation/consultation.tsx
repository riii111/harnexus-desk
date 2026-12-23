import { useRef, type ReactNode } from "react";

import {
  displayed,
  identity,
  type Choice,
  type Report,
  type Item,
  type Option,
  type Question,
  type RequestRow,
} from "../../shared/api/report";
import { shortTime } from "../../shared/lib/short-time";

type ConsultationActions = {
  state: Pick<Report, "consultations" | "drafts">;
  cache: {
    busy: ReadonlySet<string>;
    drafts: ReadonlyMap<string, { body: string; worker?: string; message: string }>;
    timers: ReadonlyMap<string, unknown>;
  };
  choice(q: Question): Choice;
  saveChoice(q: Question, choice: Choice): void;
  submit(
    key: string,
    path: string,
    input: object,
    q?: Question,
  ): Promise<{ reused?: boolean } | undefined>;
  change(path: string, input: unknown): void;
  draft(key: string): string;
  edit(key: string, body: string, confirmWorker?: boolean): void;
  flush(key: string): void;
  message(title: string, text: string): void;
  copy(text: string): void;
};

export function External({ href, children }: { href: string; children: ReactNode }) {
  const u = URL.parse(href);
  if (!u || u.origin !== "https://github.com" || u.username || u.password) return <>{children}</>;

  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

export function Text({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const m of text.matchAll(
    /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"']+)/g,
  )) {
    const raw = m[2] || m[3].replace(/[.,;:!?）)]+$/, "");
    const url = URL.parse(raw);
    if (!url || url.origin !== "https://github.com" || url.username || url.password) continue;
    parts.push(
      text.slice(cursor, m.index),
      <External key={m.index} href={raw}>
        {m[1] || raw}
      </External>,
    );
    cursor = m.index! + (m[2] ? m[0].length : raw.length);
  }

  return (
    <>
      {parts}
      {text.slice(cursor)}
    </>
  );
}

export function QuestionForm({
  q,
  item,
  desk,
}: {
  q: Question;
  item: Item;
  desk: ConsultationActions;
}) {
  const { data } = q,
    key = JSON.stringify(identity(q)),
    current = item.observation?.worker;
  if (data.recipient === "coordinator") return null;
  const draft = desk.choice(q);
  const disabled = !!(
    ((data.kind !== "action" || data.notify) && (!current?.sendable || item.error)) ||
    item.observation?.workerError ||
    current?.thread !== q.worker ||
    !current?.turnId
  );
  const locked = disabled || desk.cache.busy.has(key);
  const options: Option[] = [...(data.options || []), { text: "その他（自由入力）" }];
  if (!data.options?.some((o) => o.kind === "hold")) options.push({ text: "保留する" });

  return (
    <section className="question">
      <h3>{data.text}</h3>
      {data.reason && <p>{data.reason}</p>}
      {q.state === "completed" ? (
        q.answer?.body && <p>回答済み: {q.answer.body}</p>
      ) : q.pending ? (
        <p>送達を確認中です。確認できるまで再送できません。</p>
      ) : data.recipient !== "person" ? (
        <p>{q.state === "claimed" ? "統括役が対応中" : "統括役の振り分け待ち"}</p>
      ) : (
        <>
          {data.kind === "decision" && (
            <>
              {options.map((option, i) => {
                const extra = i - (data.options?.length || 0);
                const value = extra === 0 ? "__other__" : extra === 1 ? "__hold__" : option.text;

                return (
                  <label key={value}>
                    <input
                      type="radio"
                      name={key}
                      value={value}
                      disabled={locked}
                      checked={draft.choice === value}
                      onChange={() => desk.saveChoice(q, { ...draft, choice: value })}
                    />{" "}
                    {option.text}
                    {option.recommended ? "（推奨）" : ""}
                    {option.reason && <small> {option.reason}</small>}
                  </label>
                );
              })}
              <textarea
                value={draft.other || ""}
                disabled={locked}
                placeholder="自由入力"
                onChange={(e) => desk.saveChoice(q, { choice: "__other__", other: e.target.value })}
              />
            </>
          )}
          <button
            className="primary"
            disabled={locked}
            onClick={() =>
              desk.submit(
                key,
                "question-answer",
                {
                  ...identity(q),
                  choice: draft.choice || "",
                  other: draft.other || "",
                  currentTurn: current?.turnId,
                  displayed: displayed(item),
                },
                q,
              )
            }
          >
            {data.kind === "action" ? "対応した" : "担当に回答する"}
          </button>
          {disabled && <p className="warning">担当を確認してから回答してください。</p>}
        </>
      )}
    </section>
  );
}

function Sent({
  r,
  item,
  desk,
  compose,
}: {
  r: RequestRow;
  item: Item;
  desk: ConsultationActions;
  compose: () => void;
}) {
  const obs = item.observation,
    p = obs?.pr;
  const guidance =
    r.worker && r.worker === obs?.worker?.thread && !obs.workerError
      ? "担当チャットを開いて確認してください。"
      : "朝報のチャットで送達先を確認してください。";
  const names: Record<string, string> = {
    reserved: "送信結果を確認中",
    unknown:
      (r.turn && r.turn === r.baseline
        ? "同じターンへの送達は回答を特定できません。"
        : r.wire_format === "raw"
          ? "送達結果を特定できません。同じ本文の別の相談と区別できないため、"
          : "送信状況を確認中です。") +
      "自動で再送せず、" +
      guidance,
    not_sent: "送信できませんでした",
    sent: "送信済み · 回答待ち",
    stopped: "応答を確認できません",
    unread: "未読の回答",
    read: "既読",
    closed: "確認終了",
  };
  const repo = r.pr?.match(/^(https:\/\/github\.com\/[^/]+\/[^/]+)\/pull\/\d+\/?$/)?.[1];
  const sha = (s?: string) => !!s && /^[0-9a-f]{40}$/.test(s);
  const mark = (state: string) => desk.change("mark", { id: r.id, state });

  return (
    <section className="conversation">
      <div className="mine">
        <b>自分</b> <time>{shortTime(r.created * 1000)}</time>
        <p>
          <Text text={r.body} />
        </p>
      </div>
      {repo && sha(r.head) && sha(r.base) && (
        <External href={repo + "/compare/" + r.base + "..." + r.head}>
          依頼時の差分を見る ↗
        </External>
      )}
      {repo &&
        sha(r.head) &&
        sha(p?.head) &&
        r.pr?.replace(/\/$/, "") === p?.url.replace(/\/$/, "") &&
        r.head !== p?.head && (
          <External href={repo + "/compare/" + r.head + ".." + p?.head}>
            依頼後の変更を見る ↗
          </External>
        )}
      {r.head && p && (p.head !== r.head || p.base !== r.base) && (
        <small className="warning">現在の対象版とは異なります</small>
      )}
      <small>{names[r.state] || r.state}</small>
      {r.resolution && <p>解決の根拠: {r.resolution}</p>}
      {r.answer && (
        <div className="answer">
          <b>担当</b>
          <p>
            <Text text={r.answer} />
          </p>
        </div>
      )}
      {["read", "unread"].includes(r.state) && (
        <div className="tools">
          <button onClick={compose}>続けて相談</button>
          <button onClick={() => mark("closed")}>確認を終える</button>
          {r.state === "unread" && <button onClick={() => mark("read")}>既読にする</button>}
        </div>
      )}
    </section>
  );
}

export function Consultation({
  row,
  desk,
}: {
  row: { item: Item; history: RequestRow[] };
  desk: ConsultationActions;
}) {
  const { item, history } = row,
    key = item.key,
    worker = item.observation?.worker;
  const body = desk.draft(key),
    ref = useRef<HTMLTextAreaElement>(null);
  const busy = desk.state.consultations.some(
    (r) => r.worker === worker?.thread && ["reserved", "sent", "unknown"].includes(r.state),
  );
  const sending = desk.cache.busy.has(key);
  const local = desk.cache.drafts.get(key) ?? desk.state.drafts[key];
  const changed = !!local?.body && !!worker?.sendable && local.worker !== worker.thread;
  const disabled = changed || sending || !body.trim() || busy || !worker?.sendable;
  const send = async () => {
    if (disabled) return;
    const result = await desk.submit(key, "send", {
      item: key,
      body,
      mode: "相談",
      displayed: displayed(item),
    });
    if (result?.reused) {
      desk.message(
        "相談は保存済み",
        "同じ対象版・内容の相談が既にあります。回答や送達状況を確認してください。",
      );
    }
  };
  const open = () => {
    const text = "担当を開いて " + key;
    desk.copy(text);
    desk.message("担当チャットを開く", "朝報のチャットに次を送ってください。\n" + text);
  };

  return (
    <section className="thread">
      <div className="tools">
        <b>担当との相談</b>
        {worker?.thread && <button onClick={open}>担当チャットを開く</button>}
      </div>
      {history.map((r) => (
        <Sent key={r.id} r={r} item={item} desk={desk} compose={() => ref.current?.focus()} />
      ))}
      <textarea
        ref={ref}
        aria-label={item.title + "への相談"}
        placeholder="相談内容を書く"
        value={body}
        disabled={sending}
        onChange={(e) => desk.edit(key, e.target.value)}
        onBlur={() => {
          if (desk.cache.timers.has(key)) void desk.flush(key);
        }}
        onKeyDown={(e) => {
          if (
            e.key === "Enter" &&
            e.metaKey &&
            !e.ctrlKey &&
            !e.shiftKey &&
            !e.altKey &&
            !e.nativeEvent.isComposing &&
            e.keyCode !== 229
          ) {
            e.preventDefault();
            void send();
          }
        }}
      />
      {changed && (
        <p className="warning">
          {local.worker ? "担当が変わりました。" : "下書きの宛先を確認できません。"}
          <button onClick={() => desk.edit(key, body, true)}>現在の担当宛てにする</button>
        </p>
      )}
      {(busy || !worker?.sendable) && (
        <p className="warning">
          {busy
            ? "同じ担当への依頼が回答待ちです。下書きは保存できます。"
            : worker?.reason || "担当が未確定です。統括役に相談してください。"}
        </p>
      )}
      <div className="tools">
        <small>{desk.cache.drafts.get(key)?.message ?? (body ? "下書きを保存しました" : "")}</small>
        {worker?.sendable ? (
          <button className="primary" disabled={disabled} onClick={send}>
            送る
          </button>
        ) : (
          <button onClick={() => desk.copy(body)}>相談をコピー</button>
        )}
      </div>
    </section>
  );
}
