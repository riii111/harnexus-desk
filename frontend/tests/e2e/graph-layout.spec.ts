import { spawn } from "node:child_process";
import { once } from "node:events";

import { expect, test } from "@playwright/test";

for (const width of [1440, 600]) {
  test(`independent PRs wrap and remain readable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const server = spawn("python3", ["../tests/fixtures/morning_live_fixture.py"]);
    try {
      const url = await Promise.race([
        once(server.stdout, "data").then(([data]) => String(data).trim()),
        once(server, "close").then(([code]) => {
          throw new Error(`Fixture exited: ${code}`);
        }),
      ]);
      const title = "とても長い日本語のタイトルを繰り返して表示を確かめる".repeat(5);
      const group = "案件A 朝報の表示とレビュー通知の運用改善プロジェクト";
      const entries = Array.from({ length: 15 }, (_, i) => ({
        url: `https://github.com/example/project/pull/${i + 1}`,
        title,
        branches: {
          baseRepository: "example/project",
          headRepository: `example/${"long-name-".repeat(12)}`,
          baseName: "main",
          headName: `branch-${i}`,
        },
        snapshot: {
          state: i < 2 ? "MERGED" : "OPEN",
          ci: "CI結果が長い場合の表示".repeat(5),
          reviewDecision: "REVIEW_REQUIRED",
        },
      }));
      const items = entries.map((entry, i) => ({
        key: `item-${i}`,
        group,
        title: `案件 ${i}`,
        observation: { prUrl: entry.url },
      }));
      let state = {
        items,
        excluded: [],
        refreshing: false,
        prGraph: entries,
        team: [],
        drafts: {},
        consultations: [],
      };

      await page.route("**/state", (route) => route.fulfill({ json: state }));
      await page.goto(url);
      await page.getByRole("button", { name: "PRの関係図" }).click();

      await expect(page.locator(".prnode")).toHaveCount(15);
      await expect(page.locator(".graph-section")).toContainText("2 / 15件マージ済み");
      await expect(page.locator(".graph-section span").first()).toHaveAttribute("title", group);
      await expect(page.locator(".graph-section-name")).toHaveCSS("pointer-events", "auto");
      await expect(page.locator(".graph-section-name")).toHaveCSS("white-space", "nowrap");
      await expect(page.locator(".graph-section-progress")).toHaveCSS("white-space", "nowrap");

      const heading = await page.locator(".graph-section span").last().boundingBox();
      const firstCard = await page.locator(".prnode").first().boundingBox();

      expect(heading!.y + heading!.height).toBeLessThanOrEqual(firstCard!.y);

      const initial = await page.locator(".prnode").evaluateAll((nodes) =>
        nodes.map((node) => {
          const rect = node.getBoundingClientRect();

          return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        }),
      );

      expect(new Set(initial.map((rect) => Math.round(rect.y))).size).toBeGreaterThan(1);
      expect(initial[0].width).toBeGreaterThan(200);

      for (const control of ["zoom in", "zoom out", "全体表示"]) {
        await page.getByRole("button", { name: control }).click();
        const overlap = await page.locator(".prnode").evaluateAll((nodes) =>
          nodes.some((a, i) =>
            nodes.slice(i + 1).some((b) => {
              const x = a.getBoundingClientRect(),
                y = b.getBoundingClientRect();

              return x.left < y.right && y.left < x.right && x.top < y.bottom && y.top < x.bottom;
            }),
          ),
        );

        expect(overlap).toBe(false);
      }

      await expect
        .poll(() =>
          page.locator(".prnode").evaluateAll((nodes) => {
            const pane = document.querySelector(".map .react-flow")!.getBoundingClientRect();

            return nodes.every((node) => {
              const rect = node.getBoundingClientRect();

              return (
                rect.left >= pane.left - 1 &&
                rect.right <= pane.right + 1 &&
                rect.top >= pane.top - 1 &&
                rect.bottom <= pane.bottom + 1
              );
            });
          }),
        )
        .toBe(true);

      await expect(page.locator(".prnode").first()).toHaveAttribute("title", new RegExp(title));

      state = {
        ...state,
        items: items.map((item, i) => (i === 0 ? { ...item, group: "案件B" } : item)),
        prGraph: entries.map((entry, i) =>
          i === 2 ? { ...entry, snapshot: { ...entry.snapshot, state: "MERGED" } } : entry,
        ),
      };

      await expect(page.locator(".graph-section").filter({ hasText: "案件A" })).toContainText(
        "2 / 14件マージ済み",
      );
      await expect(page.locator(".graph-section").filter({ hasText: "案件B" })).toContainText(
        "1 / 1件マージ済み",
      );

      state = {
        ...state,
        prGraph: state.prGraph.map((entry, i) =>
          i === 2 ? { ...entry, dependsOn: [entries[0].url, entries[1].url] } : entry,
        ),
      };

      await expect(page.locator(".react-flow__edge-dependency")).toHaveCount(2);
      await expect(page.locator(".prnode").filter({ hasText: "案件B" })).toHaveCount(1);
      await expect(page.locator(".graph-section").filter({ hasText: "案件A" })).toContainText(
        "2 / 14件マージ済み",
      );

      const middle = await page.locator(".prnode").nth(1).boundingBox();
      const crossesMiddle = await page
        .locator(".react-flow__edge-dependency path.react-flow__edge-path")
        .first()
        .evaluate((element, rect) => {
          const path = element as SVGPathElement;
          const matrix = path.getScreenCTM()!;
          for (let i = 0; i <= 1000; i++) {
            const point = path
              .getPointAtLength((path.getTotalLength() * i) / 1000)
              .matrixTransform(matrix);
            if (
              point.x > rect!.x + 1 &&
              point.x < rect!.x + rect!.width - 1 &&
              point.y > rect!.y + 1 &&
              point.y < rect!.y + rect!.height - 1
            ) {
              return true;
            }
          }

          return false;
        }, middle);

      expect(crossesMiddle).toBe(false);
    } finally {
      server.kill();
    }
  });
}
