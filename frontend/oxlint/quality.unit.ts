import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

function fixture(t: TestContext, source: string) {
  const dir = mkdtempSync(join(tmpdir(), "desk-lint-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "example.spec.tsx");
  writeFileSync(file, source);

  return file;
}

test("spacing preserves comments and keeps consecutive assertions together", (t) => {
  const file = fixture(
    t,
    `const button = page.getByRole("button"); // setup
// trigger
await button.click();
await expect(button).toBeDisabled();
expect(count).toBe(1);
`,
  );

  const result = spawnSync("node_modules/.bin/oxlint", ["-c", ".oxlintrc.json", "--fix", file], {
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(
    readFileSync(file, "utf8"),
    `const button = page.getByRole("button"); // setup

// trigger
await button.click();

await expect(button).toBeDisabled();
expect(count).toBe(1);
`,
  );
});

test("components cannot import aliased effects or access them via React", (t) => {
  const file = fixture(
    t,
    `import React, { useEffect as effect } from "react";

export const hooks = [effect, React.useLayoutEffect];
`,
  );

  const result = spawnSync(
    "node_modules/.bin/oxlint",
    ["-c", ".oxlintrc.json", "-f", "unix", file],
    {
      encoding: "utf8",
    },
  );

  assert.equal(result.status, 1);
  assert.match(result.stdout, /no-restricted-imports/);
  assert.match(result.stdout, /no-restricted-properties/);
});
