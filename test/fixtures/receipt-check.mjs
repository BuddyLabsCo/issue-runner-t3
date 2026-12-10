import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
const { createPlatformAdapter } = await import(
  process.env.TEST_ADAPTER_ENTRY
    ? pathToFileURL(process.env.TEST_ADAPTER_ENTRY).href
    : "../../dist/adapter.js"
);

const [
  endpoint,
  scenario,
  command = "t3 start --provider codex --model test --option effort=high --option speed=fast",
] = process.argv.slice(2);
const adapter = await createPlatformAdapter({ mcpUrl: endpoint });
const start = () =>
  adapter.startSession({
    command,
    cwd: process.cwd(),
    label: "test",
    signal: new AbortController().signal,
  });
if (scenario === "invalid-profile") {
  await assert.rejects(start(), /Expected t3 start/);
} else if (scenario === "wrong-project") {
  await assert.rejects(
    start(),
    /unverified threadId: "task".*acknowledge an idle Worker Thread launch/,
  );
} else if (scenario === "malformed-thread") {
  await assert.rejects(start(), (error) => {
    assert.match(error.message, /acknowledge an idle Worker Thread launch/);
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
} else if (scenario.startsWith("launch-")) {
  await assert.rejects(start(), (error) => {
    assert.match(error.message, /acknowledge an idle Worker Thread launch/);
    console.log(error.message);
    return true;
  });
} else if (scenario === "foreign-cwd") {
  await assert.rejects(start(), /not belong to the T3 Project/);
} else if (scenario === "wrong-worktree") {
  await assert.rejects(start(), /Worktree/);
} else if (scenario === "wrong-read-id") {
  await assert.rejects(start(), /invalid thread identity/);
} else if (["child-thread", "wrong-model"].includes(scenario)) {
  await assert.rejects(start(), /idle top-level Worker Thread/);
} else if (scenario === "lost-launch") {
  await assert.rejects(start(), /Cannot complete an authenticated MCP/);
} else {
  const { handle } = await start();
  const message = {
    messageId: "core-message",
    assignmentId: "assignment",
    text: "Test",
  };
  if (scenario.startsWith("valid-")) {
    await adapter.sendMessage(handle, message);
  } else {
    await assert.rejects(
      adapter.sendMessage(handle, message),
      /acknowledge|Cannot complete an authenticated MCP|Worktree/,
    );
  }
  await assert.rejects(
    adapter.sendMessage(handle, message),
    /already submitted/,
  );
}
await adapter.dispose();
