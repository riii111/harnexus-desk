import { spawn } from "node:child_process";
import { once } from "node:events";

import { expect, test } from "@playwright/test";

test.use({ channel: process.env.BROWSER_CHANNEL, timezoneId: "Asia/Tokyo" });

test("isolated reservation preview checks the selected candidate and version", async ({
  page,
  request,
}) => {
  const server = spawn("../target/debug/harnexus-desk", [
    "reservation-preview",
    "../tests/fixtures/reservation-preview.json",
  ]);

  try {
    const url = await Promise.race([
      once(server.stdout, "data").then(([data]) => String(data).trim()),
      once(server, "close").then(([code]) => {
        throw Error(`preview exited: ${code}`);
      }),
    ]);
    const post = (name: string, data: unknown) =>
      request.post(new URL(name, url).href, {
        headers: { Origin: new URL(url).origin, "Content-Type": "application/json" },
        data,
      });

    expect((await post("select", { keys: ["manual:example", "gh:org/repo#7"] })).status()).toBe(
      409,
    );

    await page.goto(url);

    await expect(page.getByText("空き 1 件")).toBeVisible();

    await page.getByLabel("案件7を調査する").check();

    await expect(page.getByLabel("別の案件を調査する")).toBeDisabled();

    await page.getByRole("button", { name: "選択を確定" }).click();
    const form = page.getByRole("region", { name: "案件7を調査するの予約条件" });

    await expect(form.getByRole("button", { name: "条件を確認" })).toBeDisabled();

    await form.getByLabel("開始時刻").fill("2030-01-01T06:00");
    await form.getByLabel("終了時刻").fill("2030-01-01T07:00");
    await form.getByLabel("期限").fill("2030-01-01T08:00");
    await form.getByLabel("枠の上限").fill("2");
    await form.getByLabel("続行上限").fill("1");
    await form.getByLabel("終了条件").fill("調査完了");
    await form.getByLabel("到達点").selectOption("research");
    await form.getByLabel("research").check();
    await form.getByRole("button", { name: "条件を確認" }).click();

    await expect(form).toContainText("本人の確認が必要");
    await expect(form).toContainText("調査完了");

    await page.route(
      "**/propose",
      async (route) => {
        await route.fetch();
        await route.abort();
      },
      { times: 1 },
    );
    await form.getByRole("button", { name: "この条件案を提出" }).click();

    await expect(page.getByRole("alert")).toContainText("操作結果を確認できません");

    await page.getByRole("button", { name: "操作結果を照会" }).click();

    await expect(page.getByText("状態：本人の確認待ち")).toBeVisible();

    const state = await (await request.get(new URL("state", url).href)).json();
    const current = state.candidates[0].reservation;

    expect(current.request.proposal.taskId).toBe("org/repo#7");
    expect(current.request.proposal.identities).toEqual(["gh:org/repo#7"]);
    expect(
      (
        await post("cancel", {
          operationId: "00000000-0000-4000-8000-000000000001",
          key: "gh:org/repo#7",
          revision: "old",
        })
      ).status(),
    ).toBe(409);

    await page.getByRole("button", { name: "取消" }).click();

    await expect(page.getByText("状態：取消済み")).toBeVisible();
  } finally {
    server.kill();
  }
});
