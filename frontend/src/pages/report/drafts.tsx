import { useRef, useState } from "react";

import { summarizeChanges } from "../../features/report/change-summary";
import { difference, draftFor, type Draft, type Drafts } from "../../features/report/use-drafts";
import type { CommonQuestion, Item } from "../../shared/api/report";

export function DraftEditor({
  drafts,
  item,
  url,
  question,
}: {
  drafts: Drafts;
  item: Item;
  url?: string;
  question: CommonQuestion | null;
}) {
  const initial = draftFor(item, url, question);
  const draft =
    drafts.drafts.find(
      (entry) =>
        entry.id === initial.id &&
        (question || !entry.copiedAt) &&
        (entry.text.trim() || entry.location.trim() || entry.selection),
    ) || initial;
  const changed = difference(draft, [item]);
  const questionChanged =
    !!question && !!draft.question && JSON.stringify(question) !== JSON.stringify(draft.question);
  const shownQuestion = questionChanged ? draft.question : question;

  return (
    <div className={question ? "question-editor" : "draft-editor"}>
      {shownQuestion && (
        <>
          <h3>{shownQuestion.text}</h3>
          {shownQuestion.recipient !== "person" && <p>統括役宛て</p>}
          {shownQuestion.reason && <p className="question-reason">{shownQuestion.reason}</p>}
          {shownQuestion.options?.length ? (
            <fieldset className="choices" aria-label={shownQuestion.text}>
              {shownQuestion.options.map((option) => (
                <label
                  className={`choice ${draft.selection === option.text ? "selected" : ""}`}
                  key={option.text}
                >
                  <input
                    type="radio"
                    name={initial.id}
                    checked={draft.selection === option.text}
                    disabled={!drafts.ready}
                    onChange={() => drafts.save({ ...draft, selection: option.text })}
                  />
                  <span>
                    <strong>{option.text}</strong>
                    {option.recommended && <span className="recommended">推奨</span>}
                    {option.reason && <small>{option.reason}</small>}
                  </span>
                </label>
              ))}
            </fieldset>
          ) : null}
        </>
      )}
      {changed.length > 0 && (
        <details>
          <summary>旧版: {summarizeChanges(changed)}</summary>
          {changed.map((change) => (
            <p key={change}>{change}</p>
          ))}
        </details>
      )}
      {questionChanged && (
        <button type="button" onClick={() => drafts.remove(draft.id)}>
          旧版の下書きを削除して新版で回答
        </button>
      )}
      <label>
        {shownQuestion ? (shownQuestion.options?.length ? "補足（任意）" : "回答") : "追加指摘"}
        <textarea
          aria-label={shownQuestion ? `回答: ${shownQuestion.text}` : "追加指摘"}
          value={draft.text}
          disabled={!drafts.ready}
          onChange={(event) => drafts.save({ ...draft, text: event.target.value })}
        />
      </label>
      {!question && (
        <label>
          ファイル・行（任意）
          <input
            value={draft.location}
            disabled={!drafts.ready}
            onChange={(event) => drafts.save({ ...draft, location: event.target.value })}
          />
        </label>
      )}
    </div>
  );
}

export function DraftList({
  drafts,
  items,
  onClose,
}: {
  drafts: Drafts;
  items: Item[];
  onClose: () => void;
}) {
  const [manual, setManual] = useState("");
  const [notice, setNotice] = useState("");
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [editing, setEditing] = useState<string | null>(null);
  const populated = drafts.drafts.filter(
    (draft) => draft.text.trim() || draft.selection || draft.id === editing,
  );
  const groups = new Map<string, Draft[]>();
  for (const draft of populated) {
    const key = JSON.stringify([draft.parent, draft.generation]);
    groups.set(key, [...(groups.get(key) || []), draft]);
  }

  async function copy(group: Draft[]) {
    const result = await drafts.copy(group, items);
    setManual(result.ok ? "" : result.text);
    clearTimeout(noticeTimer.current);
    setNotice(
      result.ok
        ? "コピーしました"
        : "コピーまたは記録に失敗しました。本文を選択してコピーできます。",
    );
    if (result.ok) noticeTimer.current = setTimeout(() => setNotice(""), 3000);
  }

  return (
    <div className="review-detail draft-list" aria-label="下書き一覧">
      <div className="review-heading">
        <h2>親チャットへの申し送り</h2>
        <button onClick={onClose}>確認に戻る</button>
      </div>
      <div className="review-body">
        {notice && <p role="status">{notice}</p>}
        {manual && (
          <label>
            コピー用の本文
            <textarea aria-label="コピー用の本文" readOnly value={manual} />
          </label>
        )}
        {!populated.length && <p>下書きはありません。</p>}
        {[...groups].map(([key, group]) => (
          <section key={key}>
            <h3>
              親: {group[0].parent} · 世代: {group[0].generation}
            </h3>
            {group.map((draft) => (
              <article className="draft-card" key={draft.id}>
                <strong>
                  {draft.title}
                  {draft.url && ` · #${draft.url.split("/").pop()}`}
                </strong>
                <button
                  onClick={() => {
                    setNotice("");
                    setEditing(editing === draft.id ? null : draft.id);
                  }}
                >
                  {editing === draft.id ? "編集を閉じる" : "編集"}
                </button>
                {draft.question && <p>質問: {draft.question.text}</p>}
                {draft.selection && <p>選択: {draft.selection}</p>}
                {difference(draft, items).length > 0 && (
                  <details>
                    <summary>旧版: {summarizeChanges(difference(draft, items))}</summary>
                    {difference(draft, items).map((change) => (
                      <p key={change}>{change}</p>
                    ))}
                  </details>
                )}
                {draft.copiedAt && <p>コピー: {new Date(draft.copiedAt).toLocaleString()}</p>}
                {editing === draft.id ? (
                  <>
                    {draft.question?.options?.length ? (
                      <fieldset className="choices" aria-label={`${draft.title} の選択肢`}>
                        {draft.question.options.map((option) => (
                          <label className="choice" key={option.text}>
                            <input
                              type="radio"
                              name={`edit-${draft.id}`}
                              checked={draft.selection === option.text}
                              onChange={() =>
                                drafts.save({ ...draft, selection: option.text }, true)
                              }
                            />
                            {option.text}
                          </label>
                        ))}
                      </fieldset>
                    ) : null}
                    <label>
                      本文
                      <textarea
                        aria-label={`${draft.title} の本文`}
                        value={draft.text}
                        onChange={(event) =>
                          drafts.save({ ...draft, text: event.target.value }, true)
                        }
                      />
                    </label>
                    <label>
                      ファイル・行（任意）
                      <input
                        value={draft.location}
                        onChange={(event) =>
                          drafts.save({ ...draft, location: event.target.value }, true)
                        }
                      />
                    </label>
                  </>
                ) : (
                  <>
                    <p className="draft-text">{draft.text}</p>
                    {draft.location && <p>{draft.location}</p>}
                  </>
                )}
                <button onClick={() => drafts.remove(draft.id)}>削除</button>
                {draft.copiedAt && <button onClick={() => void copy([draft])}>再コピー</button>}
              </article>
            ))}
            <GroupCopy group={group} copy={copy} />
          </section>
        ))}
      </div>
    </div>
  );
}

function GroupCopy({ group, copy }: { group: Draft[]; copy: (drafts: Draft[]) => Promise<void> }) {
  const pending = group.filter(
    (draft) => (draft.text.trim() || draft.selection) && !draft.copiedAt,
  );

  return (
    <button disabled={!pending.length} onClick={() => void copy(pending)}>
      {pending.length}件まとめてコピー
    </button>
  );
}
