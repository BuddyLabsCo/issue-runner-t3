import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile, rename } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createPlatformAdapter } from "../../dist/adapter.js";

async function waitFor(predicate, description) {
  const deadline = Date.now() + 15_000;
  while (!predicate() && Date.now() < deadline) await delay(20);
  assert.ok(predicate(), description);
}

async function phase(name) {
  await writeFile("phase.tmp", name);
  // Windows can reject replacement while the endpoint is reading the old phase.
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      await rename("phase.tmp", "phase");
      return;
    } catch (error) {
      if (error.code !== "EPERM" || Date.now() >= deadline) throw error;
      await delay(20);
    }
  }
}

const observed = (name, view, count = 1) =>
  waitFor(
    () => existsSync(`${name}-${view}-${count}`),
    `${name}: ${view} ${count}`,
  );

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
await phase(mode ? "stop" : "stale");
const unsubscribe = await adapter.subscribeSessionEvents(handle, (event) =>
  events.push(event.type),
);
const send = (id) =>
  adapter.sendMessage(handle, {
    messageId: id,
    assignmentId: "assignment",
    text: id,
  });
async function expectEvents(expected) {
  await waitFor(() => events.length >= expected.length, expected.join(", "));
  assert.deepEqual(events, expected);
}
try {
  if (mode) {
    await send("first");
    await observed("stop", "in-flight");
    if (mode === "close") await writeFile("explicit-close", "");
    const stopping =
      mode === "unsubscribe"
        ? unsubscribe()
        : mode === "revoke"
          ? (controller.abort(), Promise.resolve())
          : mode === "dispose"
            ? adapter.dispose()
            : adapter.closeSession(handle);
    await writeFile("observation-stopped", "");
    await stopping;
    if (mode === "unsubscribe") await unsubscribe();
    await assert.rejects(send("after-stop"));
    await delay(650);
    assert.deepEqual(events, []);
    if (mode === "unsubscribe" || mode === "revoke") {
      await writeFile("explicit-close", "");
      await adapter.closeSession(handle);
    }
  } else {
    // Hold each condition for multiple complete polls, independently of read order.
    async function blocked(name, views = [], expected = []) {
      await phase(name);
      await observed(name, "activity", 2);
      for (const view of views) await observed(name, view);
      assert.deepEqual(events, expected, name);
    }
    await observed("stale", "activity", 2);
    assert.deepEqual(events, []);
    await phase("queued");
    await send("first");
    await blocked("queued");
    await blocked("unknown");
    await blocked("query-error");
    await blocked("auth-error");
    await blocked("transport-error");
    await blocked("pending");
    await blocked("background");
    await blocked("wait");
    await blocked("queue", ["queue"]);
    await blocked("race", ["queue", "messages"]);
    await blocked("marker", ["queue", "messages"]);
    await blocked("page-outage", ["queue", "messages", "older-200"]);
    await blocked("older-marker", [
      "queue",
      "messages",
      "older-200",
      "older-100",
    ]);
    await phase("rollover");
    await expectEvents(["input_ready"]);
    await observed("rollover", "older-100");
    // The second receipt appears terminal only while a newer Turn is active.
    await phase("second-active");
    await send("second");
    await blocked("second-active", [], ["input_ready"]);
    await phase("cached-rollover");
    await expectEvents(["input_ready", "input_ready"]);
    // The third receipt settles unseen during an outage and rolls out of the projection.
    await phase("third-queued");
    await send("third");
    const readyTwice = ["input_ready", "input_ready"];
    await blocked("third-queued", [], readyTwice);
    await blocked("third-outage", [], readyTwice);
    await blocked("lookup-incomplete", [], readyTwice);
    await blocked("lookup-unordered", [], readyTwice);
    for (const condition of [
      "unavailable",
      "timed-out",
      "nonterminal",
      "wrong-thread",
      "wrong-run",
    ]) {
      await blocked("lookup-" + condition, ["lookup"], readyTwice);
    }
    await phase("lookup-restored");
    await expectEvents([...readyTwice, "input_ready"]);
    await observed("lookup-restored", "activity", 3);
    assert.deepEqual(events, [...readyTwice, "input_ready"]);
    await phase("closure");
    await expectEvents([
      "input_ready",
      "input_ready",
      "input_ready",
      "session_closed",
    ]);
    await unsubscribe();
    await unsubscribe();
    await assert.rejects(send("after-unsubscribe"));
  }
} finally {
  await adapter.dispose();
}
