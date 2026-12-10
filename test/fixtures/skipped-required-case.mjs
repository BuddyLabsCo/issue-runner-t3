import test from "node:test";
import { posixTest } from "../release/support/release-fixture.ts";

const scenario = process.env.REQUIRED_TEST_FIXTURE;
if (scenario === "posix fixture") {
  posixTest("POSIX release fixture", () => {});
} else
  test(
    "required scenario",
    {
      skip:
        scenario === "release skip"
          ? "POSIX-only release command shims"
          : scenario === "skip",
      todo: scenario === "todo",
    },
    () => {},
  );
