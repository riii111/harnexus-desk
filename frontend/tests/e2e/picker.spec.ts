import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";

import { test, expect } from "@playwright/test";

test.use({ channel: process.env.BROWSER_CHANNEL, viewport: { width: 1280, height: 860 } });

const base = {
  group: "朝報の改善",
  kind: "implementation",
  status: "OK待ち",
  rank: 1,
  reason: "複数の案件から判断が必要なものを見つけやすくします。",
};
const plan = [
  {
    ...base,
    rank: 3,
    group: "開発環境",
    key: "manual:ci",
    status: "追加候補",
    task: "CIの待ち時間を調べる",
    kind: "research",
  },
  {
    ...base,
    key: "gh:example/desk#14",
    task: "絞り込みを改善する",
    progress: "画面は実装済み。残りはキーボード操作の確認。",
  },
  {
    ...base,
    key: "gh:example/desk#20",
    kind: "research",
    task: "回答が遅れる原因を調べる",
    status: "未割当・追加候補",
  },
  { ...base, key: "manual:yes", rank: 4, status: "承認済み", task: "案内文を整える" },
  {
    ...base,
    key: "manual:wait",
    rank: 5,
    status: "判断待ち",
    task: "配色を決める",
    reason: "</script><script>alert(1)</script>",
  },
  { ...base, key: "manual:next", rank: 6, status: "続行見込み", task: "依存関係の更新を続ける" },
] as const;

test("single-use plan preserves the dispatch selection contract", async ({
  page,
  context,
}, info) => {
  const path = info.outputPath("plan.json");

  await writeFile(path, JSON.stringify(plan));
  const server = spawn("python3", ["../server/picker/dispatch-picker.py", path]);
  const closed = once(server, "close");
  try {
    const url = await Promise.race([
      once(server.stdout, "data").then(([line]) => String(line).trim()),
      closed.then(() => {
        throw Error("picker exited early");
      }),
    ]);
    const errors: string[] = [],
      requests: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => requests.push(request.url()));

    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(url);

    expect((await closed)[0]).toBe(0);

    const all = page.locator(".guide input"),
      group = page.locator("details").first();
    const checked = () =>
      page
        .locator("article input:checked")
        .evaluateAll((nodes) => nodes.map((node) => (node as HTMLInputElement).value));
    const count = page.locator("#count");

    await expect(count).toContainText("今回の選択 0件　承認済み 1件");
    await expect(page.locator("article input")).toHaveCount(3);
    await expect(page.locator("aside")).toContainText("続行見込み");
    await expect(page.getByText("未割当・追加候補")).toHaveCount(0);
    await expect(page.getByText("⭐️おすすめ")).toHaveCount(1);

    await group.locator("summary").click();

    await expect(group.locator("article small[title]")).toHaveText(["P1", "P1", "P3", "P4"]);
    await expect(group).toContainText(plan[1].progress!);
    await expect(group).toContainText(plan[4].reason);

    const link = group.getByRole("link").first();

    await context.route("https://github.com/**", (route) => route.fulfill({ body: "test" }));
    const popup = context.waitForEvent("page");

    await link.click();
    const tab = await popup;

    await expect(tab).toHaveURL("https://github.com/example/desk/issues/14");

    await tab.close();

    expect(await checked()).toEqual([]);

    await group.getByLabel("すべて選択").check();

    await expect(all).toHaveJSProperty("indeterminate", true);
    await expect(group.locator("output")).toHaveText("1 / 2");

    await page.screenshot({ path: info.outputPath("picker-light.png") });
    await group.locator("summary").click();
    await all.click();

    expect(await checked()).toEqual([plan[1].key, plan[0].key]);
    await expect(page.locator("#picked")).toHaveText(plan[1].key + "　" + plan[0].key);

    await group.locator("summary").click();
    await group.getByLabel(plan[2].task).check();

    await expect(count).toContainText("今回の選択 3件");

    await page.getByLabel("配色を切り替える").click();

    await expect(page.locator(".planner")).toHaveAttribute("data-theme", "dark");

    await page.evaluate(() => {
      let copied = "";
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (text: string) => {
            copied = text;
          },
          readText: async () => copied,
        },
      });
    });
    await page.getByRole("button", { name: "「選んだ」をコピー" }).click();

    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("選んだ");

    await page.screenshot({ path: info.outputPath("picker-dark.png") });
    await group.getByLabel("すべて選択").uncheck();

    expect(await checked()).toEqual([plan[0].key]);

    await all.click();
    await all.click();

    expect(await checked()).toEqual([]);
    await expect(page.locator("#picked")).toBeEmpty();
    expect(errors).toEqual([]);
    expect(requests).toEqual([url]);
  } finally {
    server.kill();
  }
});
