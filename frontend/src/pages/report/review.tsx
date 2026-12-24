import { summarizeChanges } from "../../features/report/change-summary";
import { coverageMissing } from "../../features/report/common-report";
import { isReviewUnread, type ReviewEntry } from "../../features/report/review";
import {
  changes,
  compareUrl,
  snapshots,
  type Baselines,
} from "../../features/report/use-baselines";
import { useDisplayedVersion } from "../../features/report/use-displayed-version";
import type { Drafts } from "../../features/report/use-drafts";
import type { Desk } from "../../features/report/use-report";
import { useKeyDown } from "../../shared/hooks/use-key-down";
import { TaskEvidence } from "./detail";
import { DraftEditor, DraftList } from "./drafts";
import { External } from "./text";

const labels = {
  attention: "あなたの確認対象",
  candidate: "マージ候補",
  work: "進行中",
  unknown: "取得できないPR",
  consultation: "PRなしの相談",
  done: "完了",
};

export function Review({
  desk,
  baselines,
  entries,
  visible,
  navigable,
  showDone,
  setShowDone,
  selected,
  setSelected,
  clearQuery,
  drafts,
  showDrafts,
  setShowDrafts,
}: {
  desk: Desk;
  baselines: Baselines;
  entries: ReviewEntry[];
  visible: ReviewEntry[];
  navigable: ReviewEntry[];
  showDone: boolean;
  setShowDone: (value: boolean) => void;
  selected: string | null;
  setSelected: (key: string | null) => void;
  clearQuery: () => void;
  drafts: Drafts;
  showDrafts: boolean;
  setShowDrafts: (value: boolean) => void;
}) {
  const latest = selected ? entries.find((entry) => entry.key === selected) : navigable[0];
  const displayed = useDisplayedVersion(selected ?? latest?.key ?? null, latest);
  const current = displayed.current;
  const versions = current?.url
    ? snapshots(
        current.rows.map((row) => row.item),
        current.url,
      )
    : [];
  const previous = versions.map((value) =>
    baselines.baselines.find((entry) => entry.id === value.id),
  );
  const diff = current?.url ? compareUrl(current.url, previous[0]?.head, versions[0]?.head) : "";
  const updates =
    current?.url && latest?.url
      ? snapshots(
          latest.rows.map((row) => row.item),
          latest.url,
        ).flatMap((value) => {
          const before = versions.find((version) => version.id === value.id);

          return changes(before, value);
        })
      : current && latest
        ? current.rows.flatMap((row) => {
            const next = latest.rows.find((value) => value.item.key === row.item.key);
            if (
              !next ||
              coverageMissing(row.item.coverage?.questions) ||
              coverageMissing(next.item.coverage?.questions) ||
              JSON.stringify(row.item.questions) === JSON.stringify(next.item.questions)
            ) {
              return [];
            }
            const describeQuestions = (questions: typeof row.item.questions) =>
              questions
                .map((q) =>
                  [
                    q.text,
                    q.recipient === "person" ? "本人宛て" : "統括役宛て",
                    q.kind,
                    q.reason,
                    ...(q.options || []).map(
                      (option) =>
                        `${option.text}${option.recommended ? "（推奨）" : ""}${option.reason ? `: ${option.reason}` : ""}`,
                    ),
                  ]
                    .filter(Boolean)
                    .join(" / "),
                )
                .join("、") || "質問なし";

            return [
              `質問: ${describeQuestions(row.item.questions)} → ${describeQuestions(next.item.questions)}`,
            ];
          })
        : [];
  const index = navigable.findIndex((entry) => entry.key === current?.key);

  function select(entry: ReviewEntry) {
    setSelected(entry.key);
    desk.open(entry.rows[0].item.key);
  }

  function move(offset: number) {
    if (navigable.length) select(navigable[(index + offset + navigable.length) % navigable.length]);
  }

  useKeyDown(document, (event) => {
    const target = event.composedPath()[0] as HTMLElement | undefined;
    if (
      event.isComposing ||
      event.keyCode === 229 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      target?.isContentEditable ||
      target?.closest("input, textarea, select, [contenteditable=true]")
    ) {
      return;
    }
    if (event.key.toLowerCase() === "j") {
      event.preventDefault();
      move(1);
    }
    if (event.key.toLowerCase() === "k") {
      event.preventDefault();
      move(-1);
    }
    if (event.key.toLowerCase() === "d" && current?.url) {
      const url = URL.parse(current.url);
      if (url?.origin === "https://github.com" && !url.username && !url.password) {
        window.open(diff, "_blank", "noopener,noreferrer");
      }
    }
    if (event.key.toLowerCase() === "c" && !showDrafts) {
      document.querySelector<HTMLTextAreaElement>('[aria-label="追加指摘"]')?.focus();
    }
  });

  return (
    <div className="review-layout">
      <div className="review-list" aria-label="PR一覧">
        <h2>
          すべてのPR <span>{entries.filter((entry) => entry.url).length}</span>
        </h2>
        {(Object.keys(labels) as ReviewEntry["section"][]).map((section) => {
          const group = visible.filter((entry) => entry.section === section);
          if (!group.length) return null;
          const content = group.map((entry) => (
            <button
              className={`review-row ${current?.key === entry.key ? "active" : ""}`}
              key={entry.key}
              onClick={() => select(entry)}
              aria-pressed={current?.key === entry.key}
            >
              <span className="review-number">
                {entry.url ? `#${entry.url.split("/").pop()}` : "相談"}
              </span>
              <span>
                <strong>{entry.title}</strong>
                <small>{entry.summary}</small>
                {entry.rows.some((row) =>
                  drafts.drafts.some(
                    (draft) =>
                      draft.task === row.item.identity.taskId &&
                      draft.parent === row.item.identity.parentThreadId &&
                      draft.generation === row.item.identity.generation &&
                      (draft.text.trim() || draft.selection) &&
                      (draft.question ||
                        draft.url.toLowerCase() === (entry.url || "").toLowerCase()),
                  ),
                ) && <span className="draft-indicator">下書き</span>}
              </span>
              <span className={`badge review-badge ${entry.section}`}>
                {entry.section === "unknown" ? "PR未確認" : entry.label}
              </span>

              {isReviewUnread(entry, baselines.baselines) && (
                <span className="review-unread" aria-label="未読">
                  ●
                </span>
              )}
            </button>
          ));

          return section === "done" ? (
            <details
              key={section}
              open={showDone}
              onToggle={(event) => setShowDone(event.currentTarget.open)}
            >
              <summary>
                {labels[section]}　{group.length}
              </summary>
              {content}
            </details>
          ) : (
            <section key={section}>
              <h3>
                {labels[section]}　{group.length}
              </h3>
              {content}
            </section>
          );
        })}
        {!visible.length && <p className="blank">該当なし</p>}
      </div>
      {showDrafts ? (
        <DraftList drafts={drafts} items={desk.state.items} onClose={() => setShowDrafts(false)} />
      ) : (
        <div className="review-detail" aria-label="レビュー詳細">
          {current ? (
            <>
              {displayed.changed && (
                <p className="update-notice">
                  {current.url ? `#${current.url.split("/").pop()} に` : ""}更新があります
                  {updates.length ? `: ${summarizeChanges(updates)}　` : "　"}
                  <button onClick={displayed.showLatest} disabled={!latest}>
                    変更を見る
                  </button>
                </p>
              )}
              <div className="review-heading">
                <h2>
                  {current.url && (
                    <External href={current.url}>#{current.url.split("/").pop()} ↗ </External>
                  )}
                  {current.title}
                </h2>
                <span>
                  {index + 1} / {navigable.length}
                </span>
                <button onClick={() => move(-1)} aria-label="前の対象">
                  ‹
                </button>
                <button onClick={() => move(1)} aria-label="次の対象">
                  ›
                </button>
              </div>
              <div className="review-body">
                {baselines.error && <p role="alert">{baselines.error}</p>}
                {current.dependents.length > 0 && (
                  <section>
                    <h3>このPRを待つ後続</h3>
                    <ul>
                      {current.dependents.map((pr) => (
                        <li key={pr.url}>
                          <External href={pr.url}>
                            #{pr.url.split("/").pop()} {pr.title || pr.branches?.title}
                          </External>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
                {current.rows.map((row) => {
                  const primary =
                    !current.url || row.item.pullRequests[0]?.url.toLowerCase() === current.key;

                  return (
                    <section key={row.item.key}>
                      {current.rows.length > 1 && <h3>{row.item.title}</h3>}
                      {primary
                        ? row.item.questions.map((question) => (
                            <div key={question.id}>
                              <DraftEditor
                                drafts={drafts}
                                item={row.item}
                                url={current.url}
                                question={question}
                              />
                            </div>
                          ))
                        : row.item.questions.length > 0 && (
                            <p>
                              共通の質問は{" "}
                              <button
                                className="review-link"
                                onClick={() => {
                                  clearQuery();
                                  setSelected(row.item.pullRequests[0].url.toLowerCase());
                                }}
                              >
                                #{row.item.pullRequests[0].url.split("/").pop()}
                              </button>{" "}
                              に表示しています。
                            </p>
                          )}
                      {row.summary && !row.item.questions.length && <p>{row.summary}</p>}
                    </section>
                  );
                })}
                {versions.map((version, i) => {
                  const updates = changes(previous[i], version);

                  return updates.length ? (
                    <details key={version.id}>
                      <summary>前回の確認からの変化: {summarizeChanges(updates)}</summary>
                      {updates.map((change) => (
                        <p key={change}>{change}</p>
                      ))}
                    </details>
                  ) : null;
                })}
                {versions.map((version) => (
                  <details key={`evidence-${version.id}`} className="task-evidence">
                    <summary>PRの確認情報</summary>
                    {version.head && <p>コミット: {version.head}</p>}
                    {version.ci && <p>CI: {version.ci}</p>}
                    {version.reviewDecision && <p>レビュー: {version.reviewDecision}</p>}
                    {version.unresolvedThreads !== null &&
                      version.unresolvedThreads !== undefined && (
                        <p>未解決: {version.unresolvedThreads}</p>
                      )}
                  </details>
                ))}
                {current.url && (
                  <p>
                    <External href={diff}>
                      {diff === current.url ? "PR全体を見る" : "前回からの差分を見る"} ↗
                    </External>
                  </p>
                )}
                {current.rows.map((row) => (
                  <section key={`comment-${row.item.key}`}>
                    {current.rows.length > 1 && <h3>{row.item.title}への追加指摘</h3>}
                    {baselines.comments
                      .filter(
                        (comment) =>
                          comment.parent === row.item.identity.parentThreadId &&
                          comment.generation === row.item.identity.generation &&
                          comment.task === row.item.identity.taskId &&
                          comment.url.toLowerCase() === current.url?.toLowerCase(),
                      )
                      .map((comment) => (
                        <div key={comment.id}>
                          <h3>前回コピーした指摘</h3>
                          <p>{comment.text}</p>
                          {comment.location && <p>{comment.location}</p>}
                          <p>確認したコミット: {comment.head || "不明"}</p>
                        </div>
                      ))}
                    <DraftEditor
                      drafts={drafts}
                      item={row.item}
                      url={current.url}
                      question={null}
                    />
                  </section>
                ))}
                {current.rows.map((row) => (
                  <TaskEvidence
                    key={row.item.key}
                    row={row}
                    label={`担当の報告・検証結果 ${current.rows.length > 1 ? `（${row.item.title}）` : ""}`}
                  />
                ))}
              </div>
              <div className="review-actions">
                <button onClick={() => move(1)}>保留して次へ</button>
                <button
                  className="review-primary"
                  disabled={!baselines.ready || displayed.changed}
                  onClick={async () => {
                    if (current.url) {
                      if (await baselines.save(versions)) move(1);
                    } else {
                      const results = await Promise.all(
                        current.rows.map((row) => desk.markRead(row.item)),
                      );
                      if (results.every(Boolean)) move(1);
                    }
                  }}
                >
                  確認して次へ
                </button>
                <small>J / K: 前後　D: 差分　C: 指摘　/: 検索</small>
              </div>
            </>
          ) : (
            <p className="blank">対象を選んでください</p>
          )}
        </div>
      )}
    </div>
  );
}
