import assert from "node:assert/strict";
import { createPlatformAdapter } from "../../dist/adapter.js";

const [endpoint, expectedError] = process.argv.slice(2);
const adapter = await createPlatformAdapter({ mcpUrl: endpoint });
const resume = () =>
  adapter.resumeSession({
    cwd: process.cwd(),
    label: "issue-42 fix review r1",
    command: "t3 resume saved-thread",
    nativeSessionReference: "saved-thread",
    signal: new AbortController().signal,
  });
if (expectedError) {
  await assert.rejects(resume(), new RegExp(expectedError, "i"));
} else {
  const { handle, nativeSessionReference } = await resume();
  assert.equal(nativeSessionReference, "saved-thread");
  await adapter.sendMessage(handle, {
    messageId: "core-message",
    assignmentId: "assignment",
    text: "Review fix",
  });
}
await adapter.dispose();
