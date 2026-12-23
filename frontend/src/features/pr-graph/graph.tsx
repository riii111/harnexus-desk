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
} from "lucide-react";
import { useState } from "react";

import type { PrGraphEntry, Item } from "../../shared/api/report";
import { useKeyDown } from "../../shared/hooks/use-key-down";
import { graphLayout } from "./layout";
import { prGraphView } from "./pr-graph";
import { useGraphWidth } from "./use-graph-width";

type GraphNode = Node<
  { entry: PrGraphEntry; onSelect: () => void; cyclic: boolean; group: string },
  "live"
>;

function LiveNode({ data: { entry, onSelect, cyclic, group } }: NodeProps<GraphNode>) {
  const status =
    entry.snapshot?.state === "MERGED"
      ? "Merged"
      : entry.snapshot?.state === "CLOSED"
        ? "Closed"
        : entry.snapshot?.state === "OPEN"
          ? entry.snapshot.draft
            ? "Draft"
            : "Open"
          : "未確認";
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
  const indicators = [
    entry.snapshot?.ci && (entry.snapshot.ciStale ? "前回確認: " : "") + entry.snapshot.ci,
    entry.snapshot?.reviewDecision === "APPROVED"
      ? "レビュー承認済み"
      : entry.snapshot?.reviewDecision === "CHANGES_REQUESTED"
        ? "変更依頼"
        : entry.snapshot?.reviewDecision === "REVIEW_REQUIRED"
          ? "レビュー待ち"
          : "",
    entry.snapshot?.merge === "DIRTY" ? "競合" : "",
    entry.error || (cyclic ? "関係が循環しています" : ""),
  ].filter(Boolean);

  return (
    <button
      className="prnode"
      onClick={onSelect}
      title={[
        group,
        entry.branches?.headRepository,
        entry.title || entry.branches?.title,
        ...indicators,
      ]
        .filter(Boolean)
        .join("\n")}
    >
      <Handle type="target" position={Position.Top} />
      <Handle type="source" id="bottom" position={Position.Bottom} />
      <Handle type="source" id="right" position={Position.Right} />
      <Handle type="target" id="left" position={Position.Left} />
      <span
        className={`pr-mark ${status}`}
        aria-label={`${status} PR #${entry.url.split("/").pop()}`}
      >
        <Icon size={14} />
        {status} · #{entry.url.split("/").pop()}
      </span>
      {group && <small className="prnode-group">{group}</small>}
      <small> {entry.branches?.headRepository || entry.url.split("/").slice(3, 5).join("/")}</small>
      <strong>
        {entry.title || entry.branches?.title || "タイトル取得不可"}
        {entry.titleStale ? "（前回確認）" : ""}
      </strong>
      <small>
        {entry.stale ? "前回確認 · " : ""}
        {indicators.join(" · ")}
      </small>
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
  const path = `M ${sourceX} ${sourceY} H ${sourceX + 16} V ${sourceY + 120} H ${lane} V ${targetY + 120} H ${targetX - 16} V ${targetY} H ${targetX}`;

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
  const [selected, select] = useState<string>();
  const { container, width: viewportWidth } = useGraphWidth();

  useKeyDown(document, (event) => {
    if (selected && event.key === "Escape") select(undefined);
  });

  const { byUrl, parents, cyclic, shown, visibleParents, visibleDependencies } = prGraphView(
    allEntries,
    entries,
  );
  const { positions, groups, sections, connected, totals } = graphLayout(
    entries,
    allItems,
    visibleParents,
    visibleDependencies,
    viewportWidth,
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
    ...entries.map((entry) => {
      const id = entry.url.toLowerCase(),
        [x, y] = positions.get(id)!;
      const name = groups.get(id)?.join("・") || "所属不明";
      const total = totals.get(name)!;

      return {
        id,
        type: "live",
        position: { x, y },
        data: {
          entry,
          onSelect: () => select(id),
          cyclic: cyclic.has(id),
          group: connected.has(id) ? `${name}　${total.merged} / ${total.total}件` : "",
        },
      };
    }),
  ];
  let dependencyLane = 282;
  for (const [x] of positions.values()) dependencyLane = Math.max(dependencyLane, x + 282);
  const edges = [
    ...visibleParents.map(([to, from]) => ({
      id: `branch:${from}:${to}`,
      source: from,
      target: to,
      sourceHandle: "bottom",
      markerEnd: { type: MarkerType.ArrowClosed },
    })),
    ...visibleDependencies.map(({ from, to }) => ({
      id: `dependency:${from}:${to}`,
      source: from,
      target: to,
      sourceHandle: "right",
      targetHandle: "left",
      type: "dependency",
      data: { lane: dependencyLane },
      markerEnd: { type: MarkerType.ArrowClosed },
    })),
  ];
  const chosen = selected && shown.has(selected) && byUrl.get(selected);
  const associated = chosen
    ? items.filter(
        ({ item }) =>
          (item.observation?.pr?.url || item.observation?.prUrl || "").toLowerCase() === selected,
      )
    : [];
  const parent = chosen ? byUrl.get(parents.get(chosen.url.toLowerCase()) || "") : undefined;
  const children = chosen
    ? entries.filter(
        (entry) =>
          parents.get(entry.url.toLowerCase()) === selected ||
          (entry.dependsOn || []).some((url) => url.toLowerCase() === selected),
      )
    : [];
  const blockers: string[] = [];
  if (chosen) {
    const p = chosen.snapshot || {};
    if (cyclic.has(chosen.url.toLowerCase())) blockers.push("ブランチ関係が循環しています");
    if (chosen.error) blockers.push(chosen.error);
    if (p.state === "OPEN" && parent) {
      blockers.push(
        parent.snapshot?.state === "MERGED"
          ? "マージ後の取り込み先を確認"
          : `PR #${parent.url.split("/").pop()}待ち`,
      );
    }
    if (p.state === "OPEN" && p.merge === "DIRTY") blockers.push("競合の解消待ち");
    if (p.state === "OPEN" && p.ci?.includes("失敗")) {
      blockers.push(p.ciStale ? "CIの再確認待ち" : "CIの修正待ち");
    }
    if (p.state === "OPEN" && p.reviewDecision === "REVIEW_REQUIRED") blockers.push("レビュー待ち");
    if (p.state === "OPEN" && p.merge === "BLOCKED") blockers.push("GitHubのマージ条件を確認");
    if (p.state === "OPEN" && p.merge === "BEHIND") blockers.push("取り込み先の更新待ち");
    if (p.state === "OPEN" && !["CLEAN", "DIRTY", "BLOCKED", "BEHIND"].includes(p.merge || "")) {
      blockers.push("マージ可否を確認");
    }
  }

  return (
    <div className="map" ref={container}>
      <div className="legend">
        {entries.filter((entry) => entry.snapshot?.state === "MERGED").length} / {entries.length}{" "}
        件マージ済み　 Open · Draft · Merged · Closed · 未確認　━━▶ 親子関係　┄┄▶ 作業上の依存
      </div>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={graphNodeTypes}
        edgeTypes={graphEdgeTypes}
        defaultViewport={{ x: 20, y: 20, zoom: 1 }}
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
