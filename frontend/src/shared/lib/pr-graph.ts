import type { PrGraphEntry } from "../api/report.ts";

export function prGraphRelations(entries: PrGraphEntry[]) {
  const byUrl = new Map(entries.map((entry) => [entry.url.toLowerCase(), entry]));
  const parents = new Map<string, string>();
  const cyclic = new Set<string>();
  for (const child of entries) {
    if (!child.branches || child.error || !child.snapshot?.base) continue;
    const matches = entries.filter(
      (parent) =>
        parent !== child &&
        !parent.error &&
        parent.branches &&
        parent.snapshot?.head &&
        parent.branches.headRepository === child.branches?.baseRepository &&
        parent.branches.headName === child.branches?.baseName &&
        parent.snapshot?.head === child.snapshot?.base,
    );
    if (matches.length === 1) parents.set(child.url.toLowerCase(), matches[0].url.toLowerCase());
  }
  for (const entry of entries) {
    const visited = new Set<string>();
    let current: string | undefined = entry.url.toLowerCase();
    while (current && !visited.has(current)) {
      visited.add(current);
      current = parents.get(current);
    }
    if (current) {
      let member = current;
      do {
        cyclic.add(member);
        member = parents.get(member)!;
      } while (member !== current);
    }
  }
  for (const url of cyclic) parents.delete(url);
  const dependencies = entries.flatMap((entry) =>
    (entry.dependsOn || []).flatMap((url) =>
      byUrl.has(url.toLowerCase())
        ? [{ from: url.toLowerCase(), to: entry.url.toLowerCase() }]
        : [],
    ),
  );

  return { byUrl, parents, cyclic, dependencies };
}

export function prGraphView(entries: PrGraphEntry[], visible: PrGraphEntry[]) {
  const relations = prGraphRelations(entries);
  const shown = new Set(visible.map((entry) => entry.url.toLowerCase()));

  return {
    ...relations,
    shown,
    visibleParents: [...relations.parents].filter(
      ([child, parent]) => shown.has(child) && shown.has(parent),
    ),
    visibleDependencies: relations.dependencies.filter(
      ({ from, to }) => shown.has(from) && shown.has(to),
    ),
  };
}

export function prStatus(entry: PrGraphEntry, relations: ReturnType<typeof prGraphRelations>) {
  const p = entry.snapshot;
  const id = entry.url.toLowerCase();
  const state =
    p?.state === "MERGED"
      ? "Merged"
      : p?.state === "CLOSED"
        ? "Closed"
        : p?.state === "OPEN"
          ? p.draft
            ? "Draft"
            : "Open"
          : "未確認";
  const parent = relations.parents.get(id);
  const dependencies = new Set(entry.dependsOn?.map((url) => url.toLowerCase()));
  if (parent) dependencies.add(parent);
  const waiting: string[] = [];
  if (relations.cyclic.has(id)) waiting.push("ブランチ関係が循環しています");
  if (!entry.dependsOn) waiting.push("PRの依存関係は未確認");
  for (const url of dependencies) {
    const prior = relations.byUrl.get(url);
    const name = "PR #" + url.split("/").pop();
    if (!prior || prior.error || prior.stale || !prior.snapshot?.state) {
      waiting.push(name + " 未確認");
    } else if (prior.snapshot.state === "CLOSED") waiting.push(name + " 未マージで終了");
    else if (prior.snapshot.state !== "MERGED") waiting.push(name + "待ち");
    else if (url === parent) waiting.push(name + " マージ後の取り込み先を確認");
  }

  const ci = p?.ciStale ? "unknown" : p?.ciState;
  const review = p?.reviewDecision;
  const blockers: string[] = [];
  if (entry.error) blockers.push(entry.error);
  if (entry.stale) blockers.push("前回確認の情報");
  if (state === "Open" || state === "Draft") {
    if (p?.draft !== false) blockers.push(p?.draft ? "Draft" : "Draft状態未確認");
    if (p?.merge === "DIRTY") blockers.push("競合の解消待ち");
    blockers.push(...waiting);
    if (ci === "failure") blockers.push("CIの修正待ち");
    else if (ci === "pending") blockers.push("CI実行待ち");
    else if (ci !== "success") blockers.push("必須CI未確認");
    if (review === "CHANGES_REQUESTED") blockers.push("変更依頼");
    else if (review === "REVIEW_REQUIRED") blockers.push("レビュー待ち");
    else if (review !== "APPROVED" && review !== null) blockers.push("レビュー未確認");
    if (p?.unresolvedThreads !== 0) {
      blockers.push(p?.unresolvedThreads ? "未解決の指摘" : "指摘未確認");
    }
    if (p?.merge === "BLOCKED") blockers.push("GitHubのマージ条件を確認");
    else if (p?.merge === "BEHIND") blockers.push("取り込み先の更新待ち");
    else if (p?.merge !== "CLEAN" && p?.merge !== "DIRTY") blockers.push("マージ可否を確認");
  }
  const candidate = state === "Open" && blockers.length === 0;

  return {
    state,
    candidate,
    blockers,
    ci,
    review,
    waiting,
    hasDependencies: dependencies.size > 0 || waiting.length > 0,
  };
}
