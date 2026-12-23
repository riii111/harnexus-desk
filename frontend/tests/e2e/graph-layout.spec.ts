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

      await expect(page.locator(".prnode")).toHaveCount(13);

      await page.getByLabel("Merged・Closedを表示").check();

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

      await expect(page.locator(".prnode").first()).toHaveAccessibleName(new RegExp(title));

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

test("six projects wrap at actual size and hidden dependencies still gate candidates", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = spawn("python3", ["../tests/fixtures/morning_live_fixture.py"]);
  try {
    const [data] = await once(server.stdout, "data");
    const entries = Array.from({ length: 15 }, (_, i) => ({
      url: `https://github.com/example/desk/pull/${100 + i}`,
      title: [
        "朝報の検索条件を保存",
        "担当者別に通知をまとめる",
        "CSV出力で文字化けを修正",
        "レビュー依頼の再送",
        "タイムラインの読み込みを高速化",
      ][i % 5],
      snapshot: {
        state: "OPEN",
        draft: i % 5 === 1,
        merge: "CLEAN",
        ciState: i % 5 === 2 ? "pending" : "success",
        ci: i % 5 === 2 ? "必須CI実行中" : "必須CI通過",
        reviewDecision: i % 5 === 3 ? "REVIEW_REQUIRED" : "APPROVED",
        unresolvedThreads: 0,
      },
      dependsOn: [] as string[],
    }));
    const items = entries.map((entry, i) => ({
      key: String(i),
      group: ["朝報", "通知", "データ連携", "レビュー", "進捗管理", "運用改善"][
        Math.floor(i / 2.5)
      ],
      title: entry.title,
      observation: { prUrl: entry.url },
    }));

    await page.route("**/state", (route) =>
      route.fulfill({
        json: {
          items,
          prGraph: entries,
          excluded: [],
          refreshing: false,
          team: [],
          drafts: {},
          consultations: [],
        },
      }),
    );
    await page.goto(String(data).trim());
    await page.getByRole("button", { name: "PRの関係図" }).click();
    const sections = page.locator(".graph-section");

    await expect(sections).toHaveCount(6);
    await expect
      .poll(() =>
        sections.evaluateAll(
          (nodes) => new Set(nodes.map((node) => node.getBoundingClientRect().x)).size,
        ),
      )
      .toBeGreaterThan(1);
    await expect(page.locator(".prnode")).toHaveCount(15);
    expect((await page.locator(".prnode").first().boundingBox())!.width).toBeGreaterThan(220);
    await expect(page.locator(".legend")).not.toContainText("依存");

    await page.screenshot({ path: testInfo.outputPath("six-projects.png") });
    const child = page.locator(".prnode").filter({ hasText: "#104" });

    await page.keyboard.press("Tab");
    await child.focus();

    await expect(page.locator(".pr-hint")).toContainText("必須CI通過");

    await page.mouse.move(750, 450);
    await page.mouse.wheel(0, 100);

    await expect(page.locator(".pr-hint")).toHaveCount(0);

    await page.mouse.wheel(0, -100);
    await child.evaluate((node) => (node as HTMLElement).blur());
    entries[4].dependsOn = [entries[0].url];

    await expect(child).toContainText("PR #100待ち");
    await expect(page.locator(".legend")).toContainText("作業上の依存");

    await page.screenshot({ path: testInfo.outputPath("dependencies.png") });
    entries[0].snapshot.state = "CLOSED";

    await expect(child).toContainText("未マージで終了");
    await expect(page.locator(".prnode")).toHaveCount(14);
    await expect(page.locator(".legend")).not.toContainText("作業上の依存");

    entries[0].snapshot.state = "MERGED";

    await expect(child).toContainText("マージ候補");
    await expect(page.locator(".legend")).toContainText("1 / 15");
  } finally {
    server.kill();
  }
});
