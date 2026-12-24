import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

test("review prioritizes dependent questions and navigates only the search results", async ({
  page,
}, testInfo) => {
  const desk = await mkdtemp(join(tmpdir(), "desk-review-"));
  const report = JSON.parse(await readFile("../tests/fixtures/common-report/report.json", "utf8"));
  const original = report.tasks[0];
  const url = (number: number) => `https://github.com/example/repo/pull/${number}`;
  report.tasks = Array.from({ length: 10 }, (_, index) => {
    const task = structuredClone(original);
    const number = 142 + index;
    task.identity.taskId = String(number);
    task.title = `案件 ${number}`;
    task.nextActor = index < 3 ? "person" : "worker";
    task.questions =
      index < 3
        ? [
            {
              id: `q${number}`,
              recipient: "person",
              kind: "decision",
              text: `質問 ${number}`,
              options: [{ text: "選択肢", recommended: true, reason: "理由" }],
            },
          ]
        : [];
    task.pullRequests = [
      {
        url: url(number),
        title: task.title,
        dependsOn: index === 3 || index === 4 ? [url(142)] : [],
        snapshot: { state: index >= 6 ? "MERGED" : "OPEN", ci: index === 5 ? "CI失敗" : "CI成功" },
      },
    ];

    return task;
  });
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
      closed.then(([code]) => {
        throw new Error(`server exited ${code}`);
      }),
    ]);
    const posts: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST") posts.push(request.url());
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(address);
    await page.getByRole("button", { name: "レビュー", exact: true }).click();
    const list = page.getByLabel("PR一覧");
    const detail = page.getByLabel("レビュー詳細");

    await expect(list.locator(".review-row").first()).toContainText("#142");
    await expect(detail).toContainText("質問 142");
    await expect(detail).toContainText("#145");
    await expect(detail).toContainText("#146");
    await expect(list.getByText("進行中　3")).toBeVisible();
    await expect(list.getByText("完了　4")).toBeVisible();
    await expect(detail).toContainText("1 / 3");
    await expect(page.locator("footer")).toHaveCount(0);
    await expect(list.locator(".review-row").first()).toContainText("判断待ち");
    await expect(list.locator(".review-row").first().getByLabel("未読")).toBeVisible();

    await page.screenshot({ path: testInfo.outputPath("review.png") });

    await page.keyboard.press("j");

    await expect(detail).toContainText("質問 143");

    await page.getByRole("button", { name: "次の未読" }).click();

    await expect(detail).toContainText("質問 144");

    await page.keyboard.press("j");

    await expect(detail).toContainText("質問 142");

    await page.getByRole("button", { name: /確認待ちのPR/ }).click();

    await expect(detail).toContainText("質問 142");

    await page.keyboard.press("j");

    await detail.getByRole("button", { name: "保留して次へ" }).click();

    await expect(detail).toContainText("質問 144");

    await page.keyboard.press("/");
    await page.getByLabel("検索").fill("案件 14");
    await page.getByLabel("検索").blur();
    await page.keyboard.press("j");

    await expect(detail).toContainText("案件 145");

    await page.keyboard.press("k");

    await expect(detail).toContainText("質問 144");

    await page.keyboard.press("j");

    await expect(detail).toContainText("案件 145");

    await page.keyboard.press("/");
    await page.getByLabel("検索").fill("案件 143");

    await expect(detail).toContainText("質問 143");

    await page.keyboard.press("j");

    await expect(page.getByLabel("検索")).toHaveValue("案件 143j");

    await page.getByLabel("検索").fill("案件 143");
    await page.getByLabel("検索").blur();
    await page.keyboard.press("j");

    await expect(detail).toContainText("質問 143");

    report.tasks[0].pullRequests.push(structuredClone(report.tasks[1].pullRequests[0]));

    await writeFile(input, JSON.stringify(report));
    await page.reload();
    await page.getByRole("button", { name: "レビュー", exact: true }).click();
    await page.getByLabel("検索").fill("#143");

    await expect(list.locator(".review-row")).toHaveCount(1);
    await expect(list.locator(".review-row").first()).toContainText("#143");

    await page.getByLabel("検索").blur();
    await page.keyboard.press("j");

    await expect(detail.getByRole("link", { name: /#143/ }).first()).toBeVisible();

    await page.evaluate(() => {
      window.open = (url) => {
        sessionStorage.setItem("opened-diff", String(url));

        return null;
      };
    });
    await page.keyboard.press("d");

    await expect
      .poll(() => page.evaluate(() => sessionStorage.getItem("opened-diff")))
      .toBe(url(143));
    expect(posts).toEqual([]);
  } finally {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await closed;

    await rm(desk, { recursive: true, force: true });
  }
});

test("keeps the displayed version through updates, failure and recovery", async ({ page }) => {
  const desk = await mkdtemp(join(tmpdir(), "desk-sync-"));
  const report = JSON.parse(await readFile("../tests/fixtures/common-report/report.json", "utf8"));
  const task = report.tasks[0];
  task.nextActor = "person";
  task.questions = [{ id: "q", recipient: "person", kind: "decision", text: "最初の質問" }];
  task.pullRequests = [
    {
      url: "https://github.com/example/repo/pull/145",
      title: "対象",
      snapshot: { state: "OPEN", head: "first" },
    },
  ];
  task.observations = [
    {
      url: task.pullRequests[0].url,
      fixedChecks: { observedAt: "2026-12-24T01:00:00Z", data: { status: "success" } },
    },
  ];
  const other = structuredClone(task);
  other.identity.taskId = "other";
  other.title = "別の対象";
  other.questions[0].text = "最初の質問 別";
  other.pullRequests[0].url = "https://github.com/example/repo/pull/146";
  other.observations = [];
  report.tasks.push(other);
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
      closed.then(([code]) => {
        throw new Error(`server exited ${code}`);
      }),
    ]);

    await page.goto(address);
    await page.getByRole("button", { name: "レビュー", exact: true }).click();
    const detail = page.getByLabel("レビュー詳細");

    await expect(detail).toContainText("最初の質問");
    await expect(page.getByText("ファイル入力")).toBeVisible();

    task.updatedAt = "2026-12-24T02:00:00Z";
    task.observations[0].fixedChecks.observedAt = "2026-12-24T02:00:00Z";
    const timestampResponse = page.waitForResponse(async (response) => {
      if (!response.url().endsWith("/state") || !response.ok()) return false;
      const value = await response.json();

      return value.commonReport.tasks[0].updatedAt === task.updatedAt;
    });

    await writeFile(input, JSON.stringify(report));
    await timestampResponse;

    await expect(detail.locator("time")).toHaveAttribute("datetime", task.updatedAt);
    await expect(detail.getByText(/更新があります/)).toHaveCount(0);

    await detail.getByRole("button", { name: "確認して次へ" }).click();
    await page.getByLabel("PR一覧").getByRole("button", { name: /#145/ }).click();

    task.observations[0].fixedChecks.data.status = "failure";

    await writeFile(input, JSON.stringify(report));

    await expect(detail.getByText(/更新があります/)).toBeVisible();

    await detail.getByRole("button", { name: "変更を見る" }).click();

    await expect(detail.getByRole("button", { name: "確認して次へ" })).toBeEnabled();

    await page.getByLabel("検索").fill("最初の質問");

    task.questions[0].text = "２回目の質問";
    task.pullRequests[0].snapshot.head = "second";

    await writeFile(input, JSON.stringify(report));

    await expect(detail.getByText(/更新があります/)).toBeVisible();
    await expect(detail).toContainText("#145");
    await expect(detail).toContainText("最初の質問");

    await page.getByLabel("検索").fill("");

    task.questions[0].text = "最新の質問";
    task.pullRequests[0].snapshot.head = "third";

    await writeFile(input, JSON.stringify(report));

    await expect(page.getByLabel("PR一覧")).toContainText("最新の質問");
    await expect(detail).toContainText("最初の質問");
    await expect(detail.getByText(/更新があります/)).toHaveCount(1);

    await expect(detail.getByRole("button", { name: "確認して次へ" })).toBeDisabled();

    await detail.getByRole("button", { name: "変更を見る" }).click();

    await expect(detail).toContainText("最新の質問");

    await writeFile(input, "{");

    await expect(page.getByRole("alert").filter({ hasText: "再試行中" })).toContainText("前回取得");
    await expect(detail).toContainText("最新の質問");

    await writeFile(input, JSON.stringify(report));

    await expect(page.getByRole("alert").filter({ hasText: "再試行中" })).toHaveCount(0);
  } finally {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await closed;

    await rm(desk, { recursive: true, force: true });
  }
});

test("compares the last confirmed PR version after two updates without reading its sibling", async ({
  page,
}) => {
  const desk = await mkdtemp(join(tmpdir(), "desk-baseline-"));
  const report = JSON.parse(await readFile("../tests/fixtures/common-report/report.json", "utf8"));
  const task = report.tasks[0];
  const url = (n: number) => `https://github.com/example/repo/pull/${n}`;
  const head = (n: string) => n.repeat(40);
  task.pullRequests = [145, 146].map((n) => ({
    url: url(n),
    title: `PR ${n}`,
    snapshot: { state: "OPEN", head: head("a"), ci: "CI失敗" },
  }));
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

    await page.goto(address);
    await page.getByRole("button", { name: "レビュー", exact: true }).click();
    const list = page.getByLabel("PR一覧");
    const detail = page.getByLabel("レビュー詳細");

    await expect(detail.getByText("前回の確認からの変化")).toHaveCount(0);

    await detail.getByRole("button", { name: "確認して次へ", exact: true }).click();

    await expect(
      list.locator(".review-row").filter({ hasText: "#145" }).getByLabel("未読"),
    ).toHaveCount(0);
    await expect(
      list.locator(".review-row").filter({ hasText: "#146" }).getByLabel("未読"),
    ).toBeVisible();

    await page.reload();
    await page.getByRole("button", { name: "レビュー", exact: true }).click();

    await expect(detail.getByText("前回の確認からの変化")).toHaveCount(0);
    await expect(
      list.locator(".review-row").filter({ hasText: "#145" }).getByLabel("未読"),
    ).toHaveCount(0);

    task.pullRequests[0].snapshot.head = head("b");

    await writeFile(input, JSON.stringify(report));

    await expect(detail.getByText(/更新があります/)).toBeVisible();

    task.pullRequests[0].snapshot.head = head("c");
    task.pullRequests[0].snapshot.ci = "CI成功";

    const latestResponse = page.waitForResponse(async (response) => {
      if (!response.url().endsWith("/state") || !response.ok()) return false;

      return (
        (await response.json()).commonReport.tasks[0].pullRequests[0].snapshot.head === head("c")
      );
    });

    await writeFile(input, JSON.stringify(report));
    await latestResponse;
    const notice = detail.locator(".update-notice");

    await expect(notice).toContainText("コミットを変更・CI成功");
    await expect(notice).not.toContainText("aaaaaaa");
    await expect(notice).not.toContainText("ccccccc");

    await detail.getByRole("button", { name: "変更を見る" }).click();

    await expect(detail).toContainText(`aaaaaaa → ccccccc`);
    await expect(detail).toContainText("CI失敗 → CI成功");
    await expect(detail.getByRole("link", { name: "前回からの差分を見る" })).toHaveAttribute(
      "href",
      `https://github.com/example/repo/compare/${head("a")}..${head("c")}`,
    );

    await page.reload();
    await page.getByRole("button", { name: "レビュー", exact: true }).click();

    await expect(detail).toContainText(`aaaaaaa → ccccccc`);
    await expect(
      list.locator(".review-row").filter({ hasText: "#146" }).getByLabel("未読"),
    ).toBeVisible();
  } finally {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await closed;

    await rm(desk, { recursive: true, force: true });
  }
});

test("shows question updates and draft indicators for a consultation without a PR", async ({
  page,
}) => {
  const desk = await mkdtemp(join(tmpdir(), "desk-consultation-"));
  const report = JSON.parse(await readFile("../tests/fixtures/common-report/report.json", "utf8"));
  const task = report.tasks[0];
  report.tasks = [task];
  task.pullRequests = [];
  task.questions = [{ id: "q", recipient: "person", kind: "decision", text: "旧質問" }];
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

    await page.goto(address);
    await page.getByRole("button", { name: "レビュー", exact: true }).click();
    await page.getByLabel("追加指摘").fill("確認事項");

    await expect(page.getByLabel("PR一覧").getByText("下書き", { exact: true })).toBeVisible();

    task.questions[0].text = "新質問";

    await writeFile(input, JSON.stringify(report));

    await expect(page.getByLabel("レビュー詳細").locator(".update-notice")).toContainText(
      "質問を変更",
    );

    await page.getByRole("button", { name: "変更を見る" }).click();

    await expect(page.getByLabel("レビュー詳細")).toContainText("新質問");

    await page.getByRole("button", { name: "確認して次へ" }).click();

    await expect(page.getByLabel("PR一覧").getByLabel("未読")).toHaveCount(0);
  } finally {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await closed;

    await rm(desk, { recursive: true, force: true });
  }
});
