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
    let releaseDrafts = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseDrafts = resolve;
    });

    await page.route("**/drafts", async (route) => {
      await gate;

      await route.continue();
    });
    await page.goto(address);
    await page.getByRole("button", { name: "レビュー", exact: true }).click();

    await expect(page.getByRole("radio", { name: "選択" })).toBeDisabled();

    releaseDrafts();

    await expect(page.getByRole("radio", { name: "選択" })).toBeEnabled();

    await page.unroute("**/drafts");
    let failOnce = true;

    await page.route("**/draft", async (route) => {
      if (failOnce) {
        failOnce = false;

        await route.fulfill({ status: 503 });
      } else {
        await route.continue();
      }
    });
    await page.getByLabel("回答: 質問 0").fill("保存失敗");

    await expect(page.getByRole("alert").filter({ hasText: "未保存の変更" })).toBeVisible();

    await page.getByRole("button", { name: "再試行" }).click();

    await expect(page.getByRole("alert").filter({ hasText: "未保存の変更" })).toHaveCount(0);

    for (let index = 0; index < 4; index++) {
      await page.getByLabel(`回答: 質問 ${index}`).fill(`回答 ${index}`);
      if (index < 3) await page.getByRole("button", { name: "確認して次へ" }).click();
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
    await expect(page.getByRole("status").filter({ hasText: "コピーしました" })).toHaveCount(0, {
      timeout: 5000,
    });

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

    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toContain("old-head → new-head");

    const changed = await page.evaluate(() => navigator.clipboard.readText());

    expect(changed).toContain("old-head → new-head");
    expect(changed).toContain("変更された質問");
    expect(changed).not.toContain("回答 1");

    await page.getByLabel("案件 0 の本文").fill("");
    await page.getByRole("button", { name: "確認に戻る" }).click();
    await page.getByLabel("レビュー詳細").getByRole("button", { name: "変更を見る" }).click();
    await page.getByLabel("回答: 変更された質問").fill("新版への回答");

    await expect
      .poll(async () => {
        const result = await (await page.request.get(`${address}drafts`)).json();

        return result.drafts.find((draft: { text: string }) => draft.text === "新版への回答")?.head;
      })
      .toBe("new-head");

    await page.getByRole("button", { name: /下書き 4/ }).click();

    report.tasks = report.tasks.slice(1);

    await writeFile(input, JSON.stringify(report));

    await expect(page.getByLabel("下書き一覧")).toContainText("対象が報告から消えました");

    await page
      .locator(".draft-card")
      .filter({ hasText: "案件 0" })
      .getByRole("button", { name: "編集", exact: true })
      .click();
    const orphan = page.getByLabel("案件 0 の本文");

    await orphan.fill("");

    await expect(orphan).toBeVisible();

    await orphan.fill("報告外で書き直した回答");
    await groups
      .filter({ hasText: "親: parent ·" })
      .getByRole("button", { name: "1件まとめてコピー" })
      .click();

    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toContain("報告外で書き直した回答");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
      "確認したコミット: new-head",
    );
  } finally {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await closed;

    await rm(desk, { recursive: true, force: true });
  }
});

test("keeps a choice and supplementary text across changes, reload, and copy", async ({
  page,
  context,
}) => {
  const desk = await mkdtemp(join(tmpdir(), "desk-choice-"));
  const report = JSON.parse(await readFile("../tests/fixtures/common-report/report.json", "utf8"));
  const task = report.tasks[0];
  report.tasks = [task];
  task.questions = [
    {
      id: "choice",
      recipient: "person",
      kind: "decision",
      text: "方針",
      reason: "背景",
      options: [
        { text: "第一案", reason: "理由一", recommended: true },
        { text: "第二案", reason: "理由二" },
      ],
    },
    { id: "free", recipient: "person", kind: "decision", text: "自由回答" },
  ];
  task.pullRequests = [
    { url: "https://github.com/example/repo/pull/1", snapshot: { state: "OPEN", head: "old" } },
  ];
  const input = join(desk, "report.json");

  await writeFile(input, JSON.stringify(report));
  const server = spawn("../target/debug/harnexus-desk", [
    "report",
    "--desk",
    desk,
    "--input",
    input,
  ]);
  const closed = once(server, "close");
  try {
    const address = await Promise.race([
      once(server.stdout, "data").then(([data]) => String(data).trim()),
      closed.then(() => {
        throw new Error("server exited");
      }),
    ]);

    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: new URL(address).origin,
    });
    await page.goto(address);
    await page.getByRole("button", { name: "レビュー", exact: true }).click();
    const first = page.getByRole("radio", { name: /第一案/ });
    const second = page.getByRole("radio", { name: /第二案/ });

    await expect(first).not.toBeChecked();

    await first.check();
    await page.getByRole("button", { name: /下書き 1/ }).click();
    await page.getByRole("button", { name: "1件まとめてコピー" }).click();

    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toContain("選択: 第一案");

    await page.getByRole("button", { name: "確認に戻る" }).click();
    await page.getByLabel("回答: 方針").fill("補足です");
    await page.getByLabel("回答: 自由回答").fill("別の回答");
    await second.check();

    await expect(page.getByLabel("回答: 方針")).toHaveValue("補足です");
    await expect
      .poll(
        async () =>
          (await (await page.request.get(`${address}drafts`)).json()).drafts[0]?.selection,
      )
      .toBe("第二案");

    await page.reload();
    await page.getByRole("button", { name: "レビュー", exact: true }).click();

    await expect(second).toBeChecked();
    await expect(page.getByLabel("回答: 方針")).toHaveValue("補足です");

    await page.getByLabel("回答: 方針").fill("");
    await page.getByRole("button", { name: /下書き 2/ }).click();
    await page.getByRole("button", { name: "2件まとめてコピー" }).click();

    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toContain("別の回答");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("選択: 第二案");

    await page.getByRole("button", { name: "確認に戻る" }).click();
    await page.getByLabel("回答: 方針").fill("補足です");
    await page.getByRole("button", { name: /下書き 2/ }).click();
    await page.getByRole("button", { name: "1件まとめてコピー" }).click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());

    expect(copied).toContain("選択: 第二案");
    expect(copied.match(/第二案/g)).toHaveLength(1);
    expect(copied.match(/補足です/g)).toHaveLength(1);

    await page.getByRole("button", { name: "確認に戻る" }).click();
    task.questions[0].text = "新版の方針";
    task.questions[0].options = [{ text: "新版の案", reason: "長い選択肢の理由".repeat(100) }];

    await writeFile(input, JSON.stringify(report));
    const notice = page.getByLabel("レビュー詳細").locator(".update-notice");

    await expect(notice).toContainText("質問を変更");
    await expect(notice).not.toContainText("長い選択肢の理由");
    expect((await notice.boundingBox())?.height).toBeLessThan(80);

    await page.getByRole("button", { name: "変更を見る" }).click();

    await expect(page.getByText("旧版: 質問を変更")).toBeVisible();
    await expect(page.getByText(/質問が変更されました:/)).toBeHidden();
    await expect(page.getByRole("radio", { name: /新版の案/ })).toHaveCount(0);
    await expect(second).toBeChecked();

    await page.getByRole("button", { name: "旧版の下書きを削除して新版で回答" }).click();
    await page.getByRole("radio", { name: /新版の案/ }).check();
    task.questions[0].options = [];

    await writeFile(input, JSON.stringify(report));
    await page.getByRole("button", { name: "変更を見る" }).click();

    await expect(page.getByRole("radio", { name: /新版の案/ })).toBeChecked();
  } finally {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await closed;

    await rm(desk, { recursive: true, force: true });
  }
});
