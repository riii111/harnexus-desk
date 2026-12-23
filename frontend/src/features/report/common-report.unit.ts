import assert from "node:assert/strict";
import { test } from "node:test";

import { project, taskKey, type CommonTask } from "./common-report.ts";
import { describe } from "./report.ts";

const task: CommonTask = {
  identity: { parentThreadId: "parent", generation: "generation", taskId: "research" },
  title: "調査",
  group: "案件",
  goal: "調べる",
  progress: "進行中",
  artifacts: [],
  validation: [],
  blocker: null,
  nextActor: "coordinator",
  updatedAt: "2026-01-01T00:00:00Z",
  revision: "sha256:fixture",
  completion: { target: "research", claimed: "完了", verified: false },
  questions: [],
  pullRequests: [],
};

test("parent-only work is shown without an issue and does not infer verification from a claim", () => {
  const state = project({ version: 1, tasks: [task] });

  assert.equal(state.items[0].key, taskKey(task.identity));
  assert.equal(describe(state, state.items[0]).column, "work");
  assert.notEqual(state.items[0].observation?.completion, "verified");
});

test("questions take priority and multiple PRs remain in the graph", () => {
  const state = project({
    version: 1,
    tasks: [
      {
        ...task,
        questions: [
          {
            id: "q",
            text: "選ぶ",
            kind: "decision",
            recipient: "person",
            options: [{ text: "A" }],
          },
        ],
        pullRequests: [
          { url: "https://github.com/a/b/pull/1" },
          { url: "https://github.com/a/b/pull/2", dependsOn: ["https://github.com/a/b/pull/1"] },
        ],
      },
    ],
  });

  assert.equal(describe(state, state.items[0]).column, "self");
  assert.equal(state.prGraph?.length, 2);
  assert.deepEqual(state.prGraph?.[1].dependsOn, ["https://github.com/a/b/pull/1"]);
});

test("identity distinguishes generations and delimiter-containing IDs", () => {
  assert.notEqual(taskKey(task.identity), taskKey({ ...task.identity, generation: "next" }));
  assert.notEqual(
    taskKey({ parentThreadId: "a:b", generation: "c", taskId: "d" }),
    taskKey({ parentThreadId: "a", generation: "b:c", taskId: "d" }),
  );
});

test("a merged PR does not turn an unverified common report into a verified outcome", () => {
  const state = project({
    version: 1,
    tasks: [
      {
        ...task,
        nextActor: "none",
        pullRequests: [{ url: "https://github.com/a/b/pull/1", snapshot: { state: "MERGED" } }],
      },
    ],
  });

  assert.notEqual(describe(state, state.items[0]).column, "done");
});

test("common and morning observations agree on the next lane for equivalent inputs", () => {
  const common = project({
    version: 1,
    tasks: [
      {
        ...task,
        nextActor: "none",
        completion: { target: "research", claimed: "完了", verified: true },
      },
    ],
  });
  const item = common.items[0];
  const legacyItem = {
    key: "manual:example",
    group: item.group,
    title: item.title,
    observation: {
      worker: { thread: "worker", turnId: "turn", status: "idle" },
      question: null,
      completion: "verified",
    },
  };
  const legacy = { ...common, readOnly: false, items: [legacyItem] };

  assert.equal(describe(common, item).column, describe(legacy, legacyItem).column);
});

test("an unrecognized snapshot URL cannot replace the validated PR URL", () => {
  const first = "https://github.com/a/b/pull/1";
  const second = "https://github.com/a/b/pull/2";
  const state = project({
    version: 1,
    tasks: [
      {
        ...task,
        pullRequests: [
          { url: first, snapshot: { state: "OPEN", url: second } as { state: string } },
          { url: second },
        ],
      },
    ],
  });

  assert.equal(state.items[0].observation?.pr?.url, first);
  assert.deepEqual(state.items[0].common?.pullRequests, [first, second]);
  assert.deepEqual(
    state.prGraph?.map((entry) => entry.url),
    [first, second],
  );
});

test("all PRs determine the lane and surface conflicts and CI failures regardless of order", () => {
  const ready = {
    url: "https://github.com/a/b/pull/1",
    snapshot: { state: "OPEN", ci: "CI成功", merge: "CLEAN" },
  };
  const failing = {
    url: "https://github.com/a/b/pull/2",
    snapshot: { state: "OPEN", ci: "CI失敗", merge: "DIRTY" },
  };
  for (const pullRequests of [
    [ready, failing],
    [failing, ready],
  ]) {
    const state = project({ version: 1, tasks: [{ ...task, nextActor: "none", pullRequests }] });
    const row = describe(state, state.items[0]);

    assert.equal(row.column, "stopped");
    assert.equal(row.conflict, true);
    assert.equal(row.ciFailure?.url, failing.url);
    assert.match(row.status, /CI失敗/);
    assert.match(row.status, /競合/);
  }
});

test("merged PRs do not block a remaining mergeable PR or imply verification", () => {
  const merged = {
    url: "https://github.com/a/b/pull/1",
    snapshot: { state: "MERGED", ci: "CI失敗", merge: "DIRTY" },
  };
  const open = {
    url: "https://github.com/a/b/pull/2",
    snapshot: { state: "OPEN", ci: "CI成功", merge: "CLEAN" },
  };
  const otherOpen = { ...merged, snapshot: { state: "OPEN", ci: "CI成功", merge: "CLEAN" } };
  const bothOpen = project({
    version: 1,
    tasks: [{ ...task, nextActor: "none", pullRequests: [otherOpen, open] }],
  });

  assert.equal(describe(bothOpen, bothOpen.items[0]).column, "ci");

  for (const pullRequests of [
    [merged, open],
    [open, merged],
  ]) {
    const state = project({ version: 1, tasks: [{ ...task, nextActor: "none", pullRequests }] });
    const row = describe(state, state.items[0]);

    assert.equal(row.column, "ci");
    assert.equal(row.summary, "CI成功");
    assert.equal(row.conflict, false);
    assert.equal(row.ciFailure, undefined);
  }
  const state = project({
    version: 1,
    tasks: [{ ...task, nextActor: "none", pullRequests: [merged] }],
  });

  assert.equal(describe(state, state.items[0]).column, "stopped");
});

test("the next actor distinguishes person and coordinator work without a question", () => {
  for (const [nextActor, column] of [
    ["person", "self"],
    ["coordinator", "work"],
  ] as const) {
    const state = project({ version: 1, tasks: [{ ...task, nextActor }] });

    assert.equal(describe(state, state.items[0]).column, column);
  }
});
