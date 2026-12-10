import { relative } from "node:path";
import { fileURLToPath } from "node:url";

const releaseFixture = fileURLToPath(
  new URL("../release/support/release-fixture.ts", import.meta.url),
);

export default async function* requiredTests(events) {
  const skipped = [];
  for await (const { type, data } of events) {
    if (type !== "test:pass" && type !== "test:fail") continue;
    if (!data.skip && !data.todo) continue;
    if (
      process.platform === "win32" &&
      data.skip === "POSIX-only release command shims" &&
      !data.todo &&
      data.file &&
      relative(releaseFixture, data.file) === ""
    )
      continue;
    skipped.push(data.name);
  }
  if (skipped.length) {
    // Throw after the stream drains so the rest of the suite still runs.
    throw new Error(`Required test skipped: ${skipped.join(", ")}`);
  }
  yield "Required test gate: no skipped required cases.\n";
}
