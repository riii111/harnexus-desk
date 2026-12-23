import { itemPrUrls, type Item, type PrGraphEntry } from "../../shared/api/report";
import { graphPositions } from "../../shared/lib/graph-layout";

const stepX = 248;
export const stepY = 176;

export function graphLayout(
  entries: PrGraphEntry[],
  items: { item: Item }[],
  parents: [string, string][],
  dependencies: { from: string; to: string }[],
  viewportWidth: number,
  scope: PrGraphEntry[],
) {
  const groups = new Map<string, string[]>();
  for (const { item } of items) {
    if (!item.group) continue;
    for (const source of itemPrUrls(item)) {
      const url = source.toLowerCase();
      const names = groups.get(url) || [];
      if (!names.includes(item.group)) names.push(item.group);
      groups.set(url, names);
    }
  }
  const connected = new Set([
    ...parents.flat(),
    ...dependencies.flatMap(({ from, to }) => [from, to]),
  ]);
  const linked = entries.filter((entry) => connected.has(entry.url.toLowerCase()));
  const links = [...parents, ...dependencies.map(({ from, to }) => [to, from])];
  const linkedPositions = graphPositions(
    linked.map((entry) => ({
      id: entry.url.toLowerCase(),
      parents: links
        .filter(([child]) => child === entry.url.toLowerCase())
        .map(([, parent]) => parent),
    })),
  );
  const positions = new Map<string, [number, number]>();
  let linkedHeight = 0;
  let linkedWidth = 0;
  for (const [id, [x, y]] of linkedPositions) {
    const position: [number, number] = [(x / 277) * stepX, (y / 198) * stepY];
    positions.set(id, position);
    linkedHeight = Math.max(linkedHeight, position[1] + stepY);
    linkedWidth = Math.max(linkedWidth, position[0] + 288);
  }
  const buckets = new Map<string, PrGraphEntry[]>();
  const totals = new Map<string, { merged: number; total: number }>();
  for (const entry of scope) {
    const id = entry.url.toLowerCase();
    const name = groups.get(id)?.join("・") || "所属不明";
    const total = totals.get(name) || { merged: 0, total: 0 };
    total.total++;
    if (entry.snapshot?.state === "MERGED") total.merged++;
    totals.set(name, total);
  }
  for (const entry of entries) {
    const id = entry.url.toLowerCase();
    const name = groups.get(id)?.join("・") || "所属不明";
    if (connected.has(id)) continue;
    const bucket = buckets.get(name) || [];
    bucket.push(entry);
    buckets.set(name, bucket);
  }

  const sections: {
    name: string;
    x: number;
    y: number;
    width: number;
    height: number;
    merged: number;
    total: number;
  }[] = [];
  const available = viewportWidth - 40;
  let nextY = available - linkedWidth >= 264 ? 0 : linkedHeight;
  let nextX = nextY < linkedHeight ? linkedWidth : 0;
  let rowHeight = 0;
  for (const [name, bucket] of buckets) {
    if (nextX && available - nextX < 264) {
      nextY += rowHeight + 16;
      nextX = nextY < linkedHeight ? linkedWidth : 0;
      rowHeight = 0;
    }
    const remaining = available - nextX;
    const pairColumns = Math.floor((remaining - 48) / stepX);
    const maxColumns =
      !rowHeight && buckets.size > 1 && pairColumns >= 2
        ? Math.ceil(pairColumns / 2)
        : Math.max(1, Math.floor((remaining - 16) / stepX));
    const span = Math.min(maxColumns, bucket.length);
    const sectionWidth = span * stepX + 16;
    const height = Math.ceil(bucket.length / span) * 140 + 40;
    sections.push({ name, x: nextX, y: nextY, width: sectionWidth, height, ...totals.get(name)! });
    bucket.forEach((entry, index) =>
      positions.set(entry.url.toLowerCase(), [
        nextX + 16 + (index % span) * stepX,
        nextY + 40 + Math.floor(index / span) * 140,
      ]),
    );
    rowHeight = Math.max(rowHeight, height);
    nextX += sectionWidth + 16;
  }

  return { groups, positions, sections, connected, totals };
}
