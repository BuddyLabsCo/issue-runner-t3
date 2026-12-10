import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createPlatformAdapter } from "../dist/adapter.js";
import { saveCredential } from "../dist/credentials.js";
import { substitute } from "./fixtures/mcp-substitute.mjs";

async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate() && Date.now() < deadline) await delay(20);
  assert.ok(predicate(), "Expected observation did not arrive");
}

test("Worker wakes identify native questions before submission and relevant marked Turns only once", async (t) => {
  const home = await realpath(
    await mkdtemp(join(tmpdir(), "worker-intervention-")),
  );
  t.after(() => rm(home, { recursive: true, force: true }));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.T3CODE_THREAD_ID = "supervisor";
  execFileSync("git", ["init", "-b", "main", home], { stdio: "pipe" });
  let phase = "approval",
    polls = 0;
  const wakes = [],
    events = [];
  const releaseMarker = Promise.withResolvers();
  const server = await substitute(async (name, args) => {
    if (name === "t3_project_read")
      return { id: "project", workspaceRoot: home };
    if (name === "t3_thread_read" && args.threadId === "supervisor")
      return { thread: { threadId: "supervisor", projectId: "project" } };
    if (name === "t3_queue") return { items: [], nextCursor: null };
    if (name === "t3_pending_request") {
      assert.deepEqual(args, { threadId: "worker", action: "list" });
      return { requestIds: phase === "question" ? ["question-1"] : [] };
    }
    if (name === "t3_thread_send") {
      if (args.threadId === "supervisor") {
        wakes.push(
          JSON.parse(args.message.match(/```json\n([\s\S]+?)\n```/)[1]),
        );
        if (phase === "marker") await releaseMarker.promise;
      }
      return {
        threadId: args.threadId,
        messageId: "native-message",
        runId: "run-1",
        status: "queued",
        delivery: "queued",
      };
    }
    assert.equal(name, "t3_thread_read");
    if (args.view === "activity") polls++;
    const settled = ["marker", "ordinary"].includes(phase);
    const runId = phase === "ordinary" ? "run-2" : "run-1";
    return {
      thread: {
        threadId: "worker",
        link: "[Worker](t3code://thread/worker)",
        projectId: "project",
        title: "Worker",
        worktreePath: home,
        parentThreadId: null,
        archived: false,
        activeRunId: phase === "question" ? "unrelated-active" : null,
        latestRunId: settled ? runId : null,
        status: settled
          ? "completed"
          : phase === "question"
            ? "waiting"
            : "idle",
        pendingRequestCount: ["question", "approval"].includes(phase) ? 1 : 0,
      },
      recentRuns: settled
        ? [
            {
              runId,
              ordinal: phase === "ordinary" ? 2 : 1,
              status: "completed",
            },
            ...(phase === "ordinary"
              ? [{ runId: "run-1", ordinal: 1, status: "completed" }]
              : []),
          ]
        : [],
      items: settled
        ? [
            {
              type: "assistant_message",
              sourceThreadId: "worker",
              visibility: "local",
              runId,
              position: 2,
              text:
                phase === "marker"
                  ? "[action required] Need input"
                  : "What do you think?",
            },
          ]
        : [],
      earlierPosition: null,
    };
  });
  t.after(() => server.close(true));
  await saveCredential(server.endpoint, {
    accessToken: server.token,
    expiresAt: Date.now() + 60_000,
    scope: "orchestration:read orchestration:operate",
  });
  const adapter = await createPlatformAdapter({ mcpUrl: server.endpoint });
  try {
    const { handle } = await adapter.resumeSession({
      command: "t3 resume worker",
      cwd: home,
      label: "Worker",
      nativeSessionReference: "worker",
      signal: new AbortController().signal,
    });
    await adapter.subscribeSessionEvents(handle, (event) =>
      events.push(event.type),
    );
    await until(() => polls >= 2);
    assert.deepEqual(wakes, []);
    phase = "question";
    await until(() => wakes.length === 1);
    assert.deepEqual(wakes[0], {
      type: "worker_intervention",
      intervention: "native_question",
      threadId: "worker",
      threadLink: "[Worker](t3code://thread/worker)",
      nativeRunId: null,
      requestId: "question-1",
      core: { runId: null, worktree: home, submission: null },
    });
    const initial = polls;
    await until(() => polls >= initial + 3);
    assert.equal(wakes.length, 1);
    assert.deepEqual(events, []);
    await adapter.onCoreNotification({
      type: "process",
      runId: "core-run",
      event: "batch_completed",
      completedIssues: [],
      message: "Batch completed",
    });
    await adapter.sendMessage(handle, {
      messageId: "core-message",
      assignmentId: "assignment",
      text: "Assignment",
    });
    phase = "marker";
    await until(() => wakes.length === 2);
    assert.equal(wakes[1].intervention, "action_required");
    assert.equal(wakes[1].nativeRunId, "run-1");
    assert.equal(wakes[1].core.submission.assignmentId, "assignment");
    assert.equal(wakes[1].core.runId, "core-run");
    const marked = polls;
    await until(() => polls >= marked + 3);
    assert.equal(wakes.length, 2);
    assert.deepEqual(events, []);
    phase = "ordinary";
    // An independent native wake receipt must not gate observation.
    await until(() => events.length === 1);
    assert.deepEqual(events, ["input_ready"]);
    assert.equal(wakes.length, 2);
  } finally {
    releaseMarker.resolve();
    await adapter.dispose();
  }
});
