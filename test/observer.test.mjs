import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { observeRecovery } from "../dist/observer.js";
import { saveCredential } from "../dist/credentials.js";
import { substitute } from "./fixtures/mcp-substitute.mjs";

const turn = (runId, ordinal, status = "completed") => ({
  runId,
  ordinal,
  status,
});
function snapshot(threadId, runs, overrides = {}) {
  return {
    thread: {
      threadId,
      projectId: "project",
      parentThreadId: null,
      archived: false,
      status: "idle",
      activeRunId: null,
      latestRunId: runs[0]?.runId ?? null,
      pendingRequestCount: 0,
      runCount: runs.length,
      link: `t3code://thread/${threadId}`,
      ...overrides,
    },
    recentRuns: runs,
  };
}
async function fixture(t, read, deliver) {
  const home = await mkdtemp(join(tmpdir(), "t3-observer-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const previousHome = process.env.HOME;
  const previousProfile = process.env.USERPROFILE;
  process.env.HOME = process.env.USERPROFILE = home;
  t.after(() => {
    for (const [key, value] of [
      ["HOME", previousHome],
      ["USERPROFILE", previousProfile],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  execFileSync("git", ["init", "-b", "main", home], { stdio: "pipe" });
  execFileSync(
    "git",
    [
      "-C",
      home,
      "remote",
      "add",
      "origin",
      "https://github.com/fixture/repo.git",
    ],
    { stdio: "pipe" },
  );
  const project = { checkout: home, repository: "fixture/repo" };
  const sent = [],
    operations = [];
  const server = await substitute((name, args) => {
    operations.push({ name, args });
    if (name === "t3_project_read") {
      assert.deepEqual(args, { projectId: "project" });
      return { id: "project", workspaceRoot: home };
    }
    if (name === "t3_thread_send") {
      sent.push(args);
      if (deliver) return deliver(args, sent.length);
      return {
        threadId: args.threadId,
        messageId: "message",
        runId: "wake",
        status: "queued",
        delivery: "queued",
      };
    }
    if (name === "t3_thread_read" && args.threadId.startsWith("supervisor"))
      return snapshot(args.threadId, []);
    return read(name, args);
  });
  t.after(() => server.close(true));
  await saveCredential(server.endpoint, {
    accessToken: server.token,
    expiresAt: Date.now() + 3_600_000,
    scope: "orchestration:read orchestration:operate",
  });
  return { endpoint: server.endpoint, sent, home, project, operations };
}

test("Observer reconciles startup settlement, suppresses busy work and wakes across successive Turns", async (t) => {
  let poll = 0;
  let reads = 0;
  const one = turn("initial", 1);
  const two = turn("repair", 2, "failed");
  const { endpoint, sent, project } = await fixture(t, (name, args) => {
    if (name === "t3_queue")
      return {
        items: poll === 3 ? [{ queuedRunId: "repair" }] : [],
        nextCursor: null,
      };
    assert.equal(name, "t3_thread_read");
    reads++;
    if (poll === 1)
      return snapshot(args.threadId, [turn("repair", 2, "running"), one], {
        activeRunId: "repair",
        status: "running",
      });
    if (poll === 2)
      return snapshot(args.threadId, [two, one], {
        pendingBackgroundTasks: [{ taskId: "background" }],
      });
    if (poll === 4 && reads === 2)
      return snapshot(args.threadId, [two, one], {
        activeRunId: "third",
        status: "running",
      });
    if (poll === 5) return 503;
    return snapshot(args.threadId, poll === 0 ? [one] : [two, one]);
  });
  const controller = new AbortController();
  const intervals = [];
  await observeRecovery(
    {
      endpoint,
      project,
      supervisorId: "supervisor-a",
      threadId: "recovery",
      initialRunId: "initial",
      signal: controller.signal,
    },
    async (ms) => {
      intervals.push(ms);
      assert.equal(sent.length, poll < 6 ? 1 : 2, `poll ${poll}`);
      reads = 0;
      if (++poll === 8) controller.abort();
    },
  );
  assert.deepEqual(
    intervals,
    [5000, 5000, 5000, 5000, 5000, 10000, 5000, 5000],
  );
  assert.equal(sent.length, 2);
  assert.ok(
    sent.every(
      (x) =>
        x.threadId === "supervisor-a" &&
        x.mode === "queue" &&
        x.clientRequestId,
    ),
  );
  assert.match(sent[0].message, /initial/);
  assert.match(sent[0].message, /completed/);
  assert.match(sent[0].message, /t3code:\/\/thread\/recovery/);
  assert.match(sent[1].message, /repair/);
  assert.match(sent[1].message, /failed/);
  assert.notEqual(sent[0].clientRequestId, sent[1].clientRequestId);
});

function notification(args) {
  assert.match(
    args.message,
    /Resume as Supervisor\. Review your role instructions if needed\./,
  );
  return JSON.parse(args.message.match(/```json\n([^\n]+)\n```/)[1]);
}

test("Observer reports exact pending questions once, retries temporary wakes and logs disappearance without a wake", async (t) => {
  let poll = 0;
  const log = t.mock.method(console, "error", () => {});
  const { endpoint, sent, project } = await fixture(
    t,
    (name, args) => {
      if (name === "t3_pending_request") {
        assert.deepEqual(args, { threadId: "recovery", action: "list" });
        return { requestIds: poll === 2 ? ["question-b"] : ["question-a"] };
      }
      if (name === "t3_queue") return { items: [], nextCursor: null };
      assert.equal(name, "t3_thread_read");
      if (poll === 4) return { code: "thread_not_found", message: "Missing" };
      if (poll === 3)
        return snapshot(args.threadId, [turn("initial", 1, "interrupted")]);
      return {
        ...snapshot(args.threadId, [turn("initial", 1, "waiting")], {
          status: "waiting",
          activeRunId: "initial",
          pendingRequestCount: 1,
          ...(poll === 2 ? { link: null } : {}),
        }),
        items: [
          {
            type: "user_input_request",
            sourceThreadId: "recovery",
            requestId: "question-a",
            runId: "initial",
          },
        ],
      };
    },
    (args, count) =>
      count === 1
        ? 503
        : {
            threadId: args.threadId,
            messageId: "message",
            runId: "wake",
            status: "queued",
            delivery: "queued",
          },
  );
  await observeRecovery(
    {
      endpoint,
      project,
      supervisorId: "supervisor-a",
      threadId: "recovery",
      initialRunId: "initial",
      signal: new AbortController().signal,
    },
    async (ms) => {
      assert.equal(ms, 5000);
      poll++;
      assert.ok(poll <= 4);
    },
  );
  assert.deepEqual(sent[0], sent[1]);
  assert.match(
    sent[2].message,
    /If the native link is null, read the exact Recovery Thread using its threadId/,
  );
  assert.deepEqual(sent.slice(1).map(notification), [
    {
      threadId: "recovery",
      link: "t3code://thread/recovery",
      kind: "question",
      status: "waiting",
      runId: "initial",
      requestId: "question-a",
    },
    {
      threadId: "recovery",
      link: null,
      kind: "question",
      status: "waiting",
      requestId: "question-b",
    },
    {
      threadId: "recovery",
      link: "t3code://thread/recovery",
      kind: "settlement",
      status: "interrupted",
      runId: "initial",
    },
  ]);
  assert.match(
    log.mock.calls.at(-1).arguments[0],
    /Recovery Thread recovery: T3 thread not found/,
  );
});

test(
  "Independent Observers reconcile a full historical window with read-only queries and bounded restart",
  { timeout: 60000 },
  async (t) => {
    const runs = Array.from({ length: 50 }, (_, i) =>
      turn(i === 0 ? "new-a" : `history-${51 - i}`, 51 - i),
    );
    const { endpoint, sent, project, operations } = await fixture(
      t,
      (name, args) => {
        if (name === "t3_queue") return { items: [], nextCursor: null };
        if (name === "t3_thread_wait") {
          assert.deepEqual(args, {
            threadId: "recovery-a",
            runId: "initial-a",
            timeoutMs: 250,
          });
          return {
            threadId: args.threadId,
            runId: args.runId,
            status: "failed",
            timedOut: false,
          };
        }
        assert.equal(name, "t3_thread_read");
        return args.threadId === "recovery-a"
          ? snapshot(args.threadId, runs, { runCount: 51 })
          : snapshot(args.threadId, [turn("initial-b", 1)]);
      },
    );
    const a = new AbortController(),
      b = new AbortController();
    const observe = (suffix, controller, sleep) =>
      observeRecovery(
        {
          endpoint,
          project,
          supervisorId: `supervisor-${suffix}`,
          threadId: `recovery-${suffix}`,
          initialRunId: `initial-${suffix}`,
          signal: controller.signal,
        },
        sleep,
      );
    const intervals = [];
    let releaseB, firstB;
    const bReady = new Promise((resolve) => {
      firstB = resolve;
    });
    const gate = new Promise((resolve) => {
      releaseB = resolve;
    });
    let bPolls = 0;
    const first = observe("a", a, async (ms) => {
      intervals.push(ms);
      a.abort();
    });
    const second = observe("b", b, async (ms) => {
      intervals.push(ms);
      if (++bPolls === 1) {
        firstB();
        await gate;
      } else b.abort();
    });
    const restarted = new AbortController();
    let restart;
    t.signal.addEventListener(
      "abort",
      () => {
        a.abort();
        b.abort();
        restarted.abort();
        releaseB();
      },
      { once: true },
    );
    try {
      await Promise.all([first, Promise.race([bReady, second])]);
      assert.equal(b.signal.aborted, false);
      assert.deepEqual(
        sent
          .filter((x) => x.threadId === "supervisor-a")
          .map((x) => notification(x).runId),
        ["initial-a", "new-a"],
      );
      assert.equal(
        notification(sent.find((x) => x.threadId === "supervisor-a")).status,
        "failed",
      );
      restart = observe("a", restarted, async (ms) => {
        intervals.push(ms);
        restarted.abort();
      });
      await restart;
      releaseB();
      await second;
      assert.equal(bPolls, 2);
      assert.deepEqual(intervals, [5000, 5000, 5000, 5000]);
      assert.equal(sent.filter((x) => x.threadId === "supervisor-b").length, 1);
      assert.equal(sent.filter((x) => x.threadId === "supervisor-a").length, 4);
      const calls = (id) =>
        operations
          .filter(
            (op) =>
              op.args.threadId === `recovery-${id}` ||
              op.args.threadId === `supervisor-${id}`,
          )
          .map((op) => op.name);
      const aCycle = [
        "t3_thread_read",
        "t3_thread_read",
        "t3_thread_wait",
        "t3_queue",
        "t3_thread_read",
        "t3_thread_send",
        "t3_thread_send",
      ];
      assert.deepEqual(calls("a"), [...aCycle, ...aCycle]);
      assert.deepEqual(calls("b"), [
        "t3_thread_read",
        "t3_thread_read",
        "t3_queue",
        "t3_thread_read",
        "t3_thread_send",
        "t3_thread_read",
        "t3_queue",
        "t3_thread_read",
      ]);
      assert.equal(
        operations.filter((op) => op.name === "t3_project_read").length,
        3,
      );
      assert.equal(
        operations.length,
        calls("a").length + calls("b").length + 3,
      );
    } finally {
      a.abort();
      b.abort();
      restarted.abort();
      releaseB();
      await Promise.allSettled([first, second, restart]);
    }
  },
);
