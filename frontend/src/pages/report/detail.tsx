import type { BoardRow } from "../../features/report/board";
import type { Row } from "../../features/report/report";
import { snapshots, type Baselines } from "../../features/report/use-baselines";
import type { Desk } from "../../features/report/use-report";
import type { CommonQuestion, JsonValue } from "../../shared/api/report";
import { useScrollPosition } from "../../shared/hooks/use-dom";
import { useKeyDown } from "../../shared/hooks/use-key-down";
import { External, Text } from "./text";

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

export function GoalEvidence({ common }: { common: Row["item"] }) {
  const evidence = common.completion.evidence;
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
      {common.completion.reason && <p>照合理由: {common.completion.reason}</p>}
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

export function Question({ question: q }: { question: CommonQuestion }) {
  return (
    <section className="question">
      <h3>{q.text}</h3>
      <p>{q.recipient === "person" ? "本人宛て" : "統括役宛て"}</p>
      {q.reason && <p>{q.reason}</p>}
      {q.options?.map((option) => (
        <p key={option.text}>
          {option.text}
          {option.recommended ? "（推奨）" : ""}
          {option.reason ? `: ${option.reason}` : ""}
        </p>
      ))}
    </section>
  );
}

export function TaskEvidence({
  row,
  label = "担当の報告・検証結果",
  technical = false,
}: {
  row: Row;
  label?: string;
  technical?: boolean;
}) {
  const { item, column, status } = row;

  return (
    <details className="task-evidence">
      <summary>{label}</summary>
      <p>
        親: {item.identity.parentThreadId} · 世代: {item.identity.generation} · タスク:{" "}
        {item.identity.taskId}
      </p>
      <p>
        到達目標: {item.target} · 次の担当: {item.actor}
      </p>
      <p>照合結果: {item.completion.verified ? "確認済み" : "未確認"}</p>
      <GoalEvidence common={item} />
      <p>
        担当の報告時刻:{" "}
        {item.updatedAt ? (
          <time dateTime={item.updatedAt}>{new Date(item.updatedAt).toLocaleString()}</time>
        ) : (
          "不明"
        )}
      </p>
      {item.blocker && <p>{item.blocker}</p>}
      {!technical && column !== "done" && status && <p>{status}</p>}
      {!technical && <h3>担当の報告</h3>}
      <p>
        <Text text={technical ? item.technicalReport : item.report} />
      </p>
    </details>
  );
}

export function Detail({
  row,
  desk,
  baselines,
  changed,
  showLatest,
}: {
  row: BoardRow;
  desk: Desk;
  baselines: Baselines;
  changed: boolean;
  showLatest: () => void;
}) {
  const { item } = row;
  const validation = Array.from(new Set(item.validation));
  const logs = validation.filter((line) => line.includes("\n"));
  const reports = validation.filter((line) => !line.includes("\n"));
  const ref = useScrollPosition(desk.cache.positions, item.key);

  useKeyDown(document, (e) => {
    if (e.key === "Escape" && !e.isComposing) desk.close();
  });

  return (
    <aside ref={ref} id="detail" aria-label="案件の詳細">
      <div className="tools">
        <button onClick={desk.close}>← 一覧に戻る</button>
        {row.unread && (
          <button
            disabled={!baselines.ready}
            onClick={async () => {
              const values = baselines.merge(
                item.pullRequests.flatMap((pull) => snapshots([item], pull.url)),
              );
              if (await desk.markRead(item, values)) baselines.apply(values);
            }}
          >
            既読にする
          </button>
        )}
        {baselines.error && <p role="alert">{baselines.error}</p>}
      </div>
      {changed && (
        <p className="update-notice">
          更新があります　<button onClick={showLatest}>変更を見る</button>
        </p>
      )}
      {row.primary && (
        <div className="detail-pr">
          {row.checks.length === 1 && <>PR #{row.primary.url.split("/").pop()} · </>}
          {row.prLabels[item.pullRequests.indexOf(row.primary)]}
        </div>
      )}
      <h2>{row.title}</h2>
      <section className={row.conflictText ? "conclusion danger" : "conclusion"}>
        {row.conflictText && <h3>{row.conflictText}</h3>}
        {row.action && (
          <div>
            {row.action}
            {row.conflictText && " · マージ前に競合の解消が必要です"}
          </div>
        )}
        <div className={item.completion.verified ? "green" : "muted"}>{row.outcome}</div>
        {row.note && !row.kinds.length && row.note !== item.progress && <p>{row.note}</p>}
      </section>
      {item.questions.map((q) => (
        <Question question={q} key={q.id} />
      ))}
      {item.nextActor === "person" || item.questions.some((q) => q.recipient === "person") ? (
        <p>
          回答は親のチャットに書いてください。
          {/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            item.identity.parentThreadId,
          ) && (
            <a href={`codex://threads/${item.identity.parentThreadId}`}>Codexの親チャットを開く</a>
          )}
        </p>
      ) : null}
      <section className="report-section">
        <h3>{item.pulls.length ? "変更内容" : "作業内容"}</h3>
        <p>
          <Text text={item.progress} />
        </p>
      </section>
      <section className="report-section">
        <h3>検証結果</h3>
        {row.checks.map(({ entry, ci, reviewed }) => (
          <div key={entry.url} className="signals">
            {row.checks.length > 1 && <span>PR #{entry.url.split("/").pop()}</span>}
            <span className={ci === "CI成功" ? "green" : ci === "CI失敗" ? "red" : "muted"}>
              GitHub {ci}
            </span>
            {reviewed && <span className="green">独立レビュー LGTM</span>}
          </div>
        ))}
        {reports.length > 0 && (
          <div className="reported">
            <div className="muted">担当の報告</div>
            {reports.map((line) => (
              <p key={line}>
                <Text text={line} />
              </p>
            ))}
          </div>
        )}
        {!item.validation.length && !row.checks.length && <p>報告なし</p>}
        {(row.checks.length > 0 || logs.length > 0) && (
          <details>
            <summary>検証の詳細</summary>
            {logs.map((line) => (
              <p key={line}>
                <Text text={line} />
              </p>
            ))}
            {row.checks.map(({ entry, required }) => (
              <div key={entry.url}>
                <p>
                  PR #{entry.url.split("/").pop()} · {required}
                </p>
                <p>対象版: {entry.snapshot?.head || "未確認"}</p>
              </div>
            ))}
          </details>
        )}
      </section>
      <TaskEvidence row={row} label="技術情報" technical />
      {item.pulls.map(({ url }) => (
        <p className="pr-links" key={url}>
          <External href={url}>PR #{url.split("/").pop()} を開く ↗</External>{" "}
          <External href={url + "/files"}>差分を見る ↗</External>
        </p>
      ))}
    </aside>
  );
}
