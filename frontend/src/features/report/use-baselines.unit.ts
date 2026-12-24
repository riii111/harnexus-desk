import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import type { CommonReport } from "../../shared/api/report.ts";
import { project } from "./common-report.ts";
import { changes, mergeBaselines, snapshots } from "./use-baselines.ts";

const report = JSON.parse(
  readFileSync("../tests/fixtures/common-report/report.json", "utf8"),
) as CommonReport;
const first = project(report).items[0];
const url = first.pullRequests[0].url;
const other = { ...first, identity: { ...first.identity, taskId: "other" }, questions: [] };

test("compares reported questions per task and preserves siblings across individual confirmations", () => {
  const original = snapshots([first, other], url)[0];

  assert.deepEqual(changes(original, snapshots([other, first], url)[0]), []);

  const failed = { ...first, questions: [], coverage: { questions: "unavailable" } };

  assert.deepEqual(changes(original, snapshots([failed, other], url)[0]), []);

  const empty = { ...first, questions: [] };

  assert.match(changes(original, snapshots([empty, other], url)[0])[0], /質問: .* → 質問なし/);

  const updatedOther = { ...other, questions: first.questions };
  const merged = mergeBaselines([original], snapshots([updatedOther], url))[0];

  assert.deepEqual(changes(merged, snapshots([updatedOther, first], url)[0]), []);
  assert.equal(merged.questions.length, 2);
});
