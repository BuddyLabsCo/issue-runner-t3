import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPlatformAdapter } from "../dist/adapter.js";
import { saveCredential } from "../dist/credentials.js";
import { stall, substitute } from "./fixtures/mcp-substitute.mjs";

const pause = {
  type: "pause",
  runId: "core-run",
  pause: {
    pauseId: "pause-1",
    scope: {
      kind: "issue",
      issue: {
        issueNumber: 98,
        executionId: "execution",
        stage: "implement",
        assignmentId: "assignment",
        worktree: "/stage",
        nativeSessionReference: "native-worker",
      },
    },
    state: "active",
    message: "Needs a decision",
    allowedActions: ["retry", "cancel"],
    openedAt: "2026-12-10T00:00:00Z",
    operation: "submit",
    reason: { code: "FAILED", message: "Uncertain receipt" },
    pullRequest: {
      number: 123,
      url: "https://example.test/pr/123",
      title: "PR",
    },
    handoffPath: "/handoff.json",
    logPath: "/runner.log",
  },
};
const queued = {
  ...pause,
  pause: { ...pause.pause, pauseId: "pause-2", state: "queued" },
};
const error = {
  type: "error",
  runId: "core-run",
  error: { code: "RUN_FAILED", message: "Error" },
  logPath: "/error.log",
};
const completion = {
  type: "process",
  runId: "core-run",
  event: "run_completed",
  message: "Run completed",
};
const batch = {
  ...completion,
  event: "batch_completed",
  message: "Batch 1 completed",
  completedIssues: [98],
};

function receipt(args) {
  return {
    threadId: args.threadId,
    messageId: "native-message",
    runId: "native-run",
    delivery: "queued",
    status: "queued",
  };
}

function payload(message) {
  assert.match(
    message,
    /Resume as Supervisor\. Review your role instructions if needed\./,
  );
  return JSON.parse(
    message.match(/\u0060\u0060\u0060json\n([\s\S]+?)\n\u0060\u0060\u0060/)[1],
  );
}

async function fixture(t, send) {
  const home = await mkdtemp(join(tmpdir(), "t3-notifications-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  execFileSync("git", ["init", "-b", "main", home], { stdio: "pipe" });
  const server = await substitute((name, args) => {
    if (name === "t3_thread_read")
      return { thread: { threadId: args.threadId, projectId: "project" } };
    if (name === "t3_project_read")
      return { id: "project", workspaceRoot: home };
    assert.equal(name, "t3_thread_send");
    return send(args);
  });
  t.after(() => server.close(true));
  const credential = {
    accessToken: server.token,
    expiresAt: Date.now() + 60_000,
    scope: "orchestration:read orchestration:operate",
  };
  await saveCredential(server.endpoint, credential);
  const adapter = async (threadId) => {
    process.env.T3CODE_THREAD_ID = threadId;
    const result = await createPlatformAdapter({ mcpUrl: server.endpoint });
    t.after(() => result.dispose());
    return result;
  };
  return { adapter, credential, endpoint: server.endpoint };
}

test("Core decisions wake only their owning Supervisor with complete notifications", async (t) => {
  const terminal = t.mock.method(console, "log", () => {});
  const sent = [];
  const { adapter } = await fixture(t, (args) => {
    sent.push(args);
    return receipt(args);
  });
  const first = await adapter("supervisor-a");
  const second = await adapter("supervisor-b");
  const other = { ...pause, runId: "other-run" };
  const secondError = {
    ...error,
    error: { code: "OTHER", message: "Independent error" },
  };
  await Promise.all([
    first.onCoreNotification(pause),
    first.onCoreNotification(structuredClone(pause)),
    first.onCoreNotification(queued),
    first.onCoreNotification(error),
    first.onCoreNotification(structuredClone(error)),
    first.onCoreNotification(secondError),
    first.onCoreNotification(completion),
    first.onCoreNotification(batch),
    second.onCoreNotification(other),
  ]);
  await first.onCoreNotification(other);
  assert.equal(sent.length, 6);
  assert.equal(terminal.mock.callCount(), 1);
  assert.match(terminal.mock.calls[0].arguments[0], /Batch 1 completed/);
  assert.deepEqual(
    sent
      .filter((args) => args.threadId === "supervisor-a")
      .map((args) => payload(args.message))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    [pause, queued, error, secondError, completion].sort((a, b) =>
      JSON.stringify(a).localeCompare(JSON.stringify(b)),
    ),
  );
  assert.deepEqual(
    sent
      .filter((args) => args.threadId === "supervisor-b")
      .map((args) => payload(args.message)),
    [other],
  );
  assert.equal(new Set(sent.map((args) => args.clientRequestId)).size, 6);
  assert.ok(
    sent.every((args) => args.mode === "queue" && args.clientRequestId),
  );
});

for (const [name, failure] of [
  ["lost connection", undefined],
  ["HTTP timeout", 408],
  ["request deadline", stall],
  ["server unavailable", 503],
]) {
  test(`Supervisor wake retries ${name} once with the identical request`, async (t) => {
    const sent = [];
    const { adapter } = await fixture(t, (args) => {
      sent.push(args);
      return sent.length === 1 ? failure : receipt(args);
    });
    const supervisor = await adapter("supervisor-a");
    await supervisor.onCoreNotification(pause);
    await supervisor.onCoreNotification(pause);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0], sent[1]);
    assert.deepEqual(payload(sent[1].message), pause);
  });
}

test("an independent Supervisor wake is acknowledged while a failing retry is pending", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const retryStarted = Promise.withResolvers();
  const releaseRetry = Promise.withResolvers();
  const failedAttempts = [];
  const independent = [];
  const { adapter } = await fixture(t, async (args) => {
    if (payload(args.message).pause.pauseId === pause.pause.pauseId) {
      failedAttempts.push(args);
      if (failedAttempts.length === 2) {
        retryStarted.resolve();
        await releaseRetry.promise;
      }
      return 503;
    }
    independent.push(args);
    return receipt(args);
  });
  const supervisor = await adapter("supervisor-a");
  const failedWake = supervisor.onCoreNotification(pause);
  let nextWake;
  try {
    assert.equal(
      await Promise.race([
        retryStarted.promise.then(() => "retry started"),
        failedWake.then(() => "failed wake settled"),
      ]),
      "retry started",
    );

    nextWake = supervisor.onCoreNotification(queued);
    assert.equal(
      await Promise.race([
        nextWake.then(() => "independent wake acknowledged"),
        failedWake.then(() => "failed wake settled"),
      ]),
      "independent wake acknowledged",
    );
    assert.equal(log.mock.callCount(), 0);
    assert.equal(failedAttempts.length, 2);
    assert.deepEqual(failedAttempts[0], failedAttempts[1]);
    assert.equal(independent.length, 1);
    assert.equal(independent[0].threadId, "supervisor-a");
    assert.equal(independent[0].mode, "queue");
    assert.notEqual(
      independent[0].clientRequestId,
      failedAttempts[0].clientRequestId,
    );
    assert.deepEqual(payload(independent[0].message), queued);
  } finally {
    releaseRetry.resolve();
    await Promise.all([failedWake, nextWake]);
  }

  await supervisor.onCoreNotification(pause);
  assert.equal(failedAttempts.length, 2);
  assert.equal(log.mock.callCount(), 1);
  const failure = log.mock.calls[0].arguments[0];
  assert.ok(failure.includes(failedAttempts[0].clientRequestId));
  assert.match(failure, /supervisor-a.*core-run.*failed/);
});

for (const [name, failure, attempts] of [
  ["persistent outage", 503, 2],
  ["authentication rejected", 401, 1],
  ["permission denied", 403, 1],
  ["missing target", { code: "thread_not_found", message: "Missing" }, 1],
  ["archived target", { code: "thread_archived", message: "Archived" }, 1],
  ["invalid request", 400, 1],
  [
    "malformed receipt",
    { threadId: "another-thread", delivery: "queued", status: "queued" },
    1,
  ],
]) {
  test(`Supervisor wake logs ${name} within the retry limit and accepts later events`, async (t) => {
    const log = t.mock.method(console, "error", () => {});
    const sent = [];
    const { adapter } = await fixture(t, (args) => {
      sent.push(args);
      return sent.length <= attempts ? failure : receipt(args);
    });
    const supervisor = await adapter("supervisor-a");
    await supervisor.onCoreNotification(pause);
    await supervisor.onCoreNotification(pause);
    assert.equal(sent.length, attempts);
    assert.equal(log.mock.callCount(), 1);
    assert.match(
      log.mock.calls[0].arguments[0],
      /Supervisor wake .*supervisor-a.*core-run.*failed/,
    );
    await supervisor.onCoreNotification(queued);
    assert.equal(sent.length, attempts + 1);
    assert.notEqual(sent[0].clientRequestId, sent.at(-1).clientRequestId);
    assert.equal(log.mock.callCount(), 1);
  });
}

test("Supervisor wake cannot replay after authorization scope changes", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const sent = [];
  const { adapter, credential, endpoint } = await fixture(t, async (args) => {
    sent.push(args);
    await saveCredential(endpoint, {
      ...credential,
      scope: "orchestration:operate",
    });
    return 503;
  });
  const supervisor = await adapter("supervisor-a");
  await supervisor.onCoreNotification(error);
  assert.equal(sent.length, 1);
  assert.equal(log.mock.callCount(), 1);
  assert.match(log.mock.calls[0].arguments[0], /authorization.*changed/i);
});
