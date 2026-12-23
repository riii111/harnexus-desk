import {
  ReactFlow,
  Background,
  Controls,
  MarkerType,
  Handle,
  Position,
  BaseEdge,
  Panel,
  useReactFlow,
  ReactFlowProvider,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import {
  GitPullRequest,
  GitPullRequestDraft,
  GitPullRequestClosed,
  GitMerge,
  CircleHelp,
  CircleCheck,
  CircleX,
  Clock,
  UserCheck,
  UserX,
  UserRound,
  UserRoundClock,
  GitBranch,
} from "lucide-react";
import { useState } from "react";
import { createPortal } from "react-dom";

import { itemPrUrls, type PrGraphEntry, type Item } from "../../shared/api/report";
import { useKeyDown } from "../../shared/hooks/use-key-down";
import { prGraphView, prStatus } from "../../shared/lib/pr-graph";
import { graphLayout, stepY } from "./layout";
import { useGraphWidth } from "./use-graph-width";

type GraphNode = Node<
  {
    viewportRevision: number;
    entry: PrGraphEntry;
    onSelect: () => void;
    status: ReturnType<typeof prStatus>;
    group: string;
  },
  "live"
>;

function LiveNode({
  data: { viewportRevision, entry, onSelect, status, group },
}: NodeProps<GraphNode>) {
  const { state, candidate, blockers, ci, review, waiting, hasDependencies } = status;
  const [hint, setHint] = useState<{ rect: DOMRect; revision: number }>();
  const anchor = hint?.revision === viewportRevision ? hint.rect : undefined;
  const showHint = (button: HTMLButtonElement) =>
    setHint({ rect: button.getBoundingClientRect(), revision: viewportRevision });
  const Icon =
    {
      Merged: GitMerge,
      Closed: GitPullRequestClosed,
      Draft: GitPullRequestDraft,
      Open: GitPullRequest,
      未確認: CircleHelp,
    }[state] ?? CircleHelp;
  const CiIcon =
    ci === "success"
      ? CircleCheck
      : ci === "failure"
        ? CircleX
        : ci === "pending"
          ? Clock
          : CircleHelp;
  const ReviewIcon =
    review === "APPROVED"
      ? UserCheck
      : review === "CHANGES_REQUESTED"
        ? UserX
        : review === "REVIEW_REQUIRED"
          ? UserRoundClock
          : UserRound;
  const title = entry.title || entry.branches?.title || "タイトル取得不可";
  const number = "#" + entry.url.split("/").pop();
  const reason = candidate ? "マージ候補" : blockers[0] || state;
  const tone =
    state !== "Open" || entry.stale || entry.error
      ? ""
      : entry.snapshot?.merge === "DIRTY"
        ? "red"
        : waiting.length
          ? "purple"
          : ci === "failure" || review === "CHANGES_REQUESTED"
            ? "red"
            : ci === "pending" || review === "REVIEW_REQUIRED"
              ? "orange"
              : "";
  const details = [
    state + " PR " + number,
    group,
    entry.url.split("/").slice(3, 5).join("/"),
    title + (entry.titleStale ? "（前回確認）" : ""),
    entry.snapshot?.ciStale ? "前回確認: " + entry.snapshot.ci : entry.snapshot?.ci || "CI未確認",
    review === "APPROVED" ? "レビュー承認済み" : review === null ? "レビュー判定なし" : "",
    hasDependencies && !waiting.length ? "先行PRマージ済み" : "",
    ...blockers,
    candidate ? "マージ候補（必須チェックの網羅性はGitHubで確認）" : "",
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <button
      onMouseEnter={(e) => showHint(e.currentTarget)}
      onMouseLeave={() => setHint(undefined)}
      onFocus={(e) => {
        if (e.currentTarget.matches(":focus-visible")) {
          showHint(e.currentTarget);
        }
      }}
      onBlur={() => setHint(undefined)}
      className={`prnode live-pr ${candidate ? "candidate" : ""}`}
      onClick={() => {
        setHint(undefined);
        onSelect();
      }}
      aria-label={details}
    >
      <Handle type="target" position={Position.Top} />
      <Handle type="source" id="bottom" position={Position.Bottom} />
      <Handle type="source" id="right" position={Position.Right} />
      <Handle type="target" id="left" position={Position.Left} />
      <span className="pr-summary">
        <span className={`pr-mark ${state}`}>
          <Icon size={17} />
          {number}
        </span>
        <span className="pr-reason">
          <span className={tone}>{reason}</span>
          {blockers.length > 1 && <b>+{blockers.length - 1}</b>}
        </span>
      </span>
      <strong>{title}</strong>
      <span className="pr-signals">
        <CiIcon
          size={16}
          className={
            ci === "success" ? "green" : ci === "failure" ? "red" : ci === "pending" ? "orange" : ""
          }
        />
        <ReviewIcon
          size={16}
          className={
            review === "APPROVED"
              ? "green"
              : review === "CHANGES_REQUESTED"
                ? "red"
                : review === "REVIEW_REQUIRED"
                  ? "orange"
                  : ""
          }
        />
        {hasDependencies && <GitBranch size={16} className={waiting.length ? "purple" : "green"} />}
        {group && <span className="prnode-group">{group}</span>}
      </span>
      {anchor &&
        createPortal(
          <span
            className="pr-hint"
            aria-hidden="true"
            style={{
              left: Math.max(8, Math.min(anchor.left, window.innerWidth - 316)),
              ...(anchor.top > window.innerHeight / 2
                ? { bottom: window.innerHeight - anchor.top + 6 }
                : { top: anchor.bottom + 6 }),
            }}
          >
            {details}
          </span>,
          document.body,
        )}
    </button>
  );
}

const graphNodeTypes = { live: LiveNode };

function FitButton() {
  const { fitView } = useReactFlow();

  return (
    <Panel position="top-right">
      <button onClick={() => void fitView({ padding: 0.15, maxZoom: 1 })}>全体表示</button>
    </Panel>
  );
}

type DependencyEdge = Edge<{ lane: number }, "dependency">;

function DependencyWire({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  markerEnd,
  data,
}: EdgeProps<DependencyEdge>) {
  const lane = data!.lane;
  const path = !lane
    ? `M ${sourceX} ${sourceY} V ${(sourceY + targetY) / 2} H ${targetX} V ${targetY}`
    : `M ${sourceX} ${sourceY} H ${sourceX + 10} V ${sourceY + 86} H ${lane} V ${targetY + 86} H ${targetX - 10} V ${targetY} H ${targetX}`;

  return (
    <BaseEdge
      id={id}
      path={path}
      markerEnd={markerEnd}
      style={{ stroke: "#9974ee", strokeDasharray: "5 4", strokeWidth: 2 }}
    />
  );
}

const graphEdgeTypes = { dependency: DependencyWire };

export function PrGraph({
  entries,
  allEntries,
  items,
  allItems,
  open,
}: {
  entries: PrGraphEntry[];
  allEntries: PrGraphEntry[];
  items: { item: Item }[];
  allItems: { item: Item }[];
  open: (key: string) => void;
}) {
  return (
    <ReactFlowProvider>
      <Graph
        entries={entries}
        allEntries={allEntries}
        items={items}
        allItems={allItems}
        open={open}
      />
    </ReactFlowProvider>
  );
}

function Graph({
  entries,
  allEntries,
  items,
  allItems,
  open,
}: {
  entries: PrGraphEntry[];
  allEntries: PrGraphEntry[];
  items: { item: Item }[];
  allItems: { item: Item }[];
  open: (key: string) => void;
}) {
  const [viewportRevision, moved] = useState(0);
  const [selected, select] = useState<string>();
  const { container, width: viewportWidth } = useGraphWidth();

  useKeyDown(document, (event) => {
    if (selected && event.key === "Escape") select(undefined);
  });

  const [showEnded, setShowEnded] = useState(false);
  const visible = entries.filter(
    (entry) => showEnded || !["MERGED", "CLOSED"].includes(entry.snapshot?.state || ""),
  );
  const relations = prGraphView(allEntries, visible);
  const { byUrl, parents, shown, visibleParents, visibleDependencies } = relations;
  const { positions, groups, sections, connected, totals } = graphLayout(
    visible,
    allItems,
    visibleParents,
    visibleDependencies,
    viewportWidth,
    entries,
  );
  const nodes: Node[] = [
    ...sections.map((section, index) => ({
      id: `section:${index}`,
      position: { x: section.x, y: section.y },
      data: {
        label: (
          <>
            <span className="graph-section-name" title={section.name}>
              {section.name}
            </span>
            <span className="graph-section-progress">
              {section.merged} / {section.total}件マージ済み
            </span>
          </>
        ),
      },
      className: "graph-section",
      style: { width: section.width, height: section.height },
      selectable: false,
      draggable: false,
    })),
    ...visible.map((entry) => {
      const id = entry.url.toLowerCase(),
        [x, y] = positions.get(id)!;
      const name = groups.get(id)?.join("・") || "所属不明";
      const total = totals.get(name)!;

      return {
        id,
        type: "live",
        position: { x, y },
        data: {
          viewportRevision,
          entry,
          onSelect: () => select(id),
          status: prStatus(entry, relations),
          group: connected.has(id) ? `${name}　${total.merged} / ${total.total}件` : "",
        },
      };
    }),
  ];
  let dependencyLane = 282;
  for (const id of connected) {
    dependencyLane = Math.max(dependencyLane, positions.get(id)![0] + 258);
  }
  const edges = [
    ...visibleParents.map(([to, from]) => ({
      id: `branch:${from}:${to}`,
      source: from,
      target: to,
      sourceHandle: "bottom",
      markerEnd: { type: MarkerType.ArrowClosed },
    })),
    ...visibleDependencies.map(({ from, to }) => {
      const direct =
        positions.get(to)![1] - positions.get(from)![1] === stepY && parents.get(to) !== from;

      return {
        id: `dependency:${from}:${to}`,
        source: from,
        target: to,
        sourceHandle: direct ? "bottom" : "right",
        targetHandle: direct ? undefined : "left",
        type: "dependency",
        data: { lane: direct ? 0 : dependencyLane },
        markerEnd: { type: MarkerType.ArrowClosed, color: "#9974ee" },
      };
    }),
  ];
  const chosen = selected && shown.has(selected) && byUrl.get(selected);
  const associated = chosen
    ? items.filter(({ item }) => itemPrUrls(item).some((url) => url.toLowerCase() === selected))
    : [];
  const parent = chosen ? byUrl.get(parents.get(chosen.url.toLowerCase()) || "") : undefined;
  const children = chosen
    ? entries.filter(
        (entry) =>
          parents.get(entry.url.toLowerCase()) === selected ||
          (entry.dependsOn || []).some((url) => url.toLowerCase() === selected),
      )
    : [];
  const blockers = chosen ? prStatus(chosen, relations).blockers : [];

  return (
    <div className="map" ref={container}>
      <div className="legend">
        {entries.filter((entry) => entry.snapshot?.state === "MERGED").length} / {entries.length}{" "}
        件マージ済み
        <label>
          <input
            type="checkbox"
            checked={showEnded}
            onChange={(event) => setShowEnded(event.target.checked)}
          />{" "}
          Merged・Closedを表示
        </label>
        {!!visibleParents.length && <span>━━▶ 親子関係</span>}
        {!!visibleDependencies.length && <span>┄┄▶ 作業上の依存</span>}
        {!visible.length && <span>表示するPRがありません</span>}
      </div>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={graphNodeTypes}
        edgeTypes={graphEdgeTypes}
        defaultViewport={{ x: 20, y: 20, zoom: 1 }}
        onMoveStart={() => moved((n) => n + 1)}
        panOnScroll
        zoomOnScroll={false}
        minZoom={0.01}
        nodesDraggable={false}
        nodesConnectable={false}
        onPaneClick={() => select(undefined)}
      >
        <Background />
        <Controls showInteractive={false} />
        <FitButton />
      </ReactFlow>
      {chosen && (
        <aside className="graph-detail">
          <button onClick={() => select(undefined)}>閉じる</button>
          <h2>{chosen.title || chosen.branches?.title || "タイトル取得不可"}</h2>
          <p>
            リポジトリ:{" "}
            {chosen.branches?.headRepository || chosen.url.split("/").slice(3, 5).join("/")}
          </p>
          <p>{chosen.stale ? "前回確認の情報" : ""}</p>
          <p>
            ブランチ:{" "}
            {chosen.branches
              ? `${chosen.branches.baseName} ← ${chosen.branches.headName}`
              : "未確認"}
          </p>
          <p>
            CI:{" "}
            {chosen.snapshot?.ci
              ? (chosen.snapshot.ciStale ? "前回確認: " : "") + chosen.snapshot.ci
              : "未確認"}
          </p>
          <p>
            レビュー:{" "}
            {(
              {
                APPROVED: "承認済み",
                CHANGES_REQUESTED: "変更依頼",
                REVIEW_REQUIRED: "レビュー待ち",
              } as Record<string, string>
            )[chosen.snapshot?.reviewDecision || ""] || "未確認"}
          </p>
          {blockers.length > 0 && <p>阻害要因: {blockers.join("・")}</p>}
          {parent && <p>親: PR #{parent.url.split("/").pop()}</p>}
          {children.length > 0 && <h3>後続のPR</h3>}
          {children.map((child) => (
            <button key={child.url} onClick={() => select(child.url.toLowerCase())}>
              #{child.url.split("/").pop()}{" "}
              {child.title || child.branches?.title || "タイトル取得不可"}（
              {[
                parents.get(child.url.toLowerCase()) === selected ? "子ブランチ" : "",
                (child.dependsOn || []).some((url) => url.toLowerCase() === selected)
                  ? "作業依存"
                  : "",
              ]
                .filter(Boolean)
                .join("・")}
              ）
            </button>
          ))}
          {!!chosen.dependsOn?.length && (
            <p>
              作業上の依存:{" "}
              {chosen.dependsOn.map((url) => `PR #${url.split("/").pop()}`).join("、")}
            </p>
          )}
          {chosen.stage && (
            <p>
              {chosen.stage.head === chosen.snapshot?.head
                ? `統括役の確認: ${chosen.stage.label}`
                : "統括役の工程: 対象版が変わったため未確認"}
            </p>
          )}
          {associated.map(({ item }) => (
            <button key={item.key} onClick={() => open(item.key)}>
              案件詳細: {item.title}
            </button>
          ))}
          <p>
            <a href={chosen.url} target="_blank" rel="noopener noreferrer">
              GitHubで開く ↗
            </a>
          </p>
        </aside>
      )}
    </div>
  );
}
