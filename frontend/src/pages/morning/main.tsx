import {
  Columns3,
  Workflow,
  Sunrise,
  RotateCw,
  Search,
  GitPullRequest,
  GitPullRequestDraft,
  GitPullRequestClosed,
  GitMerge,
  CircleHelp,
} from "lucide-react";
import { LayoutGroup, MotionConfig, motion } from "motion/react";
import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";

import { PrGraph } from "../../features/pr-graph/graph";
import type { Row } from "../../features/report/report";
import { useReport } from "../../features/report/use-report";
import { itemPrUrls } from "../../shared/api/report";
import { useKeyDown } from "../../shared/hooks/use-key-down";
import { Button } from "../../shared/ui/button";
import { DeskHeader, useTheme } from "../../shared/ui/desk-header";
import { Detail, Modal } from "./detail";
import { useLiveTheme } from "./use-live-theme";

import "@xyflow/react/dist/style.css";
import "../../shared/styles/style.css";
import "./detail.css";

function App() {
  const snapshot = useReport();
  const current = snapshot.items.find((r) => r.item.key === snapshot.selected);
  const theme = useTheme();
  const [map, setMap] = useState(false);
  const [query, setQuery] = useState("");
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
  const matchesRow = ({ item, priority, summary, status, kinds }: Row) =>
    [
      item.title,
      item.group,
      item.key,
      item.observation?.pr?.url,
      item.observation?.prUrl,
      ...itemPrUrls(item).flatMap((url) => [url, `PR #${url.split("/").pop()}`]),
      `PR #${(item.observation?.pr?.url || item.observation?.prUrl || "").split("/").pop()}`,
      priority[0],
      summary,
      status,
      kinds.includes("action") ? "操作依頼" : "",
      kinds.includes("decision") ? "判断待ち" : "",
    ]
      .join(" ")
      .toLowerCase()
      .includes(term);
  const eligible = snapshot.items.filter(
    ({ item }) => !snapshot.state.excluded.includes(item.group),
  );
  const visible = eligible.filter(
    (row) => !(snapshot.state.hideDone && row.column === "done") && matchesRow(row),
  );
  const graph = (snapshot.state.prGraph || []).filter((entry) => {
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
      eligible.some(
        (row) =>
          itemPrUrls(row.item).some((value) => value.toLowerCase() === url) && matchesRow(row),
      )
    );
  });
  const done = visible.filter((row) => row.column === "done").length;
  const colors = ["orange", "blue", "red", "cyan", "green"];

  return (
    <MotionConfig reducedMotion="user">
      {/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- 詳細側で Escape を処理するため、背景ではクリックだけを扱う。 */}
      <div
        className="app"
        data-theme={theme.name}
        onClick={(event) => {
          if (
            snapshot.showingDetail &&
            !(event.target as HTMLElement).closest("button, a, article")
          ) {
            snapshot.close();
          }
        }}
      >
        <DeskHeader
          title={snapshot.state.readOnly ? "作業レポート" : "朝のレポート"}
          icon={<Sunrise />}
          theme={theme}
        >
          {snapshot.notice && (
            <small role="status" className="copy-notice">
              {snapshot.notice}
            </small>
          )}
          <small role="status">
            {snapshot.state.refreshing
              ? "更新中"
              : snapshot.stamp
                ? new Date(snapshot.stamp).toLocaleString()
                : "未確認"}
          </small>
          <Button
            variant="outline"
            disabled={snapshot.state.refreshing || snapshot.state.readOnly}
            onClick={snapshot.refresh}
          >
            <RotateCw />
            更新
          </Button>
        </DeskHeader>
        <main>
          <div className="toolbar flex items-center gap-3">
            <div className="switch flex">
              <Button variant="ghost" aria-pressed={!map} onClick={() => setMap(false)}>
                <Columns3 />
                カンバン
              </Button>
              <Button variant="ghost" aria-pressed={map} onClick={() => setMap(true)}>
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
            <Button variant="outline" disabled={snapshot.state.readOnly} onClick={snapshot.scope}>
              フィルター
            </Button>
            {snapshot.items.filter(
              ({ item }) => !snapshot.state.excluded.includes(item.group) && item.error,
            ).length > 0 && (
              <Button variant="outline" onClick={snapshot.missing}>
                未取得{" "}
                {
                  snapshot.items.filter(
                    ({ item }) => !snapshot.state.excluded.includes(item.group) && item.error,
                  ).length
                }
                件
              </Button>
            )}
            {snapshot.items.some(
              (row) => row.unread && !snapshot.state.excluded.includes(row.item.group),
            ) && (
              <Button variant="outline" onClick={snapshot.nextUnread}>
                次の未読
              </Button>
            )}
          </div>
          {snapshot.failure && <p role="alert">{snapshot.failure}</p>}
          {snapshot.state.warnings?.map((warning) => (
            <p role="alert" key={warning}>
              {warning}
            </p>
          ))}
          {!!snapshot.state.legacy?.rejected && (
            <p role="alert">対応を確認できない旧記録は旧画面に残っています。</p>
          )}
          {map ? (
            <PrGraph
              entries={graph}
              allEntries={snapshot.state.prGraph || []}
              items={eligible}
              allItems={snapshot.items}
              open={snapshot.open}
            />
          ) : (
            <LayoutGroup>
              <div className="board">
                {snapshot.columns.map(([key, label], index) => {
                  const group = visible.filter((row) => row.column === key);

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
                          priority,
                          unread,
                          summary,
                          kinds,
                          hasDraft,
                          conflict,
                          ciFailure,
                        }) => {
                          const pr = item.observation?.pr?.url || item.observation?.prUrl;
                          const pull = item.observation?.pr;
                          const status =
                            pull?.state === "MERGED"
                              ? "Merged"
                              : pull?.state === "CLOSED"
                                ? "Closed"
                                : pull?.state === "OPEN"
                                  ? pull.draft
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
                              aria-label={item.title + "の詳細を開く"}
                              data-item-key={item.key}
                              className={`card ${snapshot.showingDetail && snapshot.selected === item.key ? "selected" : ""}`}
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
                                {pr ? (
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
                                ) : (
                                  item.observation?.prRequired && <span>PR未作成</span>
                                )}
                                <span className="project ml-auto">{item.group}</span>
                                {unread && <span aria-label="未読">●</span>}
                                {hasDraft && <span>下書きあり</span>}
                              </div>
                              <strong>{item.title}</strong>
                              <span className={`badge ${priority[1] ? "red" : colors[index]}`}>
                                {priority[0]}
                              </span>
                              {kinds.includes("decision") && kinds.includes("action") && (
                                <span className="badge action">
                                  {priority[0] === "操作依頼" ? "判断待ち" : "操作依頼"}
                                </span>
                              )}
                              {summary && <p>{summary}</p>}
                              {conflict && priority[0] !== "競合" && (
                                <small className="red">競合</small>
                              )}
                              {ciFailure && !priority[0].includes("CI失敗") && (
                                <small className="red">
                                  {ciFailure.ciStale ? "前回確認: " : ""}CI失敗
                                </small>
                              )}
                              {item.error && <small> 更新できない情報あり</small>}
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
        <footer className="flex items-center gap-4">
          <span>
            対応待ち <b>{visible.filter((row) => row.column === "self").length}</b> 件
          </span>
          <span className="muted">全 {visible.length} 件</span>
          <div className="ml-auto">
            {done} / {visible.length} 完了
          </div>
          <Button disabled={snapshot.state.readOnly} onClick={snapshot.team}>
            {snapshot.state.team?.some((row) => row.state === "unread")
              ? "統括役から回答"
              : "統括役に相談"}
          </Button>
        </footer>
      </div>
      {current && <Detail key={current.item.key} desk={snapshot} row={current} />}
      {snapshot.modal && <Modal desk={snapshot} />}
    </MotionConfig>
  );
}

createRoot(document.getElementById("live-root")!).render(<App />);
