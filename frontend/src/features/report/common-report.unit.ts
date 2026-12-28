import assert from "node:assert/strict";
import { test } from "node:test";

import type { CommonTask } from "../../shared/api/report.ts";
import { boardRow } from "./board.ts";
import { project, taskKey } from "./common-report.ts";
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
  assert.equal(state.items[0].completion.verified, false);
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

  assert.equal(state.items[0].pulls[0].url, first);
  assert.deepEqual(
    state.items[0].pullRequests.map((pr) => pr.url),
    [first, second],
  );
  assert.deepEqual(
    state.prGraph?.map((entry) => entry.url),
    [first, second],
  );
});

const approved = {
  state: "OPEN",
  draft: false,
  ci: "CI成功",
  ciState: "success",
  reviewDecision: "APPROVED",
  unresolvedThreads: 0,
  merge: "CLEAN",
};

test("all PRs determine the lane and surface conflicts and CI failures regardless of order", () => {
  const ready = {
    url: "https://github.com/a/b/pull/1",
    dependsOn: [],
    snapshot: approved,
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

    assert.equal(row.column, "self");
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
    dependsOn: [],
    snapshot: approved,
  };
  const otherOpen = {
    ...merged,
    dependsOn: [],
    snapshot: approved,
  };
  const bothOpen = project({
    version: 1,
    tasks: [{ ...task, nextActor: "none", pullRequests: [otherOpen, open] }],
  });

  assert.equal(describe(bothOpen, bothOpen.items[0]).column, "merge");

  for (const pullRequests of [
    [merged, open],
    [open, merged],
  ]) {
    const state = project({ version: 1, tasks: [{ ...task, nextActor: "none", pullRequests }] });
    const row = describe(state, state.items[0]);

    assert.equal(row.column, "merge");
    assert.match(row.summary, /GitHubで必須チェック/);
    assert.equal(row.conflict, false);
    assert.equal(row.ciFailure, undefined);
  }
  const state = project({
    version: 1,
    tasks: [{ ...task, nextActor: "none", pullRequests: [merged] }],
  });

  assert.equal(describe(state, state.items[0]).column, "work");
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

test("coverage remains visible when no tasks are returned", () => {
  const state = project({
    version: 1,
    tasks: [],
    coverage: {
      parentTasks: "unknown",
    },
  });

  assert.equal(state.items.length, 0);
  assert.match(state.warnings?.join(" ") || "", /全体は未確認/);
});

test("next actor and lane reflect waiting and verified observations", () => {
  for (const scenario of [
    { actor: "person", verified: false, question: "選ぶ", column: "self" },
    { actor: "none", verified: true, question: null, column: "done" },
  ] as const) {
    const questions = scenario.question
      ? [
          {
            id: "q",
            text: scenario.question,
            kind: "decision" as const,
            recipient: "person" as const,
          },
        ]
      : [];
    const common = project({
      version: 1,
      tasks: [
        {
          ...task,
          nextActor: scenario.actor,
          questions,
          completion: { target: "research", claimed: "完了", verified: scenario.verified },
        },
      ],
    });

    assert.equal(common.items[0].actor, scenario.actor === "person" ? "本人" : "なし");
    assert.equal(describe(common, common.items[0]).column, scenario.column);
  }
});

test("unverified research without a blocker remains pending rather than stopped", () => {
  const state = project({
    version: 1,
    tasks: [
      {
        ...task,
        nextActor: "none",
        blocker: "",
        completion: { target: "research", claimed: "完了", verified: false },
      },
    ],
  });
  const row = describe(state, state.items[0]);

  assert.equal(row.column, "work");
  assert.equal(row.priority[0], "統括確認待ち");

  const stopped = project({
    version: 1,
    tasks: [{ ...task, nextActor: "none", blocker: "担当が停止" }],
  });

  assert.equal(describe(stopped, stopped.items[0]).column, "self");
});

test("missing claims stay with the coordinator while real refusals and questions remain visible", () => {
  const missing = {
    ...task,
    nextActor: "unknown" as const,
    blocker: "完了申告と根拠は未記録",
    coverage: { claims: "unavailable", questions: "unavailable" },
  };
  const state = project({
    version: 1,
    tasks: [
      missing,
      { ...missing, blocker: null },
      { ...missing, blocker: "起動拒否の履歴あり。完了申告と根拠は未記録" },
      { ...missing, questions: [{ id: "q", recipient: "person", kind: "decision", text: "選ぶ" }] },
      { ...task, nextActor: "worker", blocker: "担当が停止" },
      { ...task, nextActor: "coordinator", blocker: "統括役が確認" },
      { ...task, nextActor: "unknown", blocker: "担当が停止" },
    ],
  });

  assert.deepEqual(
    state.items.map((item) => describe(state, item).column),
    ["work", "work", "self", "self", "work", "work", "self"],
  );
  assert.match(state.items[0].report, /担当の申告は未確認/);
});

test("Crew PR dependencies determine merge readiness and missing dependencies remain unknown", () => {
  const parent = { url: "https://github.com/a/b/pull/1", dependsOn: [], snapshot: approved };
  const child = {
    url: "https://github.com/a/b/pull/2",
    dependsOn: [parent.url],
    snapshot: approved,
  };
  const state = project({
    version: 1,
    tasks: [
      { ...task, nextActor: "none", pullRequests: [parent] },
      { ...task, nextActor: "none", pullRequests: [child] },
      {
        ...task,
        nextActor: "none",
        pullRequests: [{ ...child, url: "https://github.com/a/b/pull/3", dependsOn: undefined }],
      },
    ],
  });

  assert.deepEqual(
    state.items.map((item) => describe(state, item).column),
    ["merge", "work", "work"],
  );
});

test("a verified draft needs opening unless someone is still working or waiting for a decision", () => {
  const draft: CommonTask = {
    ...task,
    nextActor: "none",
    completion: { target: "draft_pr", verified: true, claimed: "作成済み" },
    pullRequests: [
      { url: "https://github.com/a/b/pull/1", snapshot: { state: "OPEN", draft: true } },
    ],
  };
  const state = project({
    version: 1,
    tasks: [
      draft,
      { ...draft, nextActor: "worker" },
      { ...draft, questions: [{ id: "q", kind: "decision", recipient: "person", text: "選ぶ" }] },
    ],
  });

  assert.deepEqual(
    state.items.map((item) => {
      const row = describe(state, item);

      return [row.column, row.priority[0]];
    }),
    [
      ["self", "Open待ち"],
      ["work", "進行中"],
      ["self", "判断待ち"],
    ],
  );
});

test("Crew review evidence must match the current PR for merge readiness", () => {
  const url = "https://github.com/a/b/pull/1";
  const snapshot = { state: "OPEN", head: "abc", draft: false, merge: "CLEAN", ci: "CI成功" };
  const pr = {
    head: "abc",
    state: "OPEN",
    draft: false,
    mergeState: "CLEAN",
    checks: { required: 1, passed: 1, failed: 0, pending: 0 },
    reviewDecision: "APPROVED",
    unresolvedThreads: 0,
  };
  for (const change of [
    {},
    { head: "old" },
    { checks: undefined },
    { checks: { ...pr.checks, pending: 1 } },
    { reviewDecision: "REVIEW_REQUIRED" },
    { unresolvedThreads: 1 },
  ]) {
    const state = project({
      version: 1,
      tasks: [
        {
          ...task,
          nextActor: "none",
          pullRequests: [
            {
              url,
              dependsOn: [],
              snapshot: { ...snapshot, ciState: "checks" in change ? "success" : undefined },
            },
          ],
          observations: [{ url, observation: { pr: { ...pr, ...change } } }],
        },
      ],
    });

    assert.equal(
      describe(state, state.items[0]).column,
      Object.keys(change).length ? "work" : "merge",
    );
  }
});

test("board separates a verified goal from a later conflict and the person asked to act", () => {
  const state = project({
    version: 1,
    tasks: (["worker", "person"] as const).map((nextActor) => ({
      ...task,
      nextActor,
      completion: { target: "draft_pr", verified: true, claimed: "作成済み" },
      pullRequests: [
        {
          url: "https://github.com/a/b/pull/1",
          snapshot: { state: "OPEN", draft: true, merge: "DIRTY" },
        },
      ],
    })),
  });
  const rows = state.items.map((item) => boardRow(describe(state, item)));

  assert.deepEqual(
    rows.map((row) => [row.lane, row.action, row.item.completion.verified]),
    [
      ["self", "担当が対応中", true],
      ["self", "本人の操作待ち", true],
    ],
  );
});

test("only current individual successes establish board CI even when the aggregate passed", () => {
  const url = "https://github.com/a/b/pull/1";
  const snapshot = { state: "OPEN", head: "abc", draft: true, ci: "CI成功" };
  const runs = [
    { head: "abc", states: ["SUCCESS"] },
    { head: "old", states: ["SUCCESS"] },
    { head: "abc", states: ["SKIPPED"] },
    { head: "abc", states: ["FAILURE"] },
    { head: "abc", states: [] },
    undefined,
  ];
  const state = project({
    version: 1,
    tasks: runs.map((runChecks) => ({
      ...task,
      validation: ["CI成功"],
      pullRequests: [{ url, snapshot, runChecks }],
    })),
  });

  assert.deepEqual(
    state.items.map((item) => boardRow(describe(state, item)).checks[0].ci),
    ["CI成功", "CI未確認", "CIスキップあり", "CI失敗", "CI未確認", "CI未確認"],
  );
});

test("a failure outside required checks takes precedence over a merge candidate on the board", () => {
  const state = project({
    version: 1,
    tasks: [
      {
        ...task,
        nextActor: "none",
        pullRequests: [
          {
            url: "https://github.com/a/b/pull/1",
            dependsOn: [],
            snapshot: { ...approved, head: "abc" },
            runChecks: { head: "abc", states: ["SUCCESS", "FAILURE"] },
          },
        ],
      },
    ],
  });
  const row = boardRow(describe(state, state.items[0]));

  assert.equal(row.lane, "self");
  assert.equal(row.action, "CIの修正待ち");
});
