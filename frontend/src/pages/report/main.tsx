import {
  Columns3,
  Workflow,
  Sunrise,
  Search,
  GitPullRequest,
  GitPullRequestDraft,
  GitPullRequestClosed,
  GitMerge,
  CircleHelp,
  PanelLeft,
} from "lucide-react";
import { LayoutGroup, MotionConfig, motion } from "motion/react";
import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";

import { PrGraph } from "../../features/pr-graph/graph";
import type { BoardRow } from "../../features/report/board";
import { coverageMissing } from "../../features/report/common-report";
import { isReviewUnread, reviewEntries } from "../../features/report/review";
import { useBaselines } from "../../features/report/use-baselines";
import { useDisplayedVersion } from "../../features/report/use-displayed-version";
import { useDrafts } from "../../features/report/use-drafts";
import { useReport } from "../../features/report/use-report";
import { itemPrUrls } from "../../shared/api/report";
import { useKeyDown } from "../../shared/hooks/use-key-down";
import { Button } from "../../shared/ui/button";
import { DeskHeader, useTheme } from "../../shared/ui/desk-header";
import { Detail } from "./detail";
import { Review } from "./review";
import { useLiveTheme } from "./use-live-theme";

import "@xyflow/react/dist/style.css";
import "../../shared/styles/style.css";
import "./detail.css";

function App() {
  const snapshot = useReport();
  const baselines = useBaselines();
  const drafts = useDrafts(() => void baselines.refreshComments());
  const [showDrafts, setShowDrafts] = useState(false);
  const displayed = useDisplayedVersion(
    snapshot.selected,
    snapshot.items.find((r) => r.item.key === snapshot.selected),
  );
  const current = displayed.current;
  const theme = useTheme();
  const [view, setView] = useState<"board" | "review" | "map">("board");
  const [reviewSelected, setReviewSelected] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);
  const [query, setQuery] = useState("");
  const [previousQuery, setPreviousQuery] = useState(query);
  const searchRef = useRef<HTMLInputElement>(null);

  useLiveTheme(theme.name);

  useKeyDown(document, (event) => {
    const target = event.composedPath()[0] as HTMLElement | undefined;
    if (
      event.key !== "/" ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      target?.isContentEditable ||
      target?.closest("input, textarea, select, [contenteditable=true]")
    ) {
      return;
    }
    event.preventDefault();
    searchRef.current?.focus();
  });

  const term = query.trim().toLowerCase();
  const matchesRow = ({
    item,
    conflictText,
    note,
    kinds,
    prLabels,
    title,
    checks,
    action,
    outcome,
  }: BoardRow) =>
    [
      title,
      action,
      outcome,
      ...checks.map((c) => c.ci),
      item.title,
      item.group,
      item.key,
      ...itemPrUrls(item).flatMap((url) => [url, `PR #${url.split("/").pop()}`]),
      conflictText,
      ...prLabels,
      note,
      kinds.includes("action") ? "操作依頼" : "",
      kinds.includes("decision") ? "判断待ち" : "",
    ]
      .join(" ")
      .toLowerCase()
      .includes(term);
  const visible = snapshot.items.filter(matchesRow);
  const reviews = reviewEntries(snapshot.items, snapshot.state.prGraph);
  const reviewVisible = reviews.filter(
    (entry) =>
      [entry.url, entry.title, entry.url && `PR #${entry.url.split("/").pop()}`]
        .join(" ")
        .toLowerCase()
        .includes(term) ||
      entry.rows.some(({ item, summary, kinds }) =>
        [
          item.title,
          item.group,
          summary,
          ...item.questions.map((question) => question.text),
          kinds.includes("action") ? "操作依頼" : "",
          kinds.includes("decision") ? "判断待ち" : "",
        ]
          .join(" ")
          .toLowerCase()
          .includes(term),
      ),
  );

  const availableReview = reviewVisible.filter((entry) => entry.section !== "done" || showDone);
  const activeReview =
    availableReview.find((entry) => entry.key === reviewSelected) ?? availableReview[0];
  if (query !== previousQuery) {
    setPreviousQuery(query);
    if (reviewSelected && !availableReview.some((entry) => entry.key === reviewSelected)) {
      setReviewSelected(activeReview?.key ?? null);
    }
  } else if (view === "review" && !reviewSelected && activeReview) {
    setReviewSelected(activeReview.key);
  }
  const reviewNavigable =
    !term && activeReview?.section === "attention"
      ? availableReview.filter((entry) => entry.section === "attention")
      : availableReview;

  function nextReviewUnread() {
    const candidates = reviewNavigable;
    const currentIndex = Math.max(
      0,
      candidates.findIndex((entry) => entry.key === reviewSelected),
    );
    for (let offset = 1; offset <= candidates.length; offset++) {
      const next = candidates[(currentIndex + offset) % candidates.length];
      if (isReviewUnread(next, baselines.baselines)) {
        setReviewSelected(next.key);
        snapshot.open(next.rows[0].item.key);
        break;
      }
    }
  }

  const graph = snapshot.state.prGraph.filter((entry) => {
    const url = entry.url.toLowerCase();
    const matchesEntry = [
      entry.url,
      `PR #${entry.url.split("/").pop()}`,
      entry.title,
      entry.branches?.title,
      entry.branches?.baseRepository,
      entry.branches?.headRepository,
      entry.snapshot?.state,
      entry.snapshot?.ci,
    ]
      .join(" ")
      .toLowerCase()
      .includes(term);

    return (
      matchesEntry ||
      snapshot.items.some(
        (row) =>
          itemPrUrls(row.item).some((value) => value.toLowerCase() === url) && matchesRow(row),
      )
    );
  });
  const done = visible.filter((row) => row.item.completion.verified).length;
  const colors = ["orange", "blue", "cyan", "green"];

  return (
    <MotionConfig reducedMotion="user">
      {/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- 詳細側で Escape を処理するため、背景ではクリックだけを扱う。 */}
      <div
        className={`app ${view === "review" ? "review-app" : ""}`}
        data-theme={theme.name}
        onClick={(event) => {
          if (
            view !== "review" &&
            snapshot.showingDetail &&
            !(event.target as HTMLElement).closest("button, a, article")
          ) {
            snapshot.close();
          }
        }}
      >
        <DeskHeader title="作業レポート" icon={<Sunrise />} theme={theme}>
          <small role="status">
            最終報告: {snapshot.stamp ? new Date(snapshot.stamp).toLocaleString() : "未確認"}
          </small>
        </DeskHeader>
        <main>
          <div className="toolbar flex items-center gap-3">
            <div className="switch flex">
              <Button
                variant="ghost"
                aria-pressed={view === "board"}
                onClick={() => setView("board")}
              >
                <Columns3 />
                カンバン
              </Button>
              <Button
                variant="ghost"
                aria-pressed={view === "review"}
                onClick={() => {
                  if (view !== "review" && snapshot.selected) {
                    setReviewSelected(
                      reviews.find((entry) =>
                        entry.rows.some((row) => row.item.key === snapshot.selected),
                      )?.key ?? null,
                    );
                  }
                  setView("review");
                }}
              >
                <PanelLeft />
                レビュー
              </Button>
              <Button variant="ghost" aria-pressed={view === "map"} onClick={() => setView("map")}>
                <Workflow />
                PRの関係図
              </Button>
            </div>
            <label className="search ml-auto">
              <Search />
              <input
                ref={searchRef}
                aria-label="検索"
                placeholder="タイトル・PR番号で検索"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            <Button
              variant="outline"
              onClick={() => {
                setView("review");
                setShowDrafts(true);
              }}
            >
              下書き {drafts.drafts.filter((draft) => draft.text.trim() || draft.selection).length}
            </Button>
            {view === "review" && (
              <Button variant="outline" onClick={() => setReviewSelected(null)}>
                確認待ちのPR
              </Button>
            )}
            {(view === "review"
              ? reviewNavigable.some((entry) => isReviewUnread(entry, baselines.baselines))
              : snapshot.items.some((row) => row.unread)) && (
              <Button
                variant="outline"
                onClick={view === "review" ? nextReviewUnread : snapshot.nextUnread}
              >
                次の未読
              </Button>
            )}
          </div>
          {snapshot.failure && <p role="alert">{snapshot.failure}</p>}
          {drafts.error && <p role="alert">{drafts.error}</p>}
          {drafts.unsaved > 0 && (
            <p role="alert">
              未保存の変更があります。画面を閉じずに再試行してください。
              <button onClick={drafts.retry}>再試行</button>
            </p>
          )}
          {snapshot.loadingError && (
            <p role="alert">
              {snapshot.loadingError}。再試行中
              {snapshot.lastSuccess && `（前回取得: ${snapshot.lastSuccess.toLocaleString()}）`}
            </p>
          )}
          {snapshot.source === "file" && <small>ファイル入力</small>}
          {snapshot.state.warnings?.map((warning) => (
            <p role="alert" key={warning}>
              {warning}
            </p>
          ))}
          {view === "review" ? (
            <Review
              baselines={baselines}
              desk={snapshot}
              entries={reviews}
              visible={reviewVisible}
              navigable={reviewNavigable}
              showDone={showDone}
              setShowDone={setShowDone}
              selected={reviewSelected}
              setSelected={setReviewSelected}
              clearQuery={() => setQuery("")}
              drafts={drafts}
              showDrafts={showDrafts}
              setShowDrafts={setShowDrafts}
            />
          ) : view === "map" ? (
            <PrGraph
              entries={graph}
              allEntries={snapshot.state.prGraph}
              items={snapshot.items}
              allItems={snapshot.items}
              open={snapshot.open}
            />
          ) : (
            <LayoutGroup>
              <div className="board">
                {snapshot.columns.map(([key, label], index) => {
                  const group = visible.filter((row) => row.lane === key);

                  return (
                    <section key={key} className="lane">
                      <h2>
                        <i className={colors[index]} />
                        {label}
                        <span>{group.length}</span>
                      </h2>
                      {group.map(
                        ({
                          item,
                          unread,
                          title,
                          primary: pull,
                          checks,
                          action,
                          note,
                          conflictText,
                          prLabels,
                          outcome,
                        }) => {
                          const pr = pull?.url;
                          const status =
                            pull?.snapshot?.state === "MERGED"
                              ? "Merged"
                              : pull?.snapshot?.state === "CLOSED"
                                ? "Closed"
                                : pull?.snapshot?.state === "OPEN"
                                  ? pull.snapshot.draft
                                    ? "Draft"
                                    : "Open"
                                  : "Unknown";
                          const Icon =
                            status === "Merged"
                              ? GitMerge
                              : status === "Closed"
                                ? GitPullRequestClosed
                                : status === "Draft"
                                  ? GitPullRequestDraft
                                  : status === "Open"
                                    ? GitPullRequest
                                    : CircleHelp;

                          return (
                            <motion.article
                              key={item.key}
                              layoutId={item.key}
                              transition={{ type: "spring", stiffness: 340, damping: 34 }}
                              tabIndex={0}
                              role="button"
                              aria-label={title + "の詳細を開く"}
                              data-item-key={item.key}
                              className={`card ${conflictText ? "conflicted" : ""} ${snapshot.showingDetail && snapshot.selected === item.key ? "selected" : ""}`}
                              onClick={() => snapshot.open(item.key)}
                              onKeyDown={(event) => {
                                if (
                                  event.target === event.currentTarget &&
                                  (event.key === "Enter" || event.key === " ")
                                ) {
                                  event.preventDefault();
                                  snapshot.open(item.key);
                                }
                              }}
                            >
                              <div className="meta flex items-center gap-1.5">
                                {pr && (
                                  <a
                                    href={pr}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className={`pr-mark ${status}`}
                                    onClick={(event) => event.stopPropagation()}
                                  >
                                    <Icon size={14} />
                                    PR #{pr.split("/").pop()} ↗
                                  </a>
                                )}
                                {unread && (
                                  <span className="ml-auto purple" aria-label="未読">
                                    ●
                                  </span>
                                )}
                              </div>
                              <strong>{title}</strong>
                              {checks.map(({ entry, ci, reviewed }, i) => (
                                <div className="signals" key={entry.url}>
                                  <span className="badge purple">{prLabels[i]}</span>
                                  <span
                                    className={
                                      ci === "CI成功" ? "green" : ci === "CI失敗" ? "red" : "muted"
                                    }
                                  >
                                    {ci}
                                  </span>
                                  {reviewed && <span className="green">独立レビュー済み</span>}
                                </div>
                              ))}
                              {conflictText && <div className="conflict-line">{conflictText}</div>}
                              {(action || item.completion.verified) && (
                                <div className="card-next">
                                  {item.completion.verified && (
                                    <span className="green">{outcome}</span>
                                  )}
                                  {action && <span className={colors[index]}>{action}</span>}
                                </div>
                              )}
                              {note && <p>{note}</p>}
                            </motion.article>
                          );
                        },
                      )}
                      {!group.length && <div className="blank">該当なし</div>}
                    </section>
                  );
                })}
              </div>
            </LayoutGroup>
          )}
        </main>
        {view !== "review" && (
          <footer className="flex items-center gap-4">
            <span>
              要対応 <b>{visible.filter((row) => row.lane === "self").length}</b> 件
            </span>
            <button
              className="review-link"
              onClick={() => {
                snapshot.close();
                setReviewSelected(null);
                setView("review");
              }}
            >
              確認待ちのPR{" "}
              {reviews.filter((entry) => entry.url && entry.section === "attention").length} 件
            </button>
            <span>
              申告・質問の情報不足{" "}
              {
                visible.filter(({ item }) =>
                  [item.coverage?.claims, item.coverage?.questions].some(coverageMissing),
                ).length
              }{" "}
              件
            </span>
            <span className="muted">全 {visible.length} 件</span>
            <div className="ml-auto">
              目標達成 {done} / {visible.length} 件
            </div>
          </footer>
        )}
      </div>
      {current && view !== "review" && (
        <Detail
          baselines={baselines}
          key={current.item.key}
          desk={snapshot}
          row={current}
          changed={displayed.changed}
          showLatest={displayed.showLatest}
        />
      )}
    </MotionConfig>
  );
}

createRoot(document.getElementById("live-root")!).render(<App />);
