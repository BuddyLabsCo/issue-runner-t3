import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(
  new URL(
    "../skills/issue-runner-t3/scripts/launch-terminal.mjs",
    import.meta.url,
  ),
);
const substitute = new URL(
  "./fixtures/terminal-rpc-substitute.mjs",
  import.meta.url,
).href;

async function fixture(t) {
  const root = await mkdtemp(resolve(".test-terminal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const launch = join(root, "Runner's Projects");
  await mkdir(join(launch, "demo"), { recursive: true });
  await writeFile(
    join(launch, "demo", "config.yaml"),
    "repository: fixture/demo\n",
  );
  await mkdir(join(root, "userdata"));
  await writeFile(
    join(root, "userdata", "server-runtime.json"),
    JSON.stringify({ origin: "http://127.0.0.1:4242" }),
  );
  const log = join(root, "rpc.log");
  const run = (args, mode = "", platform = "") =>
    spawnSync(
      process.execPath,
      [
        "--import",
        substitute,
        script,
        "current-thread",
        launch,
        "demo",
        ...args,
      ],
      {
        env: {
          ...process.env,
          T3CODE_HOME: root,
          RPC_LOG: log,
          RPC_MODE: mode,
          RPC_PLATFORM: platform,
        },
        encoding: "utf8",
        timeout: 5000,
      },
    );
  return {
    launch,
    run,
    calls: async () =>
      (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse),
  };
}

test("skill launcher opens a new terminal in the current thread and starts Runner", async (t) => {
  const { launch, run, calls } = await fixture(t);
  const result = run(["--issue", "42", "--no-auto-merge"]);
  assert.equal(result.status, 0, result.stderr);
  const messages = await calls();
  const [read, auth, ticket, open, write, close] = messages;
  assert.deepEqual(read.args, [
    "thread",
    "show",
    "current-thread",
    "--json",
    "--messages",
    "0",
  ]);
  assert.equal(auth.args[0], "auth");
  assert.ok(auth.args.includes("terminal:operate"));
  assert.equal(ticket.ticket, true);
  assert.equal(open.tag, "terminal.open");
  assert.equal(open.payload.threadId, "current-thread");
  assert.equal(open.payload.cwd, launch);
  assert.equal(open.payload.stopOnSettle, false);
  assert.equal(write.tag, "terminal.write");
  assert.deepEqual(write.payload, {
    threadId: "current-thread",
    terminalId: open.payload.terminalId,
    data: "issue-runner-t3 run --project=demo --issue 42 --no-auto-merge\r",
  });
  assert.deepEqual(close, { closed: true });
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /fixture-token|fixture-ticket/,
  );
});

test("--read reports recent output and subprocess activity without operating the Terminal", async (t) => {
  const { run, calls } = await fixture(t);
  const launch = run(["--issue", "42"]);
  assert.equal(launch.status, 0, launch.stderr);
  const terminalId = launch.stdout.match(
    /T3 terminal (issue-runner-[\w-]+)/,
  )[1];
  const start = (await calls()).length;
  for (const mode of ["running", "runner-failed"]) {
    const result = run(["--read", terminalId], mode);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      hasRunningSubprocess: mode === "running",
      history: mode === "running" ? "Running" : "Startup failed\r\n",
    });
  }
  const reads = (await calls()).slice(start);
  for (const call of reads.filter((call) => call.args?.[0] === "auth")) {
    assert.ok(call.args.includes("terminal:read"));
    assert.ok(!call.args.includes("terminal:operate"));
  }
  const requests = reads.filter((call) => call.tag);
  assert.deepEqual(
    requests.map((call) => call.tag),
    [
      "subscribeTerminalMetadata",
      "terminal.observe",
      "subscribeTerminalMetadata",
      "terminal.observe",
    ],
  );
  assert.deepEqual(requests[1].payload, {
    threadId: "current-thread",
    terminalId,
    maxHistoryBytes: 16384,
  });
});

test("--read rejects missing, closed or mismatched Terminals without exposing output", async (t) => {
  const { run, calls } = await fixture(t);
  const result = run(["--observe", "recovery", "initial"]);
  const terminalId = result.stdout.match(/Observer Terminal (\S+)/)[1];
  const start = (await calls()).length;
  for (const mode of [
    "absent-observer",
    "closed",
    "wrong-thread",
    "wrong-terminal",
    "malformed-status",
  ]) {
    const read = run(["--read", terminalId], mode);
    assert.equal(read.status, 1, mode);
    assert.equal(read.stdout, "");
    assert.doesNotMatch(read.stderr, /Running|fixture-token|fixture-ticket/);
  }
  assert.ok(
    (await calls())
      .slice(start)
      .every(
        (call) =>
          !call.tag ||
          ["subscribeTerminalMetadata", "terminal.observe"].includes(call.tag),
      ),
  );
});

test("skill launcher stops when T3 opens the wrong thread or fails to start the shell", async (t) => {
  for (const mode of ["wrong-thread", "failed-open"]) {
    await t.test(mode, async (t) => {
      const { run, calls } = await fixture(t);
      const result = run(["--document"], mode);
      assert.notEqual(result.status, 0);
      assert.ok((await calls()).some((call) => call.tag === "terminal.open"));
      assert.ok(!(await calls()).some((call) => call.tag === "terminal.write"));
    });
  }
});

test("skill launcher supports every Runner selector", async (t) => {
  for (const selector of [
    ["--issue"],
    ["--parent", "42"],
    ["--document", "--no-auto-merge"],
  ]) {
    await t.test(selector.join(" "), async (t) => {
      const { run, calls } = await fixture(t);
      const result = run(selector);
      assert.equal(result.status, 0, result.stderr);
      const write = (await calls()).find(
        (call) => call.tag === "terminal.write",
      );
      assert.equal(
        write.payload.data,
        `issue-runner-t3 run --project=demo ${selector.join(" ")}\r`,
      );
    });
  }
});

test("skill launcher sends the same Runner command on each operating system", async (t) => {
  for (const platform of ["linux", "darwin", "win32"]) {
    await t.test(platform, async (t) => {
      const { run, calls } = await fixture(t);
      const result = run(["--issue", "42"], "", platform);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        (await calls()).find((call) => call.tag === "terminal.write").payload
          .data,
        "issue-runner-t3 run --project=demo --issue 42\r",
      );
    });
  }
});

test("skill launcher never resends an unacknowledged or rejected command", async (t) => {
  const { run, calls } = await fixture(t);
  const result = run(["--parent", "42"], "reject-write");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /inspect the terminal before retrying/i);
  assert.equal(
    (await calls()).filter((call) => call.tag === "terminal.write").length,
    1,
  );
});

test("invalid Runner selectors are refused before requesting credentials", async (t) => {
  const { run, calls } = await fixture(t);
  for (const selector of [
    ["--issue", "--no-auto-merge"],
    ["--parent", "42", "--no-auto-merge"],
    ["--issue", "0"],
    ["--issue", "42", ";", "echo"],
    ["--read"],
    ["--read", "term;echo"],
    ["--read", "term-1", "extra"],
  ]) {
    assert.notEqual(run(selector).status, 0);
  }
  await assert.rejects(calls(), { code: "ENOENT" });
});

test("Supervisor starts, observes, stops and restarts only the exact Observer Terminal", async (t) => {
  const { launch, run, calls } = await fixture(t);
  const start = (thread) => {
    const result = run(["--observe", thread, "initial-" + thread]);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.match(
      /Observer Terminal (issue-runner-observer-[a-f0-9]{64})/,
    )[1];
  };
  const a = start("recovery-a");
  const b = start("recovery-b");
  assert.notEqual(a, b);
  const status = (id) => {
    const result = run(["--observer-status", id]);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(status(a), {
    threadId: "current-thread",
    terminalId: a,
    status: "running",
    hasRunningSubprocess: true,
  });
  const duplicate = run(["--observe", "recovery-a", "initial-recovery-a"]);
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /Observer Terminal already exists/);
  const stop = run(["--stop-observer", a]);
  assert.equal(stop.status, 0, stop.stderr);
  assert.deepEqual(JSON.parse(stop.stdout), {
    threadId: "current-thread",
    terminalId: a,
    status: "closed",
  });
  assert.equal(status(a).status, "absent");
  assert.equal(status(b).hasRunningSubprocess, true);
  assert.equal(start("recovery-a"), a);
  assert.equal(status(a).hasRunningSubprocess, true);
  const operations = await calls();
  assert.ok(
    operations
      .filter((call) => call.args?.[0] === "auth")
      .every(
        (call) =>
          call.args.includes("terminal:read") &&
          call.args.includes("terminal:operate"),
      ),
  );
  assert.deepEqual(
    operations
      .filter((call) => call.tag === "terminal.open")
      .map((call) => call.payload),
    [a, b, a].map((terminalId) => ({
      threadId: "current-thread",
      terminalId,
      cwd: launch,
      stopOnSettle: false,
    })),
  );
  assert.deepEqual(
    operations
      .filter((call) => call.tag === "terminal.write")
      .map((call) => call.payload),
    [
      {
        threadId: "current-thread",
        terminalId: a,
        data: "issue-runner-t3 observe --project demo --thread recovery-a --run initial-recovery-a --supervisor current-thread\r",
      },
      {
        threadId: "current-thread",
        terminalId: b,
        data: "issue-runner-t3 observe --project demo --thread recovery-b --run initial-recovery-b --supervisor current-thread\r",
      },
      { threadId: "current-thread", terminalId: a, data: "\x03" },
      {
        threadId: "current-thread",
        terminalId: a,
        data: "issue-runner-t3 observe --project demo --thread recovery-a --run initial-recovery-a --supervisor current-thread\r",
      },
    ],
  );
  assert.deepEqual(
    operations
      .filter((call) => call.tag === "terminal.close")
      .map((call) => call.payload),
    [{ threadId: "current-thread", terminalId: a, deleteHistory: false }],
  );
});

test("Observer Terminal operations fail closed on unsafe IDs, malformed status and uncertain cleanup", async (t) => {
  const { run, calls } = await fixture(t);
  for (const args of [
    ["--observe", "current-thread", "initial"],
    ["--observe", "recovery;echo", "initial"],
    ["--observe", "mcp%3Arecovery", "initial"],
    ["--observe", "mcp:recovery", "run:thread:mcp%3Arecovery:ordinal:1;echo"],
    ["--observe", "mcp:recovery", "run:thread:mcp%3Arecovery:ordinal:%PATH%"],
    ["--observe", "mcp:recovery", "run:thread:mcp%3Aother:ordinal:1"],
    ["--observe", "mcp:foo:bar", "run:thread:mcp%3Afoo%3Abar:ordinal:1"],
    ["--stop-observer", "term-1"],
  ]) {
    assert.notEqual(run(args).status, 0);
  }
  await assert.rejects(calls(), { code: "ENOENT" });
  const launch = run(["--observe", "recovery", "initial"]);
  assert.equal(launch.status, 0, launch.stderr);
  const id = launch.stdout.match(
    /Observer Terminal (issue-runner-observer-[a-f0-9]{64})/,
  )[1];
  const malformed = run(["--stop-observer", id], "malformed-status");
  assert.notEqual(malformed.status, 0);
  assert.match(malformed.stderr, /Invalid Terminal metadata/);
  assert.equal(
    (await calls()).filter((call) => call.tag === "terminal.close").length,
    0,
  );
  const failed = run(["--stop-observer", id], "keep-open");
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /closure is unconfirmed/);
  const stillThere = run(["--observer-status", id]);
  assert.equal(JSON.parse(stillThere.stdout).status, "running");
  const rejected = run(["--stop-observer", id], "reject-close");
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /terminal.close was rejected/);
  const duplicate = run(["--observe", "recovery", "initial"]);
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /Observer Terminal already exists/);
});

test("an exited Observer is reconciled before restarting the same Recovery Thread", async (t) => {
  const { run, calls } = await fixture(t);
  const start = () => run(["--observe", "recovery", "initial"]);
  const initial = start();
  assert.equal(initial.status, 0, initial.stderr);
  const id = initial.stdout.match(
    /Observer Terminal (issue-runner-observer-[a-f0-9]{64})/,
  )[1];
  const prior = run(["--observer-status", id], "exited-observer");
  assert.equal(prior.status, 0, prior.stderr);
  assert.deepEqual(JSON.parse(prior.stdout), {
    threadId: "current-thread",
    terminalId: id,
    status: "exited",
    hasRunningSubprocess: false,
  });
  const stopped = run(["--stop-observer", id], "exited-observer");
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(JSON.parse(stopped.stdout).status, "closed");
  assert.equal(start().status, 0);
  const operations = await calls();
  assert.equal(
    operations.filter(
      (call) => call.tag === "terminal.write" && call.payload.data === "\x03",
    ).length,
    0,
  );
  assert.deepEqual(
    operations
      .filter((call) => call.tag === "terminal.open")
      .map((call) => call.payload.terminalId),
    [id, id],
  );
});

test("Observer shutdown requires positive termination evidence before closing the Terminal", async (t) => {
  for (const [mode, interruptCount, snapshots] of [
    ["absent-observer", 0, 1],
    ["starting-observer", 0, 1],
    ["interrupt-continues", 1, 41],
    ["interrupt-disappears", 1, 2],
    ["interrupt-starting", 1, 2],
  ]) {
    await t.test(mode, async (t) => {
      const { run, calls } = await fixture(t);
      const launched = run(["--observe", "recovery", "initial"]);
      assert.equal(launched.status, 0, launched.stderr);
      const id = launched.stdout.match(
        /Observer Terminal (issue-runner-observer-[a-f0-9]{64})/,
      )[1];
      const before = (await calls()).length;
      const stopped = run(["--stop-observer", id], mode);
      assert.equal(stopped.status, 1, stopped.stderr);
      assert.match(
        stopped.stderr,
        /Observer termination is unconfirmed\. Reconcile the exact Terminal before restarting\./,
      );
      assert.doesNotMatch(stopped.stdout, /"status"\s*:\s*"closed"/);
      const operations = (await calls()).slice(before);
      assert.equal(
        operations.filter((call) => call.tag === "subscribeTerminalMetadata")
          .length,
        snapshots,
      );
      assert.deepEqual(
        operations
          .filter((call) => call.tag === "terminal.write")
          .map((call) => call.payload),
        Array.from({ length: interruptCount }, () => ({
          threadId: "current-thread",
          terminalId: id,
          data: "\x03",
        })),
      );
      assert.equal(
        operations.filter((call) => call.tag === "terminal.close").length,
        0,
      );

      // A subsequent authoritative snapshot can reconcile the uncertainty.
      const status = run(["--observer-status", id]);
      assert.equal(status.status, 0, status.stderr);
      assert.deepEqual(JSON.parse(status.stdout), {
        threadId: "current-thread",
        terminalId: id,
        status: "running",
        hasRunningSubprocess: true,
      });
      const reconciled = run(["--stop-observer", id]);
      assert.equal(reconciled.status, 0, reconciled.stderr);
      assert.deepEqual(JSON.parse(reconciled.stdout), {
        threadId: "current-thread",
        terminalId: id,
        status: "closed",
      });
      assert.deepEqual(
        (await calls())
          .filter((call) => call.tag === "terminal.close")
          .map((call) => call.payload),
        [{ threadId: "current-thread", terminalId: id, deleteHistory: false }],
      );
    });
  }
});
