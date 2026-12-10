import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createPlatformAdapter } from "../../dist/adapter.js";

const adapter = await createPlatformAdapter({ mcpUrl: process.argv[2] });
const controller = new AbortController();
const { handle } = await adapter.resumeSession({
  cwd: process.cwd(),
  label: "Worker",
  command: "t3 resume worker",
  nativeSessionReference: "worker",
  signal: controller.signal,
});
const mode = process.argv[3];
const events = [];
const unsubscribe = await adapter.subscribeSessionEvents(handle, (event) =>
  events.push(event.type),
);
try {
  // Initial idle/stale interruption must not trigger Core recovery.
  await delay(650);
  assert.deepEqual(events, []);
  const send = (id) =>
    adapter.sendMessage(handle, {
      messageId: id,
      assignmentId: "assignment",
      text: id,
    });
  if (mode) {
    if (mode === "unsubscribe") {
      await unsubscribe();
      await unsubscribe();
    } else if (mode === "revoke") {
      controller.abort();
    } else if (mode === "dispose") {
      await adapter.dispose();
    } else {
      await adapter.closeSession(handle);
    }
    await writeFile("observation-stopped", "");
    await assert.rejects(send("after-stop"));
    await delay(650);
    assert.deepEqual(events, []);
    if (mode === "unsubscribe" || mode === "revoke")
      await adapter.closeSession(handle);
  } else {
    await send("first");
    async function expectEvents(expected) {
      const deadline = Date.now() + 15_000;
      while (events.length < expected.length && Date.now() < deadline)
        await delay(25);
      assert.deepEqual(events, expected);
    }
    await expectEvents(["input_ready"]);
    await send("second");
    await expectEvents(["input_ready", "input_ready"]);
    await expectEvents(["input_ready", "input_ready", "session_closed"]);
    await unsubscribe();
    await unsubscribe();
    await assert.rejects(send("after-unsubscribe"));
    await adapter.dispose();
    await assert.rejects(send("after-dispose"));
  }
} finally {
  await adapter.dispose();
}
