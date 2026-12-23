import { itemPrUrls, type Item, type PrGraphEntry } from "../../shared/api/report";
import { graphPositions } from "../../shared/lib/graph-layout";

const width = 232;
const stepX = 280;
const stepY = 250;

export function graphLayout(
  entries: PrGraphEntry[],
  items: { item: Item }[],
  parents: [string, string][],
  dependencies: { from: string; to: string }[],
  viewportWidth: number,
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
  const linkedPositions = graphPositions(
    linked.map((entry) => ({
      id: entry.url.toLowerCase(),
      parents: parents
        .filter(([child]) => child === entry.url.toLowerCase())
        .map(([, parent]) => parent),
    })),
  );
  const positions = new Map<string, [number, number]>();
  let nextY = 0;
  for (const [id, [x, y]] of linkedPositions) {
    const position: [number, number] = [(x / 277) * stepX, (y / 198) * stepY];
    positions.set(id, position);
    nextY = Math.max(nextY, position[1] + stepY + 40);
  }
  const buckets = new Map<string, PrGraphEntry[]>();
  const totals = new Map<string, { merged: number; total: number }>();
  for (const entry of entries) {
    const id = entry.url.toLowerCase();
    const name = groups.get(id)?.join("・") || "所属不明";
    const total = totals.get(name) || { merged: 0, total: 0 };
    total.total++;
    if (entry.snapshot?.state === "MERGED") total.merged++;
    totals.set(name, total);
    if (connected.has(id)) continue;
    const bucket = buckets.get(name) || [];
    bucket.push(entry);
    buckets.set(name, bucket);
  }
  const columns = Math.max(1, Math.floor((viewportWidth - 40) / stepX));
  const sections: {
    name: string;
    x: number;
    y: number;
    width: number;
    height: number;
    merged: number;
    total: number;
  }[] = [];
  for (const [name, bucket] of buckets) {
    const rows = Math.ceil(bucket.length / columns);
    const sectionWidth = Math.min(columns, bucket.length) * stepX - (stepX - width) + 32;
    const height = rows * stepY + 40;
    sections.push({ name, x: 0, y: nextY, width: sectionWidth, height, ...totals.get(name)! });
    bucket.forEach((entry, index) =>
      positions.set(entry.url.toLowerCase(), [
        16 + (index % columns) * stepX,
        nextY + 40 + Math.floor(index / columns) * stepY,
      ]),
    );
    nextY += height + 24;
  }

  return { groups, positions, sections, connected, totals };
}
