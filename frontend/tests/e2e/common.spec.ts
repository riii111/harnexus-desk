import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

test("explicit parent report shows multiple tasks from a stopped generation", async ({ page }) => {
  const desk = await mkdtemp(join(tmpdir(), "desk-stopped-report-"));
  const report = JSON.parse(await readFile("../tests/fixtures/common-report/report.json", "utf8"));
  report.tasks[0].identity = {
    parentThreadId: "parent",
    generation: "stopped",
    taskId: "org/repo#7",
  };
  report.tasks[0].title = "Issueの作業";
  report.tasks[0].coverage = { claims: "reported", questions: "reported" };
  const manual = structuredClone(report.tasks[0]);
  manual.identity.taskId = "manual:research";
  manual.title = "手動の調査";
  manual.progress = "停止前の報告";
  report.tasks.push(manual);
  report.coverage = { parentTasks: "complete" };
  const source = join(desk, "report.json");
  const stub = join(desk, "harnexus-crew");

  await writeFile(source, JSON.stringify(report));
  await writeFile(
    stub,
    `#!${process.execPath}\nconst fs = require('node:fs');\nif (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(['reports', '--parent', 'parent', '--generation', 'stopped'])) process.exit(1);\nprocess.stdout.write(fs.readFileSync(${JSON.stringify(source)}));\n`,
  );
  await chmod(stub, 0o700);
  const server = spawn(
    "../target/debug/harnexus-desk",
    ["report", "--desk", desk, "--parent", "parent", "--generation", "stopped"],
    { env: { ...process.env, PATH: `${desk}:${process.env.PATH}` } },
  );
  const closed = once(server, "close");
  try {
    const url = await Promise.race([
      once(server.stdout, "data").then(([data]) => String(data).trim()),
      closed.then(([code]) => {
        throw new Error(`server exited ${code}`);
      }),
    ]);

    await page.goto(url);

    await expect(page.getByRole("button", { name: "Issueの作業の詳細を開く" })).toBeVisible();

    await page.getByRole("button", { name: "手動の調査の詳細を開く" }).click();

    await expect(page.locator("#detail")).toContainText("停止前の報告");
  } finally {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await closed;

    await rm(desk, { recursive: true, force: true });
  }
});

test("manual report shows questions and multiple PRs without sending", async ({ page }) => {
  const desk = await mkdtemp(join(tmpdir(), "desk-common-"));
  const report = JSON.parse(await readFile("../tests/fixtures/common-report/report.json", "utf8"));
  report.tasks[0].identity.parentThreadId = "01a2a575-9827-79e0-8e20-2ad4f7e182e0";
  report.tasks[0].coverage = {
    parentTasks: "unknown",
    claims: "reported",
    questions: "reported",
    pullRequests: "incomplete",
  };
  report.tasks[0].completion.target = "unknown";
  report.tasks[0].updatedAt = "2026-01-02T00:00:00Z";
  const other = structuredClone(report.tasks[0]);
  other.identity.taskId = "other";
  other.title = "確認済みの調査";
  other.updatedAt = "2026-01-03T00:00:00Z";
  other.completion.target = "merge";
  other.completion.verified = true;
  other.completion.reason = "対象版のマージを確認";
  other.completion.evidence = [
    {
      url: "https://github.com/example/one/pull/1",
      observation: { pr: { head: "abc123", state: "MERGED" } },
    },
  ];
  report.tasks.push(other);
  const unknownTime = structuredClone(report.tasks[0]);
  unknownTime.identity.parentThreadId = "example-parent";
  unknownTime.identity.taskId = "unknown-time";
  unknownTime.title = "時刻不明の調査";
  unknownTime.updatedAt = null;
  unknownTime.completion.target = "research";
  unknownTime.completion.reason = "親の評価がありません";
  unknownTime.completion.evidence = {
    result: { conclusion: "<img src=x onerror=alert(1)>", evidence: ["比較した"] },
    assessment: null,
    ...JSON.parse('{"__proto__":"prototype evidence","constructor":"constructor evidence"}'),
  };
  unknownTime.researchResult = unknownTime.completion.evidence.result;
  unknownTime.coverage = {
    parentTasks: "unknown",
    claims: "unavailable",
    questions: "unavailable",
    pullRequests: "incomplete",
  };
  report.tasks.push(unknownTime);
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
    const url = await Promise.race([
      once(server.stdout, "data").then(([data]) => String(data).trim()),
      closed.then(([code]) => {
        throw new Error(`server exited ${code}`);
      }),
    ]);
    const posts: string[] = [];
    let stateRequests = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.endsWith("/state")) stateRequests++;
      if (request.method() === "POST") {
        posts.push(new URL(request.url()).pathname.split("/").at(-1) || "");
      }
    });

    await page.goto(url);
    const card = page.getByRole("button", { name: "依存関係の調査の詳細を開く" });

    await expect(page.locator(".lane h2")).toHaveText([
      /^要対応/,
      /^進行中/,
      /^マージ可能/,
      /^完了/,
    ]);
    await expect(card).toContainText("判断待ち");
    await expect(card.getByLabel("未読")).toBeVisible();
    await expect(page.locator("footer")).toContainText("申告・質問の情報不足 1 件");

    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const beforeHidden = stateRequests;

    await page.waitForTimeout(2200);

    expect(stateRequests).toBe(beforeHidden);

    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await expect.poll(() => stateRequests).toBeGreaterThan(beforeHidden);

    await card.click();
    const detail = page.locator("#detail");

    await expect(detail).toContainText("どの方法を使う？");
    await expect(detail).toContainText("方法A");
    await expect(detail).toContainText("次の担当: 本人");
    await expect(detail).toContainText("回答は親のチャット");
    await expect(detail.getByRole("link", { name: "Codexの親チャットを開く" })).toHaveAttribute(
      "href",
      "codex://threads/01a2a575-9827-79e0-8e20-2ad4f7e182e0",
    );
    await expect(detail).toContainText("照合結果: 未確認");
    await expect(detail).toContainText("到達目標: 目標不明");
    await expect(detail.locator("time")).toHaveAttribute("datetime", "2026-01-02T00:00:00Z");

    const links = detail.getByRole("link", { name: /PR #/ });

    await expect(links).toHaveCount(2);
    expect(
      await links.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("href"))),
    ).toEqual(["https://github.com/example/one/pull/1", "https://github.com/example/two/pull/2"]);
    await expect(detail.getByRole("button", { name: "担当に回答する" })).toHaveCount(0);

    await detail.getByRole("button", { name: "既読にする" }).click();

    await expect(card.getByLabel("未読")).toHaveCount(0);

    await page.reload();

    await expect(card).toBeVisible();
    await expect(card.getByLabel("未読")).toHaveCount(0);

    const unknownCard = page.getByRole("button", { name: "時刻不明の調査の詳細を開く" });

    await expect(unknownCard.getByLabel("未読")).toBeVisible();

    await unknownCard.click();

    await expect(detail).toContainText("担当の報告時刻: 不明");
    await expect(detail).toContainText("照合理由: 親の評価がありません");
    await expect(detail).toContainText("結論: <img src=x onerror=alert(1)>");
    await expect(detail.locator("img")).toHaveCount(0);
    await expect(detail.getByText("根拠: 比較した")).toHaveCount(1);
    await expect(detail).toContainText("__proto__: prototype evidence");
    await expect(detail).toContainText("constructor: constructor evidence");
    await expect(detail).toContainText("情報不足: PRは未確認");
    await expect(detail.getByRole("link", { name: "Codexの親チャットを開く" })).toHaveCount(0);
    await expect(detail).toContainText("情報不足: 担当の申告は未確認");

    await detail.getByRole("button", { name: "既読にする" }).click();

    await expect(unknownCard.getByLabel("未読")).toHaveCount(0);

    await page.reload();

    await expect(unknownCard).toBeVisible();
    await expect(unknownCard.getByLabel("未読")).toHaveCount(0);

    await page.getByRole("button", { name: "確認済みの調査の詳細を開く" }).click();

    await expect(detail).toContainText("照合結果: 確認済み");
    await expect(detail).toContainText("到達目標: マージ");
    await expect(detail).toContainText("照合理由: 対象版のマージを確認");
    await expect(detail).toContainText("対象版: abc123");
    await expect(detail.locator("time")).toHaveAttribute("datetime", "2026-01-03T00:00:00Z");

    await page.keyboard.press("Escape");

    await page.getByLabel("検索").fill("PR #2");

    await expect(page.locator(".card")).toHaveCount(3);

    await page.getByLabel("検索").fill("");

    await page.getByRole("button", { name: "PRの関係図" }).click();

    await expect(page.getByText("親PR")).toBeVisible();
    await expect(page.getByText("子PR")).toBeVisible();
    await expect(page.locator(".prnode").filter({ hasText: "サンプル" })).toHaveCount(2);

    await page.getByRole("button", { name: "Open PR #2" }).click();

    await expect(page.locator(".graph-detail")).toContainText("案件詳細: 依存関係の調査");

    await page.getByRole("button", { name: "案件詳細: 依存関係の調査" }).click();

    await expect(detail).toContainText("照合結果: 未確認");
    expect(posts).toEqual(["mark-read", "mark-read"]);
  } finally {
    if (server.exitCode === null && server.signalCode === null) {
      server.kill();
    }

    await closed;

    await rm(desk, { recursive: true, force: true });
  }
});

test("isolated Crew output displays a parent-only research result as unverified", async ({
  page,
}) => {
  const desk = await mkdtemp(join(tmpdir(), "desk-crew-report-"));
  const server = spawn("../target/debug/harnexus-desk", [
    "report",
    "--desk",
    desk,
    "--input",
    "../tests/fixtures/common-report/crew-research.json",
  ]);
  const closed = once(server, "close");
  try {
    const url = await Promise.race([
      once(server.stdout, "data").then(([data]) => String(data).trim()),
      closed.then(([code]) => {
        throw new Error(`server exited ${code}`);
      }),
    ]);

    await page.goto(url);
    await page.getByRole("button", { name: "架空の調査の詳細を開く" }).click();
    const detail = page.locator("#detail");

    await expect(detail).toContainText("報告された調査結果");
    await expect(detail).toContainText("結論: 案A");
    await expect(detail).toContainText("根拠: 架空の比較");
    await expect(detail).toContainText("照合結果: 未確認");
    await expect(detail).toContainText("親単独の調査には独立した評価がありません");
    await expect(detail).not.toContainText("情報不足: 担当の申告は未確認");
  } finally {
    if (server.exitCode === null && server.signalCode === null) {
      server.kill();
    }

    await closed;

    await rm(desk, { recursive: true, force: true });
  }
});
