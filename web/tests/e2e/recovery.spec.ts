import { test, expect } from "@playwright/test";

import { empty } from "../../src/features/report/report";
import type { Report } from "../../src/shared/api/report";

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
    if (path === url) {
      return route.fulfill({ path: "../app/morning.html", contentType: "text/html" });
    }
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

  await input.press("End");
  await input.press("a");
  await input.press("Meta+Enter");

  await expect(detail.getByRole("button", { name: "送る" })).toBeDisabled();
  expect(sends).toBe(0);

  await detail.getByRole("button", { name: "現在の担当宛てにする" }).click();

  await expect(detail.getByRole("button", { name: "送る" })).toBeEnabled();

  current = {
    ...current,
    drafts: { [item.key]: { body: "復元した本文", mode: "相談", worker: worker.thread } },
  };

  await page.reload();
  await card.click();

  await expect(input).toHaveValue("復元した本文");

  await input.press("Meta+Enter");

  await expect(detail.getByRole("button", { name: "送る" })).toBeDisabled();
  expect(sends).toBe(0);
});

test("team retry preserves the id until the target or text changes", async ({ page }) => {
  const ids: string[] = [];

  await page.route("**/*", (route) => {
    const path = route.request().url();
    if (path === url) {
      return route.fulfill({ path: "../app/morning.html", contentType: "text/html" });
    }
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

test("next unread keeps cycling after closing the drawer", async ({ page }) => {
  const items = [item, { ...item, key: "other", title: "もう一件" }];
  const next = {
    ...state,
    items,
    consultations: items.map((i) => ({
      ...state.consultations[0],
      state: "unread",
      item: i.key,
      id: i.key,
    })),
  };

  await page.route("**/*", (r) =>
    r.request().url() === url
      ? r.fulfill({ path: "../app/morning.html", contentType: "text/html" })
      : r.fulfill({ json: next }),
  );
  await page.goto(url);
  for (const i of [...items, item]) {
    await page.getByRole("button", { name: "次の未読" }).click();

    await expect(page.locator("#detail h2")).toHaveText(i.title);

    await page.keyboard.press("Escape");
  }
});

test("lost response reconciles only the exact submitted edit", async ({ page }) => {
  let current = state;
  let saves = 0;

  await page.route("**/*", (r) => {
    const path = r.request().url();
    if (path === url) return r.fulfill({ path: "../app/morning.html", contentType: "text/html" });
    if (path === url + "state") return r.fulfill({ json: current });
    if (path === url + "draft") saves++;
    if (path === url + "send" || path === url + "question-answer") {
      const { id, body } = r.request().postDataJSON();
      current = {
        ...current,
        consultations: [{ ...state.consultations[0], id, state: "unknown", body: body || "保留" }],
      };

      return r.abort();
    }

    return r.fulfill({ json: {} });
  });
  await page.goto(url);
  await page.locator(".card").click();
  const detail = page.locator("#detail"),
    input = detail.getByPlaceholder("相談内容を書く");
  for (const edit of [false, true]) {
    saves = 0;

    await input.fill("確認をお願いします");
    await detail.getByRole("button", { name: "送る" }).click();

    await expect(detail).toContainText("送信状況を確認中");
    expect(saves).toBe(1);
    await expect(input).toHaveValue("確認をお願いします");

    if (edit) await input.fill("次の相談");
    current = { ...current, consultations: [{ ...current.consultations[0], state: "read" }] };

    await expect(detail).toContainText("既読");
    await expect(input).toHaveValue(edit ? "次の相談" : "");
  }
  current = {
    ...current,
    questions: [
      {
        id: "decision",
        item: item.key,
        worker: worker.thread,
        turn: "t",
        state: "open",
        data: { recipient: "person", kind: "decision", text: "選択" },
      },
    ],
  };
  const radio = detail.getByLabel("保留する");

  await radio.check();
  await detail.getByRole("button", { name: "担当に回答する" }).click();

  await expect(detail).toContainText("送信状況を確認中");
  await expect(radio).toBeChecked();

  current = { ...current, consultations: [{ ...current.consultations[0], state: "sent" }] };

  await expect(radio).not.toBeChecked();
});

test("only confirmed non-delivery releases the request id for an explicit retry", async ({
  page,
}) => {
  let current = state;
  const ids: string[] = [];

  await page.route("**/*", (r) => {
    const path = r.request().url();
    if (path === url) return r.fulfill({ path: "../app/morning.html", contentType: "text/html" });
    if (path === url + "state") return r.fulfill({ json: current });
    if (path === url + "send") {
      const { id, body } = r.request().postDataJSON();
      ids.push(id);
      if (ids.length > 1) {
        current = {
          ...state,
          consultations: [
            {
              ...state.consultations[0],
              id,
              body,
              state: ids.length === 2 ? "not_sent" : "unknown",
            },
          ],
        };
      }

      return r.abort();
    }

    return r.fulfill({ json: {} });
  });
  await page.goto(url);
  await page.locator(".card").click();
  const detail = page.locator("#detail"),
    input = detail.getByPlaceholder("相談内容を書く");

  await input.fill("再試行");
  const send = detail.getByRole("button", { name: "送る" });

  await send.click();

  await expect.poll(() => ids.length).toBe(1);

  await send.click();

  await expect(detail).toContainText("送信できませんでした");
  await expect(input).toHaveValue("再試行");

  await send.click();

  await expect(detail).toContainText("送信状況を確認中");
  await expect(send).toBeDisabled();
  expect(ids).toHaveLength(3);
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[1]);
});
