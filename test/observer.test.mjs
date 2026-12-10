import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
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
  const sent = [];
  const server = await substitute((name, args) => {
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
  return { endpoint: server.endpoint, sent, home };
}

test("Observer reconciles startup settlement, suppresses busy work and wakes across successive Turns", async (t) => {
  let poll = 0;
  let reads = 0;
  const one = turn("initial", 1);
  const two = turn("repair", 2, "failed");
  const { endpoint, sent } = await fixture(t, (name, args) => {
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
  return JSON.parse(args.message.match(/```json\n([^\n]+)\n```/)[1]);
}

test("Observer reports exact pending questions once, retries temporary wakes and logs disappearance without a wake", async (t) => {
  let poll = 0;
  const log = t.mock.method(console, "error", () => {});
  const { endpoint, sent } = await fixture(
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
      link: "t3code://thread/recovery",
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

test("Independent Observers reconcile historical initial Turns and can stop or restart without touching history", async (t) => {
  const { endpoint, sent } = await fixture(t, (name, args) => {
    if (name === "t3_queue") return { items: [], nextCursor: null };
    if (name === "t3_thread_wait") {
      assert.equal(args.runId, "initial-a");
      assert.equal(args.threadId, "recovery-a");
      return {
        threadId: args.threadId,
        runId: args.runId,
        status: "failed",
        timedOut: false,
      };
    }
    assert.equal(name, "t3_thread_read");
    return snapshot(args.threadId, [
      turn(args.threadId === "recovery-a" ? "new-a" : "initial-b", 51),
    ]);
  });
  const a = new AbortController(),
    b = new AbortController();
  const observe = (suffix, controller, sleep) =>
    observeRecovery(
      {
        endpoint,
        supervisorId: `supervisor-${suffix}`,
        threadId: `recovery-${suffix}`,
        initialRunId: `initial-${suffix}`,
        signal: controller.signal,
      },
      sleep,
    );
  let releaseB, firstB;
  const bReady = new Promise((resolve) => {
    firstB = resolve;
  });
  const bGate = new Promise((resolve) => {
    releaseB = resolve;
  });
  let bPolls = 0;
  const first = observe("a", a, async () => a.abort());
  const second = observe("b", b, async () => {
    if (++bPolls === 1) {
      firstB();
      await bGate;
    } else b.abort();
  });
  await first;
  await bReady;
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
  const restarted = new AbortController();
  await observe("a", restarted, async () => restarted.abort());
  releaseB();
  await second;
  assert.equal(bPolls, 2);
  assert.equal(sent.filter((x) => x.threadId === "supervisor-b").length, 1);
  assert.equal(sent.filter((x) => x.threadId === "supervisor-a").length, 4);
});

test("Observer CLI validates arguments and uses the containing Terminal and selected Project endpoint", async (t) => {
  let archived = true;
  const { endpoint, sent, home } = await fixture(t, (name, args) => {
    assert.equal(name, "t3_thread_read");
    assert.equal(args.threadId, "recovery");
    return snapshot(
      args.threadId,
      [],
      archived ? { archived: true } : { projectId: "other-project" },
    );
  });
  await mkdir(join(home, "demo"));
  await writeFile(
    join(home, "demo", "config.yaml"),
    `platformAdapter:\n  mcpUrl: ${endpoint}/\n`,
  );
  const cli = (args, supervisorId = "supervisor-cli") =>
    promisify(execFile)(
      process.execPath,
      [
        fileURLToPath(new URL("../dist/cli.js", import.meta.url)),
        "observe",
        ...args,
      ],
      {
        cwd: home,
        env: { ...process.env, T3CODE_THREAD_ID: supervisorId },
        timeout: 30000,
      },
    );
  const args = [
    "--project",
    "demo",
    "--thread",
    "recovery",
    "--run",
    "initial",
  ];
  await assert.rejects(cli(args.slice(0, -2)), /Usage:/);
  await assert.rejects(cli([...args, "--run", "other"]), /Usage:/);
  await assert.rejects(
    cli(["--project", "../demo", ...args.slice(2)]),
    /Usage:/,
  );
  await assert.rejects(cli(args, ""), /Supervisor's T3 integrated terminal/);
  await assert.rejects(
    cli(args, "recovery"),
    /Supervisor's T3 integrated terminal/,
  );
  const result = await cli(args);
  assert.match(result.stderr, /Recovery Thread recovery: T3 Thread archived/);
  archived = false;
  await assert.rejects(cli(args), /another project/);
  assert.equal(sent.length, 0);
});
