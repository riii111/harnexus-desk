import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

test("Oxlint rejects reverse imports and direct dependencies between pages or features", (t) => {
  const sources = {
    pages: [
      'import "../../features/report/report";',
      'import "../../shared/ui/button";',
      'export * from "../picker/main";',
    ],
    features: [
      'import "./local";',
      'import "../../shared/lib/short-time";',
      'import type { Row } from "./nested/../../report/report";',
      'export { Detail } from "../../pages/morning/detail";',
    ],
    shared: [
      'import "../ui/button";',
      'void import("/src/features/report/report");',
      'import "../../pages/morning/main";',
    ],
  };
  const files = Object.entries(sources).map(([layer, lines]) => {
    const dir = mkdtempSync(join("src", layer, "lint-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "example.ts");
    writeFileSync(file, lines.join("\n"));

    return file;
  });

  const result = spawnSync(
    "node_modules/.bin/oxlint",
    ["-A", "all", "-D", "layers/dependencies", "-f", "unix", ...files],
    { encoding: "utf8" },
  );

  assert.equal(result.status, 1, result.stdout + result.stderr);

  const violations = result.stdout
    .split("\n")
    .filter((line) => line.includes("layers(dependencies)"))
    .map((line) => line.split(":").slice(0, 2).join(":"));

  assert.deepEqual(
    violations.sort(),
    [`${files[0]}:3`, `${files[1]}:3`, `${files[1]}:4`, `${files[2]}:2`, `${files[2]}:3`].sort(),
  );
});
