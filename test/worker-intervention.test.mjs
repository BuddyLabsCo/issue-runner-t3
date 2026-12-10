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
  const deadline = Date.now() + 15_000;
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
    polls = 0,
    failedLookups = 0,
    submissions = 0;
  const wakes = [],
    coreWakes = [],
    events = [],
    operations = [];
  const releaseMarker = Promise.withResolvers();
  const server = await substitute(async (name, args) => {
    operations.push({ name, args });
    if (name === "t3_project_read")
      return { id: "project", workspaceRoot: home };
    if (name === "t3_thread_read" && args.threadId === "supervisor")
      return { thread: { threadId: "supervisor", projectId: "project" } };
    if (name === "t3_queue") return { items: [], nextCursor: null };
    if (name === "t3_pending_request") {
      assert.deepEqual(args, { threadId: "worker", action: "list" });
      if (phase === "failed-list") {
        failedLookups++;
        return { code: "orchestration_error", message: "temporary failure" };
      }
      return { requestIds: phase === "question" ? ["question-1"] : [] };
    }
    if (name === "t3_thread_send") {
      if (args.threadId === "supervisor") {
        const notification = JSON.parse(
          args.message.match(/```json\n([\s\S]+?)\n```/)[1],
        );
        if (notification.type === "worker_intervention") {
          wakes.push(notification);
          if (phase === "after-list-marker") await releaseMarker.promise;
        } else coreWakes.push({ notification, args });
      } else submissions++;
      return {
        threadId: args.threadId,
        messageId:
          args.threadId === "worker"
            ? `native-message-${submissions}`
            : "wake-message",
        runId:
          args.threadId === "worker" && submissions === 2 ? "run-3" : "run-1",
        status: "queued",
        delivery: "queued",
      };
    }
    assert.equal(name, "t3_thread_read");
    if (args.view === "activity") polls++;
    const settled = [
      "marker",
      "ordinary",
      "after-list-marker",
      "after-list",
    ].includes(phase);
    const failed = phase === "failed-list";
    const ordinal =
      phase === "after-list"
        ? 5
        : failed || phase === "after-list-marker"
          ? 4
          : phase === "ordinary"
            ? 2
            : 1;
    const runId = `run-${ordinal}`;
    return {
      thread: {
        threadId: "worker",
        link: "[Worker](t3code://thread/worker)",
        projectId: "project",
        title: "Worker",
        worktreePath: home,
        parentThreadId: null,
        archived: false,
        activeRunId: failed
          ? runId
          : phase === "question"
            ? "unrelated-active"
            : null,
        latestRunId: settled || failed ? runId : null,
        status: settled
          ? "completed"
          : phase === "question" || failed
            ? "waiting"
            : "idle",
        pendingRequestCount: ["question", "approval", "failed-list"].includes(
          phase,
        )
          ? 1
          : 0,
      },
      recentRuns: settled
        ? [
            {
              runId,
              ordinal,
              status: "completed",
            },
            ...(phase === "ordinary"
              ? [{ runId: "run-1", ordinal: 1, status: "completed" }]
              : []),
          ]
        : failed
          ? [
              { runId: "run-4", ordinal: 4, status: "waiting" },
              { runId: "run-3", ordinal: 3, status: "completed" },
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
                phase === "marker" || phase === "after-list-marker"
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
    expiresAt: Date.now() + 300_000,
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
    assert.deepEqual(wakes[1].core.submission, {
      messageId: "core-message",
      assignmentId: "assignment",
      nativeMessageId: "native-message-1",
      nativeRunId: "run-1",
    });
    assert.equal(wakes[1].core.runId, "core-run");
    const marked = polls;
    await until(() => polls >= marked + 3);
    assert.equal(wakes.length, 2);
    assert.deepEqual(events, []);
    phase = "ordinary";
    await until(() => events.length === 1);
    assert.deepEqual(events, ["input_ready"]);
    assert.equal(wakes.length, 2);
    await adapter.sendMessage(handle, {
      messageId: "core-message-2",
      assignmentId: "assignment",
      text: "Continue",
    });
    phase = "failed-list";
    // The acknowledged submission is visible as settled only during failed lookups.
    await until(() => failedLookups >= 2);
    assert.deepEqual(events, ["input_ready"]);
    // Stall a fresh wake only after the repeated-poll checks, so Windows ACL
    // validation during those checks cannot exhaust its transport deadline.
    phase = "after-list-marker";
    await until(() => wakes.length === 3);
    assert.equal(wakes[2].intervention, "action_required");
    assert.equal(wakes[2].nativeRunId, "run-4");
    assert.deepEqual(events, ["input_ready"]);
    // A Core Pause can report the same exception while the Worker wake is still
    // in flight. A separate scoped Pause must remain independently deliverable.
    const related = {
      type: "pause",
      runId: "core-run",
      pause: {
        pauseId: "related-pause",
        scope: {
          kind: "issue",
          issue: {
            issueNumber: 42,
            executionId: "execution",
            stage: "implement",
            assignmentId: "assignment",
            nativeSessionReference: "worker",
            worktree: home,
          },
        },
        state: "active",
        message: "Worker needs input",
        operation: "agent",
        reason: { code: "BLOCKED", message: "Need input" },
        allowedActions: ["retry", "cancel"],
        openedAt: "2026-12-10T00:00:00Z",
      },
    };
    const independent = {
      ...related,
      pause: {
        ...related.pause,
        pauseId: "independent-pause",
        state: "queued",
        scope: {
          kind: "issue",
          issue: {
            issueNumber: 43,
            executionId: "other-execution",
            stage: "implement",
            assignmentId: "other-assignment",
            nativeSessionReference: "other-worker",
            worktree: join(home, "other-stage"),
          },
        },
      },
    };
    await Promise.all([
      adapter.onCoreNotification(related),
      adapter.onCoreNotification(independent),
      adapter.onCoreNotification(structuredClone(related)),
    ]);
    assert.equal(coreWakes.length, 2);
    assert.equal(
      server.state.abortedToolRequests.filter(
        ({ name, args }) =>
          name === "t3_thread_send" &&
          coreWakes.some(
            (wake) => wake.args.clientRequestId === args.clientRequestId,
          ),
      ).length,
      0,
    );
    for (const notification of [related, independent]) {
      const wake = coreWakes.find(
        (wake) =>
          wake.notification.pause.pauseId === notification.pause.pauseId,
      );
      assert.deepEqual(wake.notification, notification);
      assert.equal(wake.args.threadId, "supervisor");
      assert.equal(wake.args.mode, "queue");
    }
    const workerSignal = wakes[2];
    assert.equal(workerSignal.core.runId, related.runId);
    assert.equal(
      workerSignal.threadId,
      related.pause.scope.issue.nativeSessionReference,
    );
    assert.equal(
      workerSignal.core.worktree,
      related.pause.scope.issue.worktree,
    );
    assert.deepEqual(workerSignal.core.submission, {
      assignmentId: related.pause.scope.issue.assignmentId,
      messageId: "core-message-2",
      nativeMessageId: "native-message-2",
      nativeRunId: "run-3",
    });

    phase = "after-list";
    // An independent native wake receipt must not gate observation.
    await until(() => events.length === 2);
    assert.deepEqual(events, ["input_ready", "input_ready"]);
    assert.equal(wakes.length, 3);
    // The marker wake remains stalled; cleanup must abort it, not wait for its receipt.
    const markerWake = operations.find(
      ({ name, args }) =>
        name === "t3_thread_send" &&
        args.threadId === "supervisor" &&
        args.message.includes('"nativeRunId": "run-4"'),
    );
    assert.ok(markerWake);
    assert.equal(
      new Set(
        [markerWake.args, ...coreWakes.map((wake) => wake.args)].map(
          (args) => args.clientRequestId,
        ),
      ).size,
      3,
    );
    assert.ok(
      !server.state.abortedToolRequests.some(
        ({ args }) => args.clientRequestId === markerWake.args.clientRequestId,
      ),
    );
    assert.equal(
      await Promise.race([
        adapter.dispose().then(() => "disposed"),
        delay(3000, "timed out", { ref: false }),
      ]),
      "disposed",
    );
    await until(() =>
      server.state.abortedToolRequests.some(
        ({ name, args }) =>
          name === "t3_thread_send" &&
          args.clientRequestId === markerWake.args.clientRequestId,
      ),
    );
    const stopped = operations.length;
    phase = "question";
    await delay(750);
    assert.equal(operations.length, stopped);
    assert.ok(!operations.some(({ name }) => name === "t3_thread_organize"));
    assert.deepEqual(events, ["input_ready", "input_ready"]);
    assert.equal(wakes.length, 3);
  } finally {
    releaseMarker.resolve();
    await adapter.dispose();
  }
});
