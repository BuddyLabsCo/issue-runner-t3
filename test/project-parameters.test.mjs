import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

test("every parameter defined in project.md is used by the Skill", async () => {
  const root = join(import.meta.dirname, "../skills/issue-runner-t3");
  const project = join("references", "project.md");
  const definitions = await readFile(join(root, project), "utf8");
  const unused = new Set(
    Array.from(definitions.matchAll(/^- `(\w+)`/gm), (match) => match[1]),
  );
  assert.ok(unused.size, "No parameters found in project.md");
  for (const file of await readdir(root, { recursive: true })) {
    if (file === project || !file.endsWith(".md")) continue;
    const text = await readFile(join(root, file), "utf8");
    for (const name of unused) {
      if (text.includes(`<${name}>`)) unused.delete(name);
    }
  }
  assert.equal(
    unused.size,
    0,
    `Unused project parameters: ${[...unused].join(", ")}`,
  );
});
