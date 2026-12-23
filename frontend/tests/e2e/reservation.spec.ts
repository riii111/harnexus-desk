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
    await expect(page.getByText("枠の総上限 2 件", { exact: false })).toBeVisible();

    await form.getByLabel("枠の上限").fill("1");

    await expect(form.getByText("枠の上限には総上限 2 を入力してください。")).toBeVisible();

    await form.getByLabel("続行上限").fill("2");

    await expect(form.getByText("続行上限は 1 以下にしてください。")).toBeVisible();

    await form.getByLabel("期限").fill("2030-01-01T09:00");

    await expect(
      form.getByText("期限は 2030-01-01T08:00:00+09:00 以前にしてください。"),
    ).toBeVisible();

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

test("editing keeps its original version across updates from another tab", async ({
  page,
  request,
}, info) => {
  const { readFile, writeFile } = await import("node:fs/promises");
  const snapshot = JSON.parse(await readFile("../tests/fixtures/reservation-preview.json", "utf8"));
  snapshot.slot.limit = 3;
  const path = info.outputPath("two-candidates.json");

  await writeFile(path, JSON.stringify(snapshot));
  const server = spawn("../target/debug/harnexus-desk", ["reservation-preview", path]);

  try {
    const url = await Promise.race([
      once(server.stdout, "data").then(([data]) => String(data).trim()),
      once(server, "close").then(([code]) => {
        throw Error(`preview exited: ${code}`);
      }),
    ]);
    const post = async (name: string, data: unknown) => {
      const response = await request.post(new URL(name, url).href, {
        headers: { Origin: new URL(url).origin, "Content-Type": "application/json" },
        data,
      });

      expect(response.ok()).toBe(true);

      return response.json();
    };
    const externalDraft = (stopCondition: string) => ({
      startsAt: "2030-01-01T06:00:00+09:00",
      endsAt: "2030-01-01T07:00:00+09:00",
      expiresAt: "2030-01-01T08:00:00+09:00",
      slotLimit: 3,
      continuationLimit: 1,
      target: "research",
      operations: ["research"],
      stopCondition,
    });
    const fill = async (task: string, condition: string) => {
      const form = page.getByRole("region", { name: `${task}の予約条件` });

      await form.getByLabel("開始時刻").fill("2030-01-01T06:00");
      await form.getByLabel("終了時刻").fill("2030-01-01T07:00");
      await form.getByLabel("期限").fill("2030-01-01T08:00");
      await form.getByLabel("枠の上限").fill("3");
      await form.getByLabel("続行上限").fill("1");
      await form.getByLabel("終了条件").fill(condition);
      await form.getByLabel("到達点").selectOption("research");
      await form.getByLabel("research").check();
      await form.getByRole("button", { name: "条件を確認" }).click();

      return form;
    };

    await page.goto(url);

    await expect(page.getByText("枠の総上限 3 件", { exact: false })).toBeVisible();

    await page.getByLabel("案件7を調査する").check();
    await page.getByLabel("別の案件を調査する").check();
    await page.getByRole("button", { name: "選択を確定" }).click();
    let form = await fill("案件7を調査する", "初版");

    await form.getByRole("button", { name: "この条件案を提出" }).click();
    const row = page
      .locator("main > section")
      .filter({ has: page.getByRole("heading", { name: "案件7を調査する", exact: true }) });

    await row.getByRole("button", { name: "条件を変更" }).click();
    form = await fill("案件7を調査する", "古い入力");
    const firstState = await (await request.get(new URL("state", url).href)).json();
    const firstRevision = firstState.candidates[0].reservation.revision;
    const second = await post("propose", {
      operationId: crypto.randomUUID(),
      key: "gh:org/repo#7",
      expectedRevision: firstRevision,
      draft: externalDraft("別画面の版"),
    });
    const other = await fill("別の案件を調査する", "別の案件の条件");

    await other.getByRole("button", { name: "この条件案を提出" }).click();

    await expect(
      page.getByText("予約の版または状態が変わりました。", { exact: false }),
    ).toBeVisible();
    await expect(form).toHaveCount(0);
    await expect(row).toContainText("別画面の版");

    await row.getByRole("button", { name: "条件を変更" }).click();
    form = await fill("案件7を調査する", "さらに古い入力");

    await post("propose", {
      operationId: crypto.randomUUID(),
      key: "gh:org/repo#7",
      expectedRevision: second.revision,
      draft: externalDraft("最新の版"),
    });
    await form.getByRole("button", { name: "この条件案を提出" }).click();

    await expect(page.getByRole("alert")).toContainText("予約の版が変わりました");
    await expect(row).toContainText("最新の版");
    await expect(form).toHaveCount(0);

    await row.getByRole("button", { name: "条件を変更" }).click();

    await expect(page.getByRole("region", { name: "案件7を調査するの予約条件" })).toBeVisible();

    await row.getByRole("button", { name: "取消" }).click();

    await expect(page.getByRole("region", { name: "案件7を調査するの予約条件" })).toHaveCount(0);
    await expect(row).toContainText("取消済み");
  } finally {
    server.kill();
  }
});

test("candidate keys distinguish tasks with the same name", async ({ page }, info) => {
  const { readFile, writeFile } = await import("node:fs/promises");
  const snapshot = JSON.parse(await readFile("../tests/fixtures/reservation-preview.json", "utf8"));
  snapshot.candidates[1].task = snapshot.candidates[0].task;
  const path = info.outputPath("same-name.json");

  await writeFile(path, JSON.stringify(snapshot));
  const server = spawn("../target/debug/harnexus-desk", ["reservation-preview", path]);

  try {
    const url = await Promise.race([
      once(server.stdout, "data").then(([data]) => String(data).trim()),
      once(server, "close").then(([code]) => {
        throw Error(`preview exited: ${code}`);
      }),
    ]);

    await page.goto(url);
    await page.getByLabel("案件7を調査する gh:org/repo#7").check();

    await expect(page.getByLabel("案件7を調査する manual:example")).toBeDisabled();
  } finally {
    server.kill();
  }
});

test("a saved uncertain operation remains visible after reload", async ({ page }) => {
  const server = spawn("../target/debug/harnexus-desk", [
    "reservation-preview",
    "../tests/fixtures/reservation-preview.json",
  ]);

  try {
    const [data] = await once(server.stdout, "data");
    const url = String(data).trim();

    await page.route("**/state", async (route) => {
      const response = await route.fetch();
      const state = await response.json();

      state.selected = ["gh:org/repo#7"];
      state.connected = true;
      state.pendingOperation = { operationId: "operation-1", key: "gh:org/repo#7" };

      await route.fulfill({ response, json: state });
    });
    await page.goto(url);

    await expect(page.getByRole("button", { name: "操作結果を照会" })).toBeVisible();
    await expect(page.getByRole("button", { name: "条件を確認" })).toBeDisabled();

    await page.reload();

    await expect(page.getByRole("button", { name: "操作結果を照会" })).toBeVisible();
    await expect(page.getByRole("button", { name: "条件を確認" })).toBeDisabled();
  } finally {
    server.kill();
  }
});

test("a lost browser response can be reconciled after the host saved it", async ({ page }) => {
  const { mkdtemp, mkdir, readFile, writeFile, chmod, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "desk-reservation-"));
  const bin = join(root, "bin");
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const snapshot = JSON.parse(
    await readFile("../tests/fixtures/reservation-connected.json", "utf8"),
  );

  snapshot.slot.startsAt = "2030-01-01T06:00:03+09:00";
  snapshot.slot.endsAt = "2030-01-01T07:00:04+09:00";

  await writeFile(join(root, "plan.json"), JSON.stringify(snapshot));
  await writeFile(
    join(root, "crew-candidate.json"),
    JSON.stringify({
      taskId: "org/repo#7",
      identities: ["gh:org/repo#7"],
      repositories: ["org/repo"],
      issues: ["org/repo#7"],
      operations: ["research"],
      slotId: "example-slot",
      startsAt: snapshot.slot.startsAt,
      endsAt: snapshot.slot.endsAt,
      slotLimit: 2,
      continuationLimit: 1,
    }),
  );

  await mkdir(bin);
  for (const [name, fixture] of [
    ["harnexus", "reservation_host_stub.py"],
    ["harnexus-crew", "reservation_crew_stub.py"],
  ]) {
    const executable = join(bin, name);

    await writeFile(
      executable,
      `#!/bin/sh\nexec python3 ${quote(resolve("../tests/fixtures", fixture))} "$@"\n`,
    );
    await chmod(executable, 0o700);
  }
  const server = spawn(
    "../target/debug/harnexus-desk",
    ["reservation-connect", join(root, "plan.json"), root],
    { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
  );

  try {
    const [data] = await once(server.stdout, "data");
    const url = String(data).trim();

    await page.goto(url);
    await page.getByLabel("案件7を調査する").check();
    await page.getByRole("button", { name: "選択を確定" }).click();
    const form = page.getByRole("region", { name: "案件7を調査するの予約条件" });

    await expect(
      form.getByText("開始時刻：2030-01-01T06:00:03+09:00", { exact: false }),
    ).toBeVisible();
    await expect(form.getByLabel("開始時刻")).toHaveCount(0);

    await form.getByLabel("期限").fill("2030-01-01T08:00");
    await form.getByLabel("枠の上限").fill("2");
    await form.getByLabel("続行上限").fill("1");
    await form.getByLabel("終了条件").fill("調査完了");
    await form.getByLabel("到達点").selectOption("research");
    await form.getByLabel("research").check();
    await form.getByRole("button", { name: "条件を確認" }).click();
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
    await expect(page.getByRole("button", { name: "操作結果を照会" })).toHaveCount(0);

    const hostPath = join(root, "host-fixture.json");
    const host = JSON.parse(await readFile(hostPath, "utf8"));
    const reservation = Object.values(host.reservations)[0] as {
      status: string;
      proposal: { startsAt: string; endsAt: string };
    };

    expect(reservation.proposal.startsAt).toBe(snapshot.slot.startsAt);
    expect(reservation.proposal.endsAt).toBe(snapshot.slot.endsAt);

    reservation.status = "declined";

    await writeFile(hostPath, JSON.stringify(host));
    await page.reload();

    await expect(page.getByText("状態：本人が拒否済み")).toBeVisible();
    await expect(page.getByRole("button", { name: "条件を変更" })).toBeVisible();
    await expect(page.getByRole("button", { name: "取消" })).toBeVisible();
  } finally {
    server.kill();

    await once(server, "close");
    await rm(root, { recursive: true, force: true });
  }
});
