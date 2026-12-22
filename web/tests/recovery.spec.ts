import { test, expect } from "@playwright/test";
import { empty, type Report } from "../src/report";

test.use({ channel: process.env.BROWSER_CHANNEL, viewport: { width: 1440, height: 900 } });
const url = "http://127.0.0.1:18081/isolated/";
const worker = { thread: "first", turnId: "t", sendable: true };
const pr = {
  url: "https://github.com/example/project/pull/12",
  state: "MERGED",
  head: "a".repeat(40),
};
const report =
  "完了しました。\n残る制約: 未確認\n[PR](" +
  pr.url +
  ") https://github.com.evil.test/x\n" +
  "b".repeat(40);
const item = {
  key: "gh:example/project#4",
  group: "仕事",
  title: "テスト",
  observation: { pr, worker: { ...worker, report }, question: null, testEvidence: "型検査成功" },
};
const state: Report = {
  ...empty,
  items: [item],
  consultations: [
    {
      item: item.key,
      id: "request",
      state: "read",
      body: "前の相談",
      worker: "first",
      created: 1,
      pr: pr.url,
      head: "b".repeat(40),
    },
  ],
};

test("report evidence, safe links, failed drafts and worker changes", async ({ page }) => {
  let current = state,
    sends = 0;
  await page.route("**/*", (route) => {
    const path = route.request().url();
    if (path === url)
      return route.fulfill({ path: "../app/morning.html", contentType: "text/html" });
    if (path === url + "state") return route.fulfill({ json: current });
    if (path === url + "send") sends++;
    return route.fulfill({ status: 503, json: { error: "保存エラー" } });
  });
  await page.goto(url);
  const card = page.locator(".card");
  await expect(card).not.toContainText("Issue #");
  await card.click();
  const detail = page.locator("#detail");
  await expect(detail.getByText("検証: 型検査成功")).toBeVisible();
  await expect(detail.getByText("残る制約: 未確認", { exact: true })).toBeVisible();
  await expect(detail.getByText("完了しました。", { exact: true })).toHaveCount(0);
  await expect(detail.locator("pre")).toHaveText(report);
  await expect(detail.getByRole("link", { name: "PR", exact: true })).toHaveAttribute(
    "href",
    pr.url,
  );
  await expect(detail.locator('a[href*="evil"]')).toHaveCount(0);
  await expect(detail.getByRole("link", { name: "Issue #4 ↗" })).toHaveAttribute(
    "href",
    "https://github.com/example/project/issues/4",
  );
  await expect(detail.getByRole("link", { name: "依頼後の変更を見る ↗" })).toHaveAttribute(
    "href",
    "https://github.com/example/project/compare/" + "b".repeat(40) + ".." + "a".repeat(40),
  );
  const input = detail.getByPlaceholder("相談内容を書く");
  await input.fill("下書き");
  await input.press("Meta+Enter");
  await expect(detail).toContainText("下書きを保存できませんでした");
  await input.press("Escape");
  await card.click();
  await expect(input).toHaveValue("下書き");
  current = {
    ...state,
    items: [
      {
        ...item,
        observation: {
          ...item.observation,
          worker: { ...worker, thread: "other" },
          pr: { ...pr, url: "https://github.com/other/project/pull/12" },
        },
      },
    ],
  };
  await expect(detail).toContainText("担当が変わりました");
  await expect(detail.getByRole("button", { name: "送る" })).toBeDisabled();
  await expect(detail.getByRole("link", { name: "依頼後の変更を見る ↗" })).toHaveCount(0);
  expect(sends).toBe(0);
});

test("team retry preserves the id until the target or text changes", async ({ page }) => {
  const ids: string[] = [];
  await page.route("**/*", (route) => {
    const path = route.request().url();
    if (path === url)
      return route.fulfill({ path: "../app/morning.html", contentType: "text/html" });
    if (path === url + "state") return route.fulfill({ json: state });
    if (path === url + "team") {
      ids.push(route.request().postDataJSON().id);
      return route.fulfill({ status: 503, json: { error: "お試しください" } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto(url);
  await expect(page.locator(".card")).toBeVisible();
  await page.getByRole("button", { name: "統括役に相談" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("テスト").check();
  const input = dialog.getByPlaceholder("統括役への相談");
  await input.fill("質問");
  const send = dialog.getByRole("button", { name: "相談を保存" });
  for (let i = 0; i < 3; i++) {
    if (i === 2) await input.fill("変更した質問");
    await send.click();
    await expect.poll(() => ids.length).toBe(i + 1);
    await expect(dialog.getByRole("alert")).toContainText("お試しください");
  }
  expect(ids[0]).toBeTruthy();
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[0]);
});
