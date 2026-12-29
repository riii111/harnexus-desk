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

test("five draft tasks distinguish conflicts, verified goals and observed CI", async ({
  page,
}, testInfo) => {
  const desk = await mkdtemp(join(tmpdir(), "desk-outcomes-"));
  const parent = "01a2a575-9827-79e0-8e20-2ad4f7e182e0";
  const titles = [
    "評価を見送った理由を表示する",
    "採点結果に根拠を添える",
    "日英台帳の項目名を揃える",
    "警告をファイル別にまとめる",
    "入力エラーの行番号を表示する",
  ];
  const tasks = titles.map((title, i) => {
    const url = "https://github.com/example/demo/pull/" + (149 + i);
    const head = String(i + 1).repeat(40);
    const merge = i === 0 ? "DIRTY" : "CLEAN";
    const verified = i >= 2;
    const required = verified ? 1 : 0;

    return {
      identity: { parentThreadId: parent, generation: "sample", taskId: String(i) },
      group: parent,
      title: i === 0 ? "評価見送り" : title,
      goal: "Draft PRを作成する",
      progress:
        i === 0 ? "評価を見送った理由を保存し、結果画面で確認できるように変更しました。" : title,
      artifacts: [url],
      validation:
        i === 0
          ? [
              "ローカルのmacOSで浮動小数点のテストが1件失敗。Linuxでは成功。",
              "テストログ\nAssertionError: precision",
            ]
          : [],
      blocker: verified ? null : "必須チェックの設定は未確認",
      nextActor: verified ? "none" : "coordinator",
      updatedAt: "2026-12-28T11:04:34Z",
      questions: [],
      coverage: { claims: "reported", questions: "reported" },
      completion: { target: "draft_pr", claimed: "Draft作成済み", verified },
      pullRequests: [
        {
          url,
          title: i === 0 ? title : undefined,
          snapshot: { head, state: "OPEN", draft: true, merge, ci: verified ? "CI成功" : "CI不明" },
        },
      ],
      observations: [
        {
          url,
          review: { head, status: "answered", verdict: "lgtm" },
          observation: {
            pr: {
              head,
              state: "OPEN",
              draft: true,
              mergeState: merge,
              unresolvedThreads: 0,
              checks: { required, passed: required, pending: 0, failed: 0 },
              allChecks: { total: 1, passed: 1, failed: 0, pending: 0 },
            },
          },
        },
      ],
    };
  });

  await writeFile(
    join(desk, "report.json"),
    JSON.stringify({ version: 1, tasks, coverage: { parentTasks: "unknown" } }),
  );
  await writeFile(join(desk, "harnexus-crew"), '#!/bin/sh\ncat "$(dirname "$0")/report.json"\n', {
    mode: 0o700,
  });
  await writeFile(
    join(desk, "gh-loupe"),
    `#!/bin/sh
[ "$1 $2 $4 $5" = "pr checks --wait --head" ] || exit 1
if [ "$3" = "https://github.com/example/demo/pull/150" ]; then
  printf '{"schemaVersion":1,"data":{"status":"failed","head":"%s","checks":[{"state":"FAILURE"}]}}' "$6" >&2
  exit 3
fi
printf '{"schemaVersion":1,"data":{"status":"passed","head":"%s","checks":[{"state":"SUCCESS"}]}}' "$6"
`,
    { mode: 0o700 },
  );
  const server = spawn(
    "../target/debug/harnexus-desk",
    ["report", "--desk", desk, "--parent", parent, "--generation", "sample"],
    { env: { ...process.env, PATH: desk + ":" + process.env.PATH } },
  );
  const closed = once(server, "close");
  try {
    const [url] = await once(server.stdout, "data");

    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await page.goto(String(url).trim());
    const attention = page.locator(".lane").first().locator(".card");

    await expect(attention).toHaveCount(1);
    await expect(attention).toContainText("PR #149");
    await expect(attention).toContainText(titles[0]);
    await expect(attention).toContainText("統括役が対応中");
    await expect(attention).toContainText("競合あり");
    await expect(attention).toContainText("CI成功");
    await expect(page.locator(".card").filter({ hasText: "PR #150" })).toContainText("CI失敗");
    await expect(page.locator(".board")).not.toContainText(parent);
    await expect(page.locator(".board")).not.toContainText("必須チェック");
    await expect(page.locator("footer")).toContainText("目標達成 3 / 5 件");

    await page.screenshot({ path: testInfo.outputPath("board.png") });
    await attention.click();
    const detail = page.locator("#detail");

    await expect(detail.getByText("GitHub CI成功")).toBeVisible();
    await expect(detail.getByText(/ローカルのmacOS/).first()).toBeVisible();
    await expect(detail.locator("details[open]")).toHaveCount(0);
    await expect(detail.getByText(/AssertionError/)).toBeHidden();

    await detail.screenshot({ path: testInfo.outputPath("detail.png") });
    await detail.getByText("検証の詳細").click();

    await expect(detail.getByText(/必須チェックの指定は未確認/)).toBeVisible();
    await expect(detail.getByText(/AssertionError/)).toBeVisible();
  } finally {
    server.kill();
    await closed;

    await rm(desk, { recursive: true, force: true });
  }
});
