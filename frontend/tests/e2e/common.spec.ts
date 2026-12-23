import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

test("manual report shows questions and multiple PRs without sending", async ({ page }) => {
  const desk = await mkdtemp(join(tmpdir(), "desk-common-"));
  const server = spawn("../target/debug/harnexus-desk", [
    "report",
    "--desk",
    desk,
    "--input",
    "../tests/fixtures/common-report/report.json",
  ]);
  try {
    const url = await Promise.race([
      once(server.stdout, "data").then(([data]) => String(data).trim()),
      once(server, "close").then(([code]) => {
        throw new Error(`server exited ${code}`);
      }),
    ]);
    const posts: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST") {
        posts.push(new URL(request.url()).pathname.split("/").at(-1) || "");
      }
    });

    await page.goto(url);
    const card = page.getByRole("button", { name: "依存関係の調査の詳細を開く" });

    await expect(card).toContainText("判断待ち");
    await expect(card.getByLabel("未読")).toBeVisible();

    await card.click();
    const detail = page.locator("#detail");

    await expect(detail).toContainText("どの方法を使う？");
    await expect(detail).toContainText("方法A");
    await expect(detail).toContainText("example-parent");
    await expect(detail.getByRole("link", { name: /PR #/ })).toHaveCount(3);
    await expect(detail.getByRole("button", { name: "担当に回答する" })).toHaveCount(0);

    await detail.getByRole("button", { name: "既読にする" }).click();

    await expect(card.getByLabel("未読")).toHaveCount(0);

    await page.reload();

    await expect(card.getByLabel("未読")).toHaveCount(0);

    await page.getByRole("button", { name: "PRの関係図" }).click();

    await expect(page.getByText("親PR")).toBeVisible();
    await expect(page.getByText("子PR")).toBeVisible();
    expect(posts).toEqual(["mark-read"]);
  } finally {
    server.kill();

    await once(server, "close");
    await rm(desk, { recursive: true, force: true });
  }
});
