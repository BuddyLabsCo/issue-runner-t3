import assert from "node:assert/strict";
import { createPlatformAdapter } from "../../dist/adapter.js";

const [endpoint, scenario] = process.argv.slice(2);
const adapter = await createPlatformAdapter({ mcpUrl: endpoint });
const start = () =>
  adapter.startSession({
    command: "t3 start --provider codex --model test",
    cwd: process.cwd(),
    label: "test",
    signal: new AbortController().signal,
  });
if (scenario === "wrong-project") {
  await assert.rejects(start(), /unverified threadId: "task"/);
} else if (scenario === "malformed-thread") {
  await assert.rejects(start(), (error) => {
    assert.ok(
      error.message.includes('unverified threadId: "task\\n\\u001b[31m"'),
    );
    return true;
  });
} else if (scenario === "credential-thread") {
  await assert.rejects(start(), (error) => {
    assert.match(error.message, /Cannot complete an authenticated MCP/);
    assert.doesNotMatch(error.message, /disposable-/);
    return true;
  });
} else if (scenario === "lost-launch") {
  await assert.rejects(start(), /Cannot complete an authenticated MCP/);
} else {
  const { handle } = await start();
  await assert.rejects(
    adapter.sendMessage(handle, {
      messageId: "core-message",
      assignmentId: "assignment",
      text: "Test",
    }),
    /acknowledge|Cannot complete an authenticated MCP/,
  );
}
await adapter.dispose();
