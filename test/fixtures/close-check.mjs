import assert from "node:assert/strict";
import { createPlatformAdapter } from "../../dist/adapter.js";

const [endpoint, ...errors] = process.argv.slice(2);
const adapter = await createPlatformAdapter({ mcpUrl: endpoint });
const { handle, nativeSessionReference } = await adapter.startSession({
  cwd: process.cwd(),
  label: "test",
  command: "t3 start --provider codex --model test",
  signal: new AbortController().signal,
});
assert.equal(nativeSessionReference, "task");
for (const error of errors)
  await assert.rejects(adapter.closeSession(handle), new RegExp(error));
await adapter.closeSession(handle);
await adapter.closeSession(handle);
await adapter.dispose();
