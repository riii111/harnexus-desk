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
  report.coverage = { parentTasks: "complete", legacyUnmatched: [] };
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
  unknownTime.coverage = { claims: "reported", questions: "reported", pullRequests: "incomplete" };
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

    await expect(detail).toContainText("更新時刻: 不明");
    await expect(detail).toContainText("照合理由: 親の評価がありません");
    await expect(detail).toContainText("結論: <img src=x onerror=alert(1)>");
    await expect(detail.locator("img")).toHaveCount(0);
    await expect(detail.getByText("根拠: 比較した")).toHaveCount(1);
    await expect(detail).toContainText("__proto__: prototype evidence");
    await expect(detail).toContainText("constructor: constructor evidence");
    await expect(detail).toContainText("情報不足: PRは未確認");
    await expect(detail).not.toContainText("情報不足: 担当の申告は未確認");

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

test("registered response drafts survive reload and an uncertain delivery cannot be sent twice", async ({
  page,
}) => {
  const desk = await mkdtemp(join(tmpdir(), "desk-response-ui-"));
  const server = spawn("../target/debug/harnexus-desk", [
    "report",
    "--desk",
    desk,
    "--input",
    "../tests/fixtures/common-report/report.json",
  ]);
  const closed = once(server, "close");
  let snapshot = {
    status: "registered",
    revision: "v1",
    expiresAt: "2099-01-02T00:00:00Z",
    questions: [
      {
        id: "method",
        text: "どの方法を使う？",
        options: ["方法A"],
        consumed: false,
        expiresAt: "2099-01-01T00:00:00Z",
      },
    ],
  };
  const drafts: {
    kind: string;
    question_id: string;
    read_revision: string;
    snapshot: object;
    body: object;
    version: number;
  }[] = [];
  const operations: object[] = [];
  let sends = 0;
  try {
    const url = await Promise.race([
      once(server.stdout, "data").then(([data]) => String(data).trim()),
      closed.then(([code]) => {
        throw new Error(`server exited ${code}`);
      }),
    ]);

    await page.route("**/state", async (route) => {
      const response = await route.fetch();
      const state = await response.json();

      await route.fulfill({ response, json: { ...state, responsesEnabled: true } });
    });
    await page.route("**/response-*", async (route) => {
      const action = new URL(route.request().url()).pathname.split("/").at(-1);
      const input = route.request().postDataJSON();
      if (action === "response-draft") {
        const draft = {
          kind: input.response.kind,
          question_id: input.response.questionId || "",
          read_revision: input.revision,
          snapshot: input.snapshot,
          body: input.response,
          version:
            (drafts.find(
              (entry) =>
                entry.kind === input.response.kind &&
                entry.question_id === (input.response.questionId || ""),
            )?.version || 0) + 1,
        };
        const previous = drafts.findIndex(
          (entry) => entry.kind === draft.kind && entry.question_id === draft.question_id,
        );
        if (previous >= 0) drafts.splice(previous, 1);
        drafts.push(draft);
      }
      if (action === "response-send") {
        sends++;
        operations.splice(0, operations.length, {
          id: "event",
          kind: "answer",
          question_id: input.response.questionId,
          state: "unknown",
          response: input.response,
        });
      }
      const result =
        action === "response-context"
          ? { snapshot, local: { drafts, operations, archived: [] } }
          : action === "response-draft"
            ? { version: drafts.at(-1)?.version }
            : {};

      await route.fulfill({ json: result });
    });
    await page.goto(url);
    const card = page.getByRole("button", { name: "依存関係の調査の詳細を開く" });

    await card.click();
    const choice = page.getByLabel("どの方法を使う？の選択肢");

    await choice.selectOption("方法A");
    await page.keyboard.press("Escape");

    await expect.poll(() => drafts.length).toBe(1);

    await card.click();

    await expect(choice).toHaveValue("方法A");

    await page.reload();
    await card.click();

    await expect(choice).toHaveValue("方法A");

    const consultation = page.getByLabel("統括役への追加相談");

    await consultation.fill("前の版への相談");

    await expect.poll(() => drafts.length).toBe(2);

    operations.push({
      id: "previous",
      kind: "consultation",
      question_id: "",
      state: "done",
      snapshotRevision: "v1",
      response: { text: "以前の相談" },
    });

    // Trigger a read of the saved operations and then the changed registration.
    await page.reload();
    await card.click();
    snapshot = { ...snapshot, revision: "v2" };

    await page.getByRole("button", { name: "照会" }).click();

    await expect(choice).toHaveValue("");
    await expect(consultation).toHaveValue("");
    await expect(
      page.getByText("現在の内容を確認して入力し直してください。", { exact: false }),
    ).toHaveCount(2);

    snapshot = {
      ...snapshot,
      revision: "v3",
      questions: [{ ...snapshot.questions[0], id: "new-question", text: "別の質問" }],
    };

    await page.getByRole("button", { name: "照会" }).click();

    await expect(
      page.getByText("以前の質問: どの方法を使う？。保存済みの下書き: 方法A"),
    ).toBeVisible();

    await page.getByLabel("別の質問の選択肢").selectOption("方法A");

    await page.getByRole("button", { name: "親へ送る" }).first().click();

    await expect(page.getByText("送達状態: unknown", { exact: false })).toBeVisible();
    await expect(page.getByRole("button", { name: "親へ送る" }).first()).toBeDisabled();
    expect(sends).toBe(1);
  } finally {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await closed;

    await rm(desk, { recursive: true, force: true });
  }
});

test("in-flight drafts survive registration changes and detail reopening", async ({ page }) => {
  const desk = await mkdtemp(join(tmpdir(), "desk-response-race-"));
  const server = spawn("../target/debug/harnexus-desk", [
    "report",
    "--desk",
    desk,
    "--input",
    "../tests/fixtures/common-report/report.json",
  ]);
  const closed = once(server, "close");
  let snapshot = {
    status: "registered",
    revision: "v1",
    expiresAt: "2099-01-01T00:00:00Z",
    questions: [],
  };
  let draft: object | undefined;
  let version = 0;
  const archived: object[] = [];
  const sent: string[] = [];
  const attempts: string[] = [];
  let failArchive = false;
  let forcedConflict = "";
  let readRevision = "";
  let heldText = "v1 pending";
  let release = () => {};
  let arrived = () => {};
  let arrival = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  let hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const operations = [
    {
      id: "previous",
      kind: "consultation",
      question_id: "",
      state: "done",
      snapshotRevision: "v1",
      response: { text: "以前の相談" },
    },
  ];
  try {
    const url = await Promise.race([
      once(server.stdout, "data").then(([data]) => String(data).trim()),
      closed.then(([code]) => {
        throw new Error(`server exited ${code}`);
      }),
    ]);

    await page.route("**/state", async (route) => {
      const response = await route.fetch();

      await route.fulfill({
        response,
        json: { ...(await response.json()), responsesEnabled: true },
      });
    });
    await page.route("**/response-*", async (route) => {
      const action = new URL(route.request().url()).pathname.split("/").at(-1);
      const input = route.request().postDataJSON();
      if (action === "response-context") readRevision = input.revision;
      if (action === "response-draft") {
        attempts.push(input.response.text);
        if (input.response.text === heldText) {
          arrived();
          await hold;
        }
        if (
          input.response.text === forcedConflict ||
          input.snapshot.revision !== snapshot.revision ||
          input.expectedVersion !== version
        ) {
          await route.fulfill({ status: 409, json: {} });

          return;
        }
        version++;
        draft = {
          kind: "consultation",
          question_id: "",
          read_revision: input.revision,
          snapshot: input.snapshot,
          body: input.response,
          version,
        };

        await route.fulfill({ json: { version } });

        return;
      }
      if (action === "response-archive") {
        if (failArchive) {
          await route.fulfill({ status: 503, json: {} });

          return;
        }
        archived.push({
          id: `old-${archived.length}`,
          kind: "consultation",
          question_id: "",
          read_revision: input.revision,
          snapshot: input.snapshot,
          body: input.response,
        });
      }
      if (action === "response-send") sent.push(input.response.text);
      const result =
        action === "response-context"
          ? { snapshot, local: { drafts: draft ? [draft] : [], operations, archived } }
          : {};

      await route.fulfill({ json: result });
    });
    await page.goto(url);
    const card = page.getByRole("button", { name: "依存関係の調査の詳細を開く" });

    await card.click();
    const consultation = page.getByLabel("統括役への追加相談");

    await consultation.fill("v1 pending");
    await arrival;
    snapshot = { ...snapshot, revision: "v2" };

    await page.getByRole("button", { name: "照会" }).click();

    await expect(consultation).toHaveValue("");

    release();

    await expect(page.getByText("旧版の下書き: 追加相談 · v1 pending")).toBeVisible();
    await expect(consultation).toHaveValue("");

    heldText = "A";
    arrival = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });

    await consultation.fill("A");
    await arrival;

    await page.keyboard.press("Escape");
    await card.click();
    await page.getByLabel("統括役への追加相談").fill("B");
    release();

    await expect.poll(() => version).toBe(2);

    await page.reload();
    await card.click();

    await expect(page.getByLabel("統括役への追加相談")).toHaveValue("B");

    heldText = "C";
    arrival = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });

    await page.getByLabel("統括役への追加相談").fill("C");
    await arrival;

    await page.keyboard.press("Escape");
    await card.click();

    await expect(page.getByLabel("統括役への追加相談")).toHaveValue("C");

    await page.getByRole("button", { name: "親へ送る" }).click();
    release();

    await expect.poll(() => sent).toEqual(["C"]);

    heldText = "v2 memory only";
    arrival = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });

    await page.getByLabel("統括役への追加相談").fill("v2 memory only");
    await arrival;
    snapshot = { ...snapshot, revision: "v3" };
    failArchive = true;

    await page.getByRole("button", { name: "照会" }).click();
    release();

    await expect(
      page.getByText("保存できなかった旧版の下書き: 追加相談 · v2 memory only"),
    ).toBeVisible();

    await page.getByLabel("統括役への追加相談").fill("v3 saved");

    await expect.poll(() => version).toBe(4);

    await page.keyboard.press("Escape");
    await card.click();

    await expect(page.getByLabel("統括役への追加相談")).toHaveValue("v3 saved");
    await expect(
      page.getByText("保存できなかった旧版の下書き: 追加相談 · v2 memory only"),
    ).toBeVisible();

    heldText = "conflicting A";
    arrival = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    failArchive = false;

    await page.getByLabel("統括役への追加相談").fill("conflicting A");
    await arrival;
    version++;
    draft = {
      kind: "consultation",
      question_id: "",
      read_revision: readRevision,
      snapshot,
      body: { kind: "consultation", text: "remote B" },
      version,
    };
    release();

    await expect(page.getByText("旧版の下書き: 追加相談 · conflicting A")).toBeVisible();
    await expect(page.getByRole("button", { name: "親へ送る" })).toBeDisabled();

    await page.getByRole("button", { name: "照会" }).focus();
    await page.waitForTimeout(500);

    await expect.poll(() => version).toBe(5);
    expect(attempts.filter((text) => text === "conflicting A")).toHaveLength(1);
    expect(sent).toEqual(["C"]);

    await page.keyboard.press("Escape");
    await card.click();

    await expect(page.getByLabel("統括役への追加相談")).toHaveValue("remote B");

    heldText = "old in flight";
    forcedConflict = heldText;
    arrival = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });

    await page.getByLabel("統括役への追加相談").fill("old in flight");
    await arrival;

    await page.getByLabel("統括役への追加相談").fill("newer edit");
    release();

    await expect.poll(() => version).toBe(6);
    await expect(page.getByLabel("統括役への追加相談")).toHaveValue("newer edit");

    heldText = "early conflict";
    arrival = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });

    await page.getByLabel("統括役への追加相談").fill("early conflict");
    await arrival;
    version++;
    draft = {
      kind: "consultation",
      question_id: "",
      read_revision: readRevision,
      snapshot,
      body: { kind: "consultation", text: "remote latest" },
      version,
    };

    await page.keyboard.press("Escape");
    await card.click();

    await expect(page.getByLabel("統括役への追加相談")).toHaveValue("early conflict");

    await page.getByRole("button", { name: "親へ送る" }).click();
    release();

    await expect(page.getByText("旧版の下書き: 追加相談 · early conflict")).toBeVisible();

    await page.waitForTimeout(500);

    expect(attempts.filter((text) => text === "early conflict")).toHaveLength(1);
    expect(sent).toEqual(["C"]);
    expect(version).toBe(7);

    await page.keyboard.press("Escape");
    await card.click();

    await expect(page.getByLabel("統括役への追加相談")).toHaveValue("remote latest");
  } finally {
    release();
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await closed;

    await rm(desk, { recursive: true, force: true });
  }
});
