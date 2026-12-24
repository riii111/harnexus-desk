import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

test("persists drafts, isolates parents, and copies only the selected version", async ({
  page,
  context,
}, testInfo) => {
  const desk = await mkdtemp(join(tmpdir(), "desk-drafts-"));
  const report = JSON.parse(await readFile("../tests/fixtures/common-report/report.json", "utf8"));
  const original = report.tasks[0];
  report.tasks = Array.from({ length: 4 }, (_, index) => {
    const task = structuredClone(original);
    task.identity.taskId = String(index);
    task.identity.parentThreadId = index === 3 ? "other-parent" : "parent";
    task.identity.generation = "generation";
    task.title = `案件 ${index}`;
    task.nextActor = "person";
    task.questions = [
      {
        id: "q",
        recipient: "person",
        kind: "decision",
        text: `質問 ${index}`,
        options: [{ text: "選択" }],
      },
    ];
    task.pullRequests = [
      {
        url: `https://github.com/example/repo/pull/${index + 1}`,
        snapshot: { state: "OPEN", head: "old-head" },
      },
    ];

    return task;
  });
  const input = join(desk, "report.json");

  await writeFile(input, JSON.stringify(report));

  function start() {
    return spawn("../target/debug/harnexus-desk", ["report", "--desk", desk, "--input", input]);
  }

  let server = start();
  let closed = once(server, "close");
  try {
    let address = await Promise.race([
      once(server.stdout, "data").then(([data]) => String(data).trim()),
      closed.then(([code]) => {
        throw new Error(`server exited ${code}`);
      }),
    ]);

    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: new URL(address).origin,
    });
    await page.goto(address);
    await page.getByRole("button", { name: "レビュー", exact: true }).click();
    for (let index = 0; index < 4; index++) {
      await page.getByLabel(`回答: 質問 ${index}`).fill(`回答 ${index}`);
      if (index < 3) await page.getByRole("button", { name: "追加して次へ" }).click();
    }

    await expect
      .poll(async () => (await (await page.request.get(`${address}drafts`)).json()).drafts.length)
      .toBe(4);

    server.kill();
    await closed;
    server = start();
    closed = once(server, "close");
    address = await Promise.race([
      once(server.stdout, "data").then(([data]) => String(data).trim()),
      closed.then(([code]) => {
        throw new Error(`server exited ${code}`);
      }),
    ]);

    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: new URL(address).origin,
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(address);
    await page.getByRole("button", { name: /下書き 4/ }).click();

    await expect(page.getByLabel("下書き一覧")).toContainText("回答 0");

    await page.screenshot({ path: testInfo.outputPath("drafts.png") });

    const groups = page.getByLabel("下書き一覧").locator("section");

    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, "writeText", {
        value: () => Promise.reject(new Error("denied")),
      });
    });
    await groups
      .filter({ hasText: "親: parent ·" })
      .getByRole("button", { name: "3件まとめてコピー" })
      .click();

    await expect(page.getByLabel("コピー用の本文")).toHaveValue(/回答 0/);
    await expect(
      groups.filter({ hasText: "親: parent ·" }).getByRole("button", { name: "3件まとめてコピー" }),
    ).toBeEnabled();

    await page.reload();
    await page.getByRole("button", { name: /下書き 4/ }).click();

    await groups
      .filter({ hasText: "親: parent ·" })
      .getByRole("button", { name: "3件まとめてコピー" })
      .click();

    await expect(page.getByRole("status").filter({ hasText: "コピーしました" })).toBeVisible();

    const copied = await page.evaluate(() => navigator.clipboard.readText());

    expect(copied).toContain("回答 0");
    expect(copied).toContain("回答 2");
    expect(copied).not.toContain("回答 3");
    await expect(
      groups.filter({ hasText: "親: parent ·" }).getByRole("button", { name: "0件まとめてコピー" }),
    ).toBeDisabled();

    await page
      .locator(".draft-card")
      .filter({ hasText: "案件 0" })
      .getByRole("button", { name: "編集", exact: true })
      .click();
    await page.getByLabel("案件 0 の本文").fill("修正した回答");

    await expect(
      groups.filter({ hasText: "親: parent ·" }).getByRole("button", { name: "1件まとめてコピー" }),
    ).toBeEnabled();

    report.tasks[0].questions[0].text = "変更された質問";
    report.tasks[0].pullRequests[0].snapshot.head = "new-head";

    await writeFile(input, JSON.stringify(report));

    await expect(page.getByLabel("下書き一覧")).toContainText("旧版: コミット");

    await groups
      .filter({ hasText: "親: parent ·" })
      .getByRole("button", { name: "1件まとめてコピー" })
      .click();
    const changed = await page.evaluate(() => navigator.clipboard.readText());

    expect(changed).toContain("old-head → new-head");
    expect(changed).toContain("変更された質問");
    expect(changed).not.toContain("回答 1");

    report.tasks = report.tasks.slice(1);

    await writeFile(input, JSON.stringify(report));

    await expect(page.getByLabel("下書き一覧")).toContainText("対象が報告から消えました");
  } finally {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await closed;

    await rm(desk, { recursive: true, force: true });
  }
});
