import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

function runFixture(scenario) {
  const env = { ...process.env, REQUIRED_TEST_FIXTURE: scenario };
  // The fixture needs its own test runner rather than inheriting this one.
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(
    process.execPath,
    [
      "--test",
      "--test-reporter=spec",
      "--test-reporter=./test/fixtures/required-tests-reporter.mjs",
      "--test-reporter-destination=stdout",
      "--test-reporter-destination=stderr",
      fileURLToPath(
        new URL("./fixtures/skipped-required-case.mjs", import.meta.url),
      ),
    ],
    {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env,
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  assert.equal(result.error, undefined);
  return result;
}

for (const scenario of ["skip", "todo", "release skip"]) {
  test(`the required test gate rejects a ${scenario} in required coverage`, () => {
    const result = runFixture(scenario);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Required test skipped: required scenario/);
  });
}

test("the required test gate passes completed required coverage", () => {
  const result = runFixture("pass");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /no skipped required cases/);
});

test("the required test gate preserves the POSIX-only release fixture exemption", () => {
  const result = runFixture("posix fixture");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /no skipped required cases/);
});
