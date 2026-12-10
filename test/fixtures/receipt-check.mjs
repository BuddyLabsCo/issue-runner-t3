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
if (scenario === "wrong-project" || scenario === "lost-launch") {
  await assert.rejects(
    start(),
    /acknowledge|Cannot complete an authenticated MCP/,
  );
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
