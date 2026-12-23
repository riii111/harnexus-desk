import { useState } from "react";

import { CommonResponses } from "../../features/consultation/common-responses";
import {
  Consultation,
  QuestionForm,
  External,
  Text,
} from "../../features/consultation/consultation";
import type { Row } from "../../features/report/report";
import type { Desk } from "../../features/report/use-report";
import type { JsonValue } from "../../shared/api/report";
import { identity } from "../../shared/api/report";
import { useScrollPosition, useModalDialog } from "../../shared/hooks/use-dom";
import { useKeyDown } from "../../shared/hooks/use-key-down";
import { shortTime } from "../../shared/lib/short-time";

const evidenceLabels: Record<string, string> = {
  result: "評価対象の調査結果",
  assessment: "親の評価",
  goal: "評価した目標",
  verdict: "評価",
  reason: "理由",
  conclusion: "結論",
  evidence: "根拠",
  target: "親の指定",
  reported: "担当の申告",
  repository: "リポジトリ",
  head: "対象版",
  pr: "PR",
  observation: "観測",
  url: "URL",
  fixedChecks: "対象版のCI",
  data: "結果",
  status: "状態",
  requiredStatus: "必須CIの照合",
  checks: "CI",
  state: "状態",
  name: "名前",
};

function Evidence({ value, label }: { value: JsonValue; label: string }) {
  if (value === null) return <p>{label}: 不明</p>;
  if (Array.isArray(value)) {
    return (
      <div>
        <strong>{label}</strong>
        {value.map((item, i) => (
          <Evidence key={i} label={`${i + 1}`} value={item} />
        ))}
      </div>
    );
  }
  if (typeof value === "object") {
    return (
      <div>
        <strong>{label}</strong>
        <div className="evidence-fields">
          {Object.entries(value).map(([key, item]) => (
            <Evidence
              key={key}
              label={Object.hasOwn(evidenceLabels, key) ? evidenceLabels[key] : key}
              value={item}
            />
          ))}
        </div>
      </div>
    );
  }

  return (
    <p>
      {label}: {String(value)}
    </p>
  );
}

function GoalEvidence({ common }: { common: NonNullable<Row["item"]["common"]> }) {
  const evidence = common.evidence;
  let display = evidence;
  if (
    evidence &&
    !Array.isArray(evidence) &&
    typeof evidence === "object" &&
    common.researchResult
  ) {
    display = { ...evidence };
    if (JSON.stringify(display.result) === JSON.stringify(common.researchResult)) {
      delete display.result;
    }
    if (
      display.assessment &&
      !Array.isArray(display.assessment) &&
      typeof display.assessment === "object"
    ) {
      const assessment = { ...display.assessment };
      if (JSON.stringify(assessment.result) === JSON.stringify(common.researchResult)) {
        delete assessment.result;
      }
      display.assessment = assessment;
    }
  }

  return (
    <section>
      {common.reason && <p>照合理由: {common.reason}</p>}
      <p>照合結果は統括役の最終受理や操作権限を表しません。</p>
      {common.researchResult && (
        <div>
          <h3>報告された調査結果</h3>
          <p>結論: {common.researchResult.conclusion}</p>
          {common.researchResult.evidence.map((item, i) => (
            <p key={i}>根拠: {item}</p>
          ))}
        </div>
      )}
      {display !== null && display !== undefined && <Evidence label="照合の根拠" value={display} />}
    </section>
  );
}

function Report({ row, desk }: { row: Row; desk: Desk }) {
  const { item, column } = row,
    obs = item.observation,
    raw = obs?.worker?.report;
  if (!raw) {
    return (
      item.summary && (
        <section className="thread">
          <small>
            {item.reportRecordedAt
              ? "朝報ファイルの更新 " + shortTime(item.reportRecordedAt)
              : "朝報の記録時刻は不明"}
          </small>
          <p>
            <Text text={item.summary} />
          </p>
        </section>
      )
    );
  }
  const completed = column === "done",
    original = raw.replace(/^朝報結果: [^\r\n]*\r?\n?/gm, "").trim();
  const content = (
    <>
      {obs?.testEvidence && !original.includes(obs.testEvidence) && <p>検証: {obs.testEvidence}</p>}
      {original.split(/\r?\n/).map((line, index) => {
        const plain = line.replace(/^\s*[-*]\s+/, "").trim();
        if (
          !plain ||
          (completed &&
            /^(?:(?:作業|実装|対応)(?:が|は)?)?完了しました[。.]?$|^(?:作業ツリー|worktree)(?:の)?(?:後片付け|クリーンアップ)(?:を)?(?:しました|完了しました)[。.]?$/i.test(
              plain,
            ))
        ) {
          return null;
        }
        const cleaned = line
          .replace(/^\s*#{1,6}\s+/, "")
          .replace(/^\s*[-*]\s+/, "• ")
          .replace(/\*\*([^*]+)\*\*/g, "$1")
          .replace(/`([^`]+)`/g, "$1")
          .replace(
            /(\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>"']+)|\b[0-9a-f]{40}\b/gi,
            (value, url) => (url ? value : value.slice(0, 12)),
          );

        return (
          <p
            key={index}
            className={
              /^(?:•\s*)?(?:残る制約|制約|未実施|未確認|失敗|留保)[:：]/.test(cleaned)
                ? "warning"
                : ""
            }
          >
            <Text text={cleaned} />
          </p>
        );
      })}
      <details>
        <summary>原文</summary>
        <pre>{raw}</pre>
      </details>
    </>
  );

  return completed ? (
    <section>{content}</section>
  ) : (
    <details
      className="thread"
      open={!desk.cache.reports.has(item.key)}
      onToggle={(e) => {
        if (e.currentTarget.open) desk.cache.reports.delete(item.key);
        else desk.cache.reports.add(item.key);
      }}
    >
      <summary>
        {obs.workerError && obs.workerChecked
          ? "更新できなかったため、" + shortTime(obs.workerChecked) + "の報告を表示中"
          : "担当の報告"}
      </summary>
      {content}
    </details>
  );
}

export function Detail({ row, desk }: { row: Row; desk: Desk }) {
  const { item, questions, previous, decisions, question, column, status } = row;
  const obs = item.observation,
    p = obs?.pr,
    url = p?.url || obs?.prUrl;
  const first = (question || decisions.length) && column !== "stopped";
  const reason =
    (obs?.review?.status === "failed" && obs.review.stage) ||
    obs?.handoff?.reason ||
    obs?.completionReason;
  const ref = useScrollPosition(desk.cache.positions, item.key);

  useKeyDown(document, (e) => {
    if (e.key === "Escape" && !desk.modal && !e.isComposing) desk.close();
  });

  return (
    <aside ref={ref} id="detail" aria-label="案件の詳細">
      <div className="tools">
        <button onClick={desk.close}>← 一覧に戻る</button>
        {!item.common && url && <External href={url}>PR #{url.split("/").pop()} ↗</External>}
        {p?.state === "OPEN" && p.draft && <small>Draft</small>}
        {item.key.startsWith("gh:") && (
          <External href={"https://github.com/" + item.key.slice(3).replace("#", "/issues/")}>
            Issue #{item.key.split("#").pop()} ↗
          </External>
        )}
      </div>
      <h2>{item.title}</h2>
      {desk.state.readOnly && row.unread && item.common && (
        <button
          onClick={() =>
            desk.change("mark-read", { target: item.key, revision: item.common?.revision })
          }
        >
          既読にする
        </button>
      )}
      {item.common && (
        <section>
          <p>
            親: {item.common.parentThreadId} · 世代: {item.common.generation} · タスク:{" "}
            {item.common.taskId}
          </p>
          <p>
            到達目標: {item.common.target} · 次の担当: {item.common.nextActor}
          </p>
          <p>照合結果: {item.common.verified ? "確認済み" : "未確認"}</p>
          <GoalEvidence common={item.common} />
          {item.checked && (
            <p>
              更新時刻:{" "}
              <time dateTime={item.checked}>{new Date(item.checked).toLocaleString()}</time>
            </p>
          )}
          {!item.checked && <p>更新時刻: 不明</p>}
          {item.common.pullRequests.map((url) => (
            <p key={url}>
              <External href={url}>PR #{url.split("/").pop()} ↗</External>
            </p>
          ))}
        </section>
      )}
      {desk.state.readOnly &&
        desk.state.legacy?.records
          .filter((record) => record.target === item.key)
          .map((record) => (
            <section
              className="thread"
              key={JSON.stringify([record.thread, record.source_table, record.source_key])}
            >
              <small>
                旧記録: {record.thread} / {record.source_table} / {record.source_key}
              </small>
              <pre>{JSON.stringify(record.data, null, 2)}</pre>
            </section>
          ))}
      {questions.map((q) =>
        desk.state.readOnly ? (
          <section className="question" key={JSON.stringify(identity(q))}>
            <h3>{q.data.text}</h3>
            <p>{q.data.recipient === "person" ? "本人宛て" : "統括役宛て"}</p>
            {q.data.reason && <p>{q.data.reason}</p>}
            {q.data.options?.map((option) => (
              <p key={option.text}>
                {option.text}
                {option.recommended ? "（推奨）" : ""}
                {option.reason ? `: ${option.reason}` : ""}
              </p>
            ))}
          </section>
        ) : (
          <QuestionForm key={JSON.stringify(identity(q))} q={q} item={item} desk={desk} />
        ),
      )}
      {item.common && desk.state.responsesEnabled && (
        <CommonResponses key={item.key + item.common.revision} item={item} />
      )}
      {!!previous.length && (
        <details>
          <summary>以前の担当に残る確認事項</summary>
          {previous.map((q) => (
            <p key={JSON.stringify(identity(q))}>{q.data.text}</p>
          ))}
        </details>
      )}
      {!questions.length && question && (
        <section className="question">
          <h3>{question}</h3>
          {item.question === question &&
            item.workerThread === obs?.worker?.thread &&
            item.workerTurn === obs?.worker?.turnId &&
            item.questionReason && <p>{item.questionReason}</p>}
          <small>統括役が確認事項を振り分けます。</small>
        </section>
      )}
      {decisions.map((r) => (
        <p key={r.id} className="question">
          {r.decision}
        </p>
      ))}
      <div className="info">
        <div style={{ order: first ? 1 : 0 }}>
          {column === "stopped" ? (
            <>
              {reason && <p>{reason}</p>}
              {!obs?.handoff?.reason && (
                <p>再開に必要な操作が分からない場合は統括役に相談してください。</p>
              )}
            </>
          ) : (
            obs?.completion !== "verified" && obs?.completionReason && <p>{obs.completionReason}</p>
          )}
          {column !== "done" && status && <p>{status}</p>}
          {!!item.dependencies?.length && (
            <p>
              依存関係:{" "}
              {item.dependencies
                .map((key) => desk.state.items.find((i) => i.key === key)?.title || key)
                .join("、")}
            </p>
          )}
          {item.error && <p className="warning">{item.error}</p>}
          {p && (
            <details>
              <summary>対象版を比較</summary>
              <External href={p.url + "/files"}>差分を見る ↗</External>
            </details>
          )}
          <Report row={row} desk={desk} />
        </div>
        {!desk.state.readOnly && <Consultation row={row} desk={desk} />}
      </div>
    </aside>
  );
}

function Filter({ desk }: { desk: Desk }) {
  const groups = [...new Set(desk.state.items.map((i) => i.group))];

  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        if (
          await desk.change("exclude", {
            groups: groups.filter((g) => !data.getAll("group").includes(g)),
            hideDone: data.has("hide"),
          })
        ) {
          desk.dialog(null);
        }
      }}
    >
      <label>
        <input type="checkbox" name="hide" defaultChecked={desk.state.hideDone} /> 完了を隠す
      </label>
      {groups.map((g) => (
        <label key={g}>
          <input
            type="checkbox"
            name="group"
            value={g}
            defaultChecked={!desk.state.excluded.includes(g)}
          />{" "}
          {g}
        </label>
      ))}
      <button className="primary">一覧に反映</button>
    </form>
  );
}

function targets(text: string) {
  try {
    return JSON.parse(text)
      .map((item: { title: string }) => item.title)
      .join("、");
  } catch {
    return "対象を取得できませんでした";
  }
}

function Team({ desk }: { desk: Desk }) {
  const items = desk.state.items.filter((i) => !desk.state.excluded.includes(i.group));
  const [keys, set] = useState(() =>
    items.filter((i) => desk.state.teamSelected?.includes(i.key)).map((i) => i.key),
  );
  const key = "__team__",
    body = desk.draft(key),
    busy = desk.cache.busy.has(key);
  const submit = async () => {
    const r = await desk.submit(key, "team", { items: keys, body });
    if (r) {
      desk.message(
        "相談を保存しました",
        (r.reused ? "同じ相談は保存済みです。対象版は最初に保存した時点のものです。\n" : "") +
          "朝報のチャットで「相談した" +
          (r.waiting === 1 ? "" : " " + r.id) +
          "」と伝えてください。",
      );
    }
  };
  const names: Record<string, string> = {
    waiting: "合図待ち",
    unread: "未読",
    read: "既読",
    closed: "確認終了",
  };

  return (
    <>
      <p>一緒に確認したい対象を選んでください。</p>
      {items.map((i) => (
        <label key={i.key}>
          <input
            type="checkbox"
            disabled={busy}
            checked={keys.includes(i.key)}
            onChange={(e) => {
              const next = e.target.checked ? [...keys, i.key] : keys.filter((k) => k !== i.key);
              set(next);
              void desk.enqueue("team-selection", "team-selection", { items: next });
            }}
          />{" "}
          {i.title}
        </label>
      ))}
      <textarea
        placeholder="統括役への相談"
        disabled={busy}
        value={body}
        onChange={(e) => desk.edit(key, e.target.value)}
      />
      <button className="primary" disabled={busy} onClick={submit}>
        相談を保存
      </button>
      {desk.state.team.map((r) => (
        <section key={r.id} className="thread">
          <small>
            依頼 {r.id} · {names[r.state] || r.state}
          </small>
          <small>対象: {targets(r.targets)}</small>
          <p>{r.body}</p>
          {r.answer && <p>{r.answer}</p>}
          {["unread", "read"].includes(r.state) && (
            <button
              onClick={() =>
                desk.change("team-mark", {
                  id: r.id,
                  state: r.state === "unread" ? "read" : "closed",
                })
              }
            >
              {r.state === "unread" ? "既読にする" : "確認を終える"}
            </button>
          )}
        </section>
      ))}
    </>
  );
}

export function Modal({ desk }: { desk: Desk }) {
  const ref = useModalDialog();
  const m = desk.modal!;

  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- Escape で閉じられるため、背景クリックだけを追加する。
    <dialog
      id="modal"
      ref={ref}
      onCancel={() => desk.dialog(null)}
      onClick={(e) => {
        if (e.target === e.currentTarget) desk.dialog(null);
      }}
    >
      <div>
        <div className="tools">
          <h2>
            {m.kind === "message" ? m.title : m.kind === "scope" ? "フィルター" : "統括役に相談"}
          </h2>
          <button onClick={() => desk.dialog(null)}>閉じる</button>
        </div>
        {m.kind === "message" ? (
          <p>{m.text}</p>
        ) : m.kind === "scope" ? (
          <Filter desk={desk} />
        ) : (
          <Team desk={desk} />
        )}
        {desk.failure && <p role="alert">{desk.failure}</p>}
      </div>
    </dialog>
  );
}
