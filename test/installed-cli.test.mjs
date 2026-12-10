import { describe } from "node:test";

// Cases share one installed package but use isolated homes and launch directories.
// Bound concurrency so Windows ACL checks do not serialize the suite.
describe("installed CLI and Worker contract", { concurrency: 4 }, async () => {
  await import("./cli-cases.mjs");
});
