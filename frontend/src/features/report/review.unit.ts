import assert from "node:assert/strict";
import { test } from "node:test";

import type { CommonTask, PrGraphEntry } from "../../shared/api/report.ts";
import { project } from "./common-report.ts";
import { describe } from "./report.ts";
import { reviewEntries } from "./review.ts";

const url = (n: number) => `https://github.com/example/repo/pull/${n}`;
const pr = (n: number, dependsOn: string[] = []): PrGraphEntry => ({
  url: url(n),
  dependsOn,
  snapshot: { state: "OPEN", ci: "CI失敗" },
});
const task = (id: string, pulls: PrGraphEntry[], question = false): CommonTask => ({
  identity: { parentThreadId: "parent", generation: "one", taskId: id },
  title: id,
  group: "project",
  goal: "goal",
  progress: "working",
  artifacts: [],
  validation: [],
  blocker: null,
  nextActor: "worker",
  updatedAt: null,
  revision: id,
  completion: { target: "draft_pr", claimed: "working", verified: false },
  questions: question
    ? [{ id: "question", recipient: "person", kind: "decision", text: "選ぶ" }]
    : [],
  pullRequests: pulls,
});

test("groups shared PRs, ranks direct dependents once, and keeps working CI failures separate", () => {
  const state = project({
    version: 1,
    tasks: [
      task("first", [pr(1)], true),
      task("more", [pr(2), pr(3, [url(2)]), pr(4, [url(2)])], true),
      task("shared", [pr(2)], true),
      task("working", [pr(5)]),
      task("consultation", [], true),
    ],
  });
  const entries = reviewEntries(
    state.items.map((item) => describe(state, item)),
    state.prGraph,
  );

  assert.equal(entries[0].url, url(2));
  assert.equal(entries[0].rows.length, 2);
  assert.deepEqual(
    entries[0].dependents.map((entry) => entry.url),
    [url(3), url(4)],
  );
  assert.equal(entries.find((entry) => entry.url === url(5))?.section, "work");
  assert.equal(entries.find((entry) => entry.url === url(3))?.section, "work");
  assert.equal(entries.find((entry) => entry.title === "consultation")?.section, "consultation");
});

test("keeps question order stable when dependency information is unavailable", () => {
  const state = project({
    version: 1,
    tasks: [
      task("first", [pr(1)], true),
      task("second", [pr(2)], true),
      task("unknown", [{ url: url(3), error: "unavailable", dependsOn: [url(2)] }]),
    ],
  });
  const entries = reviewEntries(
    state.items.map((item) => describe(state, item)),
    state.prGraph,
  );

  assert.deepEqual(
    entries.slice(0, 2).map((entry) => entry.url),
    [url(1), url(2)],
  );
  assert.equal(entries[2].section, "unknown");
});
