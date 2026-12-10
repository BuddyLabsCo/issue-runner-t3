import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { createPlatformAdapter } from "../../dist/adapter.js";

const [endpoint, handoff] = process.argv.slice(2);
const adapter = await createPlatformAdapter({ mcpUrl: endpoint });
const { handle, nativeSessionReference } = await adapter.startSession({
  cwd: process.cwd(),
  label: "test",
  command: "t3 start --provider codex --model test",
  signal: new AbortController().signal,
});
assert.equal(nativeSessionReference, "task");
const message = {
  messageId: "core-message",
  assignmentId: "assignment",
  text: `Handoff path: ${handoff}`,
};
await adapter.sendMessage(handle, message);
await assert.rejects(
  adapter.sendMessage(handle, message),
  /already submitted.*acknowledged/,
);
await assert.rejects(stat(handoff), { code: "ENOENT" });
await assert.rejects(
  adapter.closeSession(handle),
  /Cannot archive a T3 thread/,
);
await adapter.dispose();
