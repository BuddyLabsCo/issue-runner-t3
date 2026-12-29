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
  const run = (args, mode = "", platform = "linux") =>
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
  const expected = {
    running: {
      history: "Running",
      status: "running",
      exitCode: null,
      exitSignal: null,
      hasRunningSubprocess: true,
    },
    "runner-failed": {
      history: "Startup failed\r\n",
      status: "running",
      exitCode: null,
      exitSignal: null,
      hasRunningSubprocess: false,
    },
    exited: {
      history: "issue-runner-t3 run --project=demo --issue 42\r\n",
      status: "exited",
      exitCode: 0,
      exitSignal: 0,
      hasRunningSubprocess: false,
    },
    "partial-observe": {
      history: "Partial",
      status: "exited",
      exitCode: 3,
      exitSignal: 9,
      hasRunningSubprocess: false,
    },
  };
  for (const [mode, output] of Object.entries(expected)) {
    const result = run(["--read", terminalId], mode);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), output);
  }
  const reads = (await calls()).slice(start);
  for (const call of reads.filter((call) => call.args?.[0] === "auth")) {
    assert.ok(call.args.includes("terminal:read"));
    assert.ok(!call.args.includes("terminal:operate"));
  }
  const requests = reads.filter((call) => call.tag);
  assert.deepEqual(
    requests.map((call) => call.tag),
    Array.from({ length: Object.keys(expected).length }, () => [
      "subscribeTerminalMetadata",
      "terminal.observe",
    ]).flat(),
  );
  assert.deepEqual(requests[1].payload, {
    threadId: "current-thread",
    terminalId,
    maxHistoryBytes: 16384,
  });
});

test("--read rejects missing, closed or mismatched Terminals without exposing output", async (t) => {
  const { run, calls } = await fixture(t);
  const result = run(["--issue", "42"]);
  assert.equal(result.status, 0, result.stderr);
  const terminalId = result.stdout.match(/T3 terminal (\S+)/)[1];
  const start = (await calls()).length;
  for (const mode of [
    "absent-terminal",
    "closed",
    "wrong-thread",
    "wrong-terminal",
    "malformed-metadata",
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
      const messages = await calls();
      const write = messages.find((call) => call.tag === "terminal.write");
      assert.equal(
        write.payload.data,
        "issue-runner-t3 run --project=demo --issue 42\r",
      );
      const tags = messages.filter((call) => call.tag).map((call) => call.tag);
      if (platform === "darwin") {
        assert.deepEqual(tags, ["terminal.attach", "terminal.write"]);
        assert.equal(write.payload.expectedPid, 4242);
      } else {
        assert.deepEqual(tags, ["terminal.open", "terminal.write"]);
        assert.equal("expectedPid" in write.payload, false);
      }
    });
  }
});

test("skill launcher never resends an unacknowledged or rejected command", async (t) => {
  for (const platform of ["linux", "darwin"]) {
    await t.test(platform, async (t) => {
      const { run, calls } = await fixture(t);
      const result = run(["--parent", "42"], "reject-write", platform);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /inspect the terminal before retrying/i);
      assert.equal(
        (await calls()).filter((call) => call.tag === "terminal.write").length,
        1,
      );
    });
  }
});

test("macOS launcher waits for bracketed paste readiness before writing with the shell PID", async (t) => {
  const { launch, run, calls } = await fixture(t);
  const result = run(["--issue", "42"], "darwin-split-paste", "darwin");
  assert.equal(result.status, 0, result.stderr);
  const messages = await calls();
  const attaches = messages.filter((call) => call.tag === "terminal.attach");
  assert.equal(attaches.length, 1);
  assert.equal(attaches[0].payload.threadId, "current-thread");
  assert.equal(attaches[0].payload.cwd, launch);
  assert.equal(attaches[0].payload.stopOnSettle, false);
  assert.equal(attaches[0].payload.maxHistoryBytes, 16384);
  const writes = messages.filter((call) => call.tag === "terminal.write");
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].payload, {
    threadId: "current-thread",
    terminalId: attaches[0].payload.terminalId,
    data: "issue-runner-t3 run --project=demo --issue 42\r",
    expectedPid: 4242,
  });
  const outputs = messages.filter((call) => call.streamEvent === "output");
  assert.deepEqual(
    outputs.map((call) => call.data),
    ["\x1b[?2004l", "\x1b[?20", "04h"],
  );
  const events = messages.filter((call) => call.streamEvent);
  assert.deepEqual(
    events.map((call) => call.streamEvent),
    ["activity", "output", "output", "output"],
  );
  const writeIndex = messages.findIndex(
    (call) => call.tag === "terminal.write",
  );
  assert.ok(messages.indexOf(outputs.at(-1)) < writeIndex);
});

test("macOS launcher accepts bracketed paste readiness from snapshot history", async (t) => {
  const { run, calls } = await fixture(t);
  const result = run(["--issue", "42"], "darwin-history-paste", "darwin");
  assert.equal(result.status, 0, result.stderr);
  const messages = await calls();
  const events = messages.filter((call) => call.streamEvent);
  assert.deepEqual(
    events.map((call) => call.streamEvent),
    ["activity"],
  );
  const write = messages.find((call) => call.tag === "terminal.write");
  assert.equal(write.payload.expectedPid, 4242);
});

test("macOS launcher waits for a quiet idle shell when bracketed paste is unavailable", async (t) => {
  const { run, calls } = await fixture(t);
  const result = run(["--issue", "42"], "darwin-quiet-fallback", "darwin");
  assert.equal(result.status, 0, result.stderr);
  const messages = await calls();
  const events = messages.filter((call) => call.streamEvent);
  assert.deepEqual(
    events.map((call) => call.streamEvent),
    ["activity", "output", "activity", "output", "restarted"],
  );
  const write = messages.find((call) => call.tag === "terminal.write");
  assert.equal(write.payload.expectedPid, 4242);
  const writeIndex = messages.indexOf(write);
  assert.ok(messages.indexOf(events[2]) < writeIndex);
  assert.ok(messages.indexOf(events[3]) < writeIndex);
  assert.ok(messages.indexOf(events[4]) < writeIndex);
  assert.equal(write.afterCap, false);
});

test("macOS launcher retries once with a fresh Terminal when the shell exits before the command is written", async (t) => {
  const { run, calls } = await fixture(t);
  const result = run(["--issue", "42"], "darwin-prewrite-exit-once", "darwin");
  assert.equal(result.status, 0, result.stderr);
  const messages = await calls();
  const attaches = messages.filter((call) => call.tag === "terminal.attach");
  assert.equal(attaches.length, 2);
  const [first, second] = attaches.map((call) => call.payload.terminalId);
  assert.notEqual(first, second);
  const close = messages.find((call) => call.tag === "terminal.close");
  assert.deepEqual(close.payload, {
    threadId: "current-thread",
    terminalId: first,
    deleteHistory: true,
  });
  const writes = messages.filter((call) => call.tag === "terminal.write");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].payload.terminalId, second);
  assert.equal(writes[0].payload.expectedPid, 4243);
  assert.ok(
    result.stdout.includes(`Runner command sent to T3 terminal ${second}.`),
  );
});

test("macOS launcher fails loudly when the shell keeps exiting before the command is written", async (t) => {
  const { run, calls } = await fixture(t);
  const result = run(["--issue", "42"], "darwin-prewrite-exit-twice", "darwin");
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const messages = await calls();
  const attaches = messages.filter((call) => call.tag === "terminal.attach");
  assert.equal(attaches.length, 2);
  assert.equal(
    messages.filter((call) => call.tag === "terminal.write").length,
    0,
  );
  assert.equal(
    messages.filter((call) => call.tag === "terminal.close").length,
    1,
  );
  const second = attaches[1].payload.terminalId;
  assert.match(result.stderr, /status exited/);
  assert.match(result.stderr, /exitCode 0/);
  assert.match(result.stderr, /exitSignal 0/);
  assert.ok(result.stderr.includes(second));
});

test("macOS launcher preserves exited lifecycle details when closed follows", async (t) => {
  const { run, calls } = await fixture(t);
  const result = run(["--issue", "42"], "darwin-exited-then-closed", "darwin");
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const messages = await calls();
  assert.equal(
    messages.filter((call) => call.tag === "terminal.attach").length,
    2,
  );
  assert.equal(
    messages.filter((call) => call.tag === "terminal.close").length,
    1,
  );
  assert.equal(
    messages.filter((call) => call.tag === "terminal.write").length,
    0,
  );
  assert.match(result.stderr, /status exited/);
  assert.match(result.stderr, /exitCode 7/);
  assert.match(result.stderr, /exitSignal null/);
});

test("macOS launcher treats attach rejection or pre-snapshot Exit as fatal", async (t) => {
  for (const [mode, pattern] of [
    ["darwin-attach-rejected", /rejected terminal attach/i],
    ["darwin-attach-exit", /did not acknowledge terminal attach/i],
  ]) {
    await t.test(mode, async (t) => {
      const { run, calls } = await fixture(t);
      const result = run(["--issue", "42"], mode, "darwin");
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, pattern);
      const messages = await calls();
      assert.equal(
        messages.filter((call) => call.tag === "terminal.attach").length,
        1,
      );
      assert.ok(!messages.some((call) => call.tag === "terminal.close"));
      assert.ok(!messages.some((call) => call.tag === "terminal.write"));
    });
  }
});

test("macOS launcher fails loudly when the shell exits after the command is written", async (t) => {
  const { run, calls } = await fixture(t);
  const result = run(["--issue", "42"], "darwin-postwrite-exit", "darwin");
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const messages = await calls();
  assert.equal(
    messages.filter((call) => call.tag === "terminal.attach").length,
    1,
  );
  const writes = messages.filter((call) => call.tag === "terminal.write");
  assert.equal(writes.length, 1);
  assert.match(result.stderr, /status exited/);
  assert.match(result.stderr, /exitCode 0/);
  assert.match(result.stderr, /exitSignal 0/);
  assert.match(result.stderr, /inspect the terminal before retrying/i);
  assert.ok(result.stderr.includes(writes[0].payload.terminalId));
});

test("macOS launcher stops when T3 attaches the wrong thread or fails to start the shell", async (t) => {
  for (const [mode, attaches] of [
    ["wrong-thread", 1],
    ["failed-open", 2],
    ["darwin-bad-cwd", 1],
  ]) {
    await t.test(mode, async (t) => {
      const { run, calls } = await fixture(t);
      const result = run(["--document"], mode, "darwin");
      assert.notEqual(result.status, 0);
      const messages = await calls();
      assert.equal(
        messages.filter((call) => call.tag === "terminal.attach").length,
        attaches,
      );
      assert.ok(!messages.some((call) => call.tag === "terminal.write"));
      if (mode === "darwin-bad-cwd")
        assert.match(result.stderr, /expected terminal/);
    });
  }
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
