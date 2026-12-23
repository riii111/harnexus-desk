import assert from "node:assert/strict";
import { test } from "node:test";

import {
  displayed,
  type Item,
  type Question,
  type Report,
  type Observation,
} from "../../shared/api/report.ts";
import { empty, describe } from "./report.ts";

const worker = { thread: "worker", turnId: "t", status: "idle" };
const pr = { url: "https://github.com/a/b/pull/1", state: "OPEN", merge: "CLEAN", ci: "CI成功" };
const question: Question = {
  item: "a",
  worker: "worker",
  turn: "t",
  id: "legacy",
  data: { kind: "decision", text: "基点？", recipient: "coordinator" },
  state: "claimed",
};
const reply = {
  id: "id",
  item: "a",
  worker: "worker",
  turn: "t",
  state: "unread",
  created: 1,
  body: "相談",
  decision: "基点？",
};

function row(observation: Observation, patch: Partial<Report> = {}, extra: Partial<Item> = {}) {
  const item = { key: "a", group: "A", title: "案件", observation, ...extra };

  return describe({ ...empty, items: [item], ...patch }, item);
}

test("a verified result needs evidence about questions and the current worker", () => {
  const done = { completion: "verified", worker, question: null };

  assert.equal(row({ completion: "verified" }).column, "stopped");
  assert.equal(row(done).column, "done");
  assert.equal(row(done, {}, { error: "取得失敗" }).column, "stopped");
  assert.equal(row({ ...done, workerError: "取得失敗" }).column, "stopped");
  assert.equal(row({ ...done, worker: { ...worker, status: "active" } }).column, "work");
  assert.equal(row({ ...done, question: "確認", questionKind: "action" }).column, "work");
  assert.equal(row({ ...done, question: "確認", questionKind: "decision" }).column, "work");
  assert.equal(row({ ...done, unassignedAction: "確認" }).column, "work");
});

test("unread answers are independent from unresolved questions, including prior workers", () => {
  const obs = { completion: "verified", worker, question: "基点？" };
  const state = { questions: [question], consultations: [reply] };

  assert.equal(row(obs, state).column, "work");
  assert.equal(row(obs, state).unread, true);
  assert.equal(
    row(obs, { ...state, questions: [{ ...question, state: "completed" }] }).column,
    "done",
  );

  const open = { ...state, questions: [{ ...question, state: "open" }] };

  assert.equal(row({ ...obs, worker: { ...worker, turnId: "new" } }, open).column, "work");
  assert.equal(
    row(obs, {
      ...open,
      questions: [{ ...question, state: "open", data: { ...question.data, recipient: "person" } }],
    }).column,
    "self",
  );
  assert.equal(
    row(obs, { consultations: [{ ...reply, resolution: "別経路で回答済み" }] }).column,
    "done",
  );

  const mixed = row(obs, {
    consultations: [{ ...reply, resolution: "別経路で回答済み" }],
    questions: [
      { ...question, id: "other", state: "open", data: { ...question.data, recipient: "person" } },
    ],
  });

  assert.equal(mixed.column, "self");
  assert.equal(mixed.unread, true);
  assert.equal(mixed.summary, "基点？");
  assert.equal(row({ ...obs, completion: "stopped" }, open).column, "stopped");

  const moved = row({ ...obs, worker: { ...worker, thread: "other" }, question: null }, open);

  assert.equal(moved.column, "done");
  assert.equal(moved.unread, true);
  assert.equal(moved.questions.length, 0);
  assert.deepEqual(moved.previous, open.questions);
  assert.equal(row(obs, { consultations: [reply] }).column, "self");
  assert.equal(row(obs, { consultations: [{ ...reply, state: "closed" }] }).column, "done");
});

test("draft, review and CI reflect the observed stage", () => {
  const obs = { question: null, pr };

  assert.equal(row(obs).column, "ci");
  assert.equal(row({ ...obs, pr: { ...pr, draft: true } }).column, "stopped");
  assert.equal(
    row({ ...obs, draftPhase: "ci_pending", pr: { ...pr, draft: true } }).priority[0],
    "CI待ち",
  );
  assert.equal(
    row({ ...obs, review: { status: "waiting", stage: "確認中" } }).priority[0],
    "レビュー待ち",
  );
  assert.equal(row({ ...obs, review: { status: "failed", stage: "失敗" } }).column, "stopped");
  assert.equal(row({ ...obs, pr: { ...pr, merge: "DIRTY" } }).column, "stopped");
  assert.equal(row({ ...obs, pr: { ...pr, ciStale: true } }).column, "stopped");
  assert.equal(
    row({ ...obs, completion: "verified", pr: { ...pr, ci: "CI失敗", ciState: "success" } })
      .priority[0],
    "完了",
  );
  assert.equal(row({ question: null, prRequired: true }).status, "PR未作成");
  assert.equal(row({ question: null, handoff: { state: "claimed" } }).column, "work");

  const needsReview = row({
    ...obs,
    pr: { ...pr, draft: true, ciState: "success" },
    completion: "unknown",
    completionReason: "統括役が現行headの独立レビューを確認",
  });

  assert.equal(needsReview.column, "work");
  assert.equal(needsReview.priority[0], "統括確認待ち");
  assert.equal(needsReview.summary, "統括役が現行headの独立レビューを確認");
  assert.equal(
    row({ ...needsReview.item.observation, handoff: { state: "stopped" } }).column,
    "stopped",
  );
  assert.equal(
    row({ ...needsReview.item.observation, handoff: { state: "delivery_unknown" } }).column,
    "stopped",
  );
});

test("stale labels use each source's own timestamp", () => {
  const time = "2026-04-05T08:00:00Z";
  const r = row({
    worker: { ...worker, status: "active" },
    workerError: "error",
    workerChecked: time,
    review: { stage: "確認", status: "waiting" },
    reviewChecked: time,
    reviewError: "error",
    pr: { ...pr, draft: true, ciStale: true, ciChecked: time },
  });

  assert.match(r.status, /時点のCI結果/);
  assert.match(r.status, /時点のレビュー/);
  assert.match(r.status, /時点の担当の状態/);
  assert.doesNotMatch(r.status, /時点のPRの状態/);
  assert.deepEqual(displayed(r.item), { pr: pr.url, worker: "worker", head: null, base: null });
});
