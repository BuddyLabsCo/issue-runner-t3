import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { deliveryCapabilities } from "./delivery-project.mjs";

// The Terminal fixture owns independent subprocesses. Advance only the
// Observer's polling delay, leaving MCP and actual Core Run timing intact.
async function startObservedTerminal(cli, launch, id, command) {
  const clock = await mkdtemp(join(launch, "clock-" + id + "-"));
  let child, exited;
  const finished = cli(command, {
    control: (process) => {
      child = process;
    },
    timeout: 90_000,
    env: {
      T3CODE_THREAD_ID: "supervisor-" + id,
      NODE_OPTIONS: `--import=${new URL("./observer-clock.mjs", import.meta.url).href}`,
      OBSERVER_CLOCK: clock,
    },
  }).then((result) => {
    exited = result;
    return result;
  });
  void finished.catch(() => {});
  return {
    get pid() {
      return child.pid;
    },
    async poll(number) {
      const file = join(clock, "sleep-" + number);
      const end = Date.now() + 35_000;
      while (!existsSync(file) && Date.now() < end) {
        assert.equal(exited, undefined, exited?.output);
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      assert.ok(
        existsSync(file),
        `Observer ${id} did not finish poll ${number}`,
      );
      assert.equal(await readFile(file, "utf8"), "5000");
    },
    advance: (number) => writeFile(join(clock, "advance-" + number), ""),
    async stop() {
      child.kill("SIGTERM");
      const result = await finished;
      assert.ok(
        result.code === 0 ||
          (process.platform === "win32" && result.code === null),
        result.output,
      );
    },
    async dispose() {
      if (child && !exited) child.kill("SIGTERM");
      await finished.catch(() => {});
    },
  };
}

export function recoveryLifecycle(
  cli,
  launch,
  checkout,
  packageRoot,
  { workerSnapshot, recordSupervisorWake, runSkillHelper },
) {
  const recoveryWakes = [],
    recoveryOperations = [];
  const recoveryRuns = new Map();
  const observers = [];
  const terminalHome = join(launch, "terminal-home");
  const rpcLog = join(terminalHome, "rpc.log");
  const terminalCalls = async () =>
    (await readFile(rpcLog, "utf8")).trim().split("\n").map(JSON.parse);
  const terminal = (id, args) =>
    cli(["supervisor-" + id, launch, "demo", ...args], {
      entry: join(
        packageRoot,
        "skills",
        "issue-runner-t3",
        "scripts",
        "launch-terminal.mjs",
      ),
      env: {
        T3CODE_HOME: terminalHome,
        RPC_LOG: rpcLog,
        NODE_OPTIONS: `--import=${new URL("./terminal-rpc-substitute.mjs", import.meta.url).href}`,
      },
    });
  async function startObserver(id, receipt) {
    const started = await terminal(id, [
      "--observe",
      receipt.threadId,
      receipt.runId,
    ]);
    assert.equal(started.code, 0, started.output);
    const terminalId = started.output.match(
      /Observer Terminal (issue-runner-observer-[a-f0-9]{64})/,
    )[1];
    const calls = await terminalCalls();
    const opened = calls.findLast((call) => call.tag === "terminal.open");
    assert.deepEqual(
      { ...opened.payload, cwd: await realpath(opened.payload.cwd) },
      {
        threadId: "supervisor-" + id,
        terminalId,
        cwd: await realpath(launch),
        stopOnSettle: false,
      },
    );
    const written = calls.findLast((call) => call.tag === "terminal.write");
    assert.equal(written.payload.threadId, opened.payload.threadId);
    assert.equal(written.payload.terminalId, terminalId);
    // Feed the actual native write's command to the packed Observer subprocess.
    const [executable, ...command] = written.payload.data.trim().split(" ");
    assert.equal(executable, "issue-runner-t3");
    assert.deepEqual(command, [
      "observe",
      "--project",
      "demo",
      "--thread",
      receipt.threadId,
      "--run",
      receipt.runId,
      "--supervisor",
      opened.payload.threadId,
    ]);
    const process = await startObservedTerminal(cli, launch, id, command);
    const observer = { ...process, id, terminalId, receipt };
    observers.push(observer);
    return observer;
  }
  async function stopObserver(observer) {
    const stopped = await terminal(observer.id, [
      "--stop-observer",
      observer.terminalId,
    ]);
    assert.equal(stopped.code, 0, stopped.output);
    assert.deepEqual(JSON.parse(stopped.output), {
      threadId: "supervisor-" + observer.id,
      terminalId: observer.terminalId,
      status: "closed",
    });
    // The terminal substitute acknowledges closure of this subprocess only.
    await observer.stop();
    const status = await terminal(observer.id, [
      "--observer-status",
      observer.terminalId,
    ]);
    assert.equal(status.code, 0, status.output);
    assert.equal(JSON.parse(status.output).status, "absent");
  }
  const fixtureReport = (id, runId) =>
    runId.startsWith("initial")
      ? `Investigation ${id}: recommend the authorized fixture repair.`
      : `Verification ${id}: fixture repair completed; check evidence retained.`;
  async function readReport(nativeTool, wake) {
    const snapshot = await nativeTool("t3_thread_read", {
      threadId: wake.threadId,
      view: "messages",
    });
    assert.equal(snapshot.thread.threadId, wake.threadId);
    assert.equal(snapshot.thread.latestRunId, wake.runId);
    const item = snapshot.items.find(
      (item) => item.runId === wake.runId && item.type === "assistant_message",
    );
    assert.equal(item.sourceThreadId, wake.threadId);
    return item.text;
  }
  return {
    matches: (name, args) =>
      /^(recovery|supervisor)-[ab]$/.test(args.threadId ?? "") ||
      (name === "t3_thread_launch" && args.title === "Recovery: fixture/repo"),
    respond(name, args) {
      if (name === "t3_thread_launch") {
        const context = JSON.parse(
          args.message.match(/```json\n([\s\S]*?)\n```/)[1],
        );
        const id = context.supervisorThreadId.at(-1);
        assert.ok(["a", "b"].includes(id));
        assert.equal(recoveryRuns.has(id), false);
        assert.equal(args.projectId, "project");
        assert.deepEqual(args.workspaceStrategy, { type: "root" });
        assert.equal(args.runtimeMode, "full-access");
        assert.ok(!Object.hasOwn(args, "modelSelection"));
        assert.ok(args.clientRequestId);
        const runId = "initial-" + id;
        recoveryRuns.set(id, [{ runId, ordinal: 1, status: "completed" }]);
        return {
          threadId: "recovery-" + id,
          projectId: "project",
          runId,
          status: "completed",
        };
      }
      recoveryOperations.push({
        name,
        threadId: args.threadId,
        view: args.view,
      });
      const id = args.threadId.at(-1);
      if (name === "t3_thread_read") {
        const runs = args.threadId.startsWith("recovery")
          ? recoveryRuns.get(id)
          : [];
        assert.ok(runs);
        return workerSnapshot(
          checkout,
          {
            threadId: args.threadId,
            runtimeMode: "full-access",
            worktreePath: null,
            latestRunId: runs[0]?.runId ?? null,
            runCount: runs.length,
            link: "t3code://thread/" + args.threadId,
          },
          runs,
          args.view === "messages"
            ? runs.map(({ runId }, index) => ({
                type: "assistant_message",
                sourceThreadId: args.threadId,
                visibility: "local",
                runId,
                position: runs.length - index,
                text: fixtureReport(id, runId),
              }))
            : [],
        );
      }
      if (name === "t3_queue") return { items: [], nextCursor: null };
      if (name === "t3_thread_send" && args.threadId.startsWith("supervisor")) {
        const receipt = recordSupervisorWake(args, recoveryWakes);
        assert.equal(recoveryWakes.at(-1).threadId, "recovery-" + id);
        return { ...receipt, threadId: args.threadId };
      }
      if (name === "t3_thread_send" && args.threadId.startsWith("recovery")) {
        assert.equal(args.mode, "queue");
        assert.equal(args.clientRequestId, "authorization-" + id);
        assert.match(
          args.message,
          /^Resume as Recovery Agent\. Review your role instructions if needed\.\n/,
        );
        assert.match(args.message, /Authorized fixture repair/);
        const runs = recoveryRuns.get(id);
        assert.equal(runs.length, 1);
        const runId = "repair-" + id;
        runs.unshift({ runId, ordinal: 2, status: "completed" });
        return {
          threadId: args.threadId,
          messageId: "repair-message-" + id,
          runId,
          delivery: "queued",
          status: "queued",
        };
      }
      assert.fail(`Unexpected Recovery operation ${name}`);
    },
    async beforeExit(nativeTool) {
      // The completed Core Run has finished all Git work; only the exit
      // acknowledgement remains. Give the disposable checkout a GitHub identity.
      execFileSync("git", [
        "-C",
        checkout,
        "remote",
        "set-url",
        "origin",
        "https://github.com/fixture/repo.git",
      ]);
      await mkdir(join(terminalHome, "userdata"), { recursive: true });
      await writeFile(
        join(terminalHome, "userdata", "server-runtime.json"),
        JSON.stringify({ origin: "http://127.0.0.1:4242" }),
      );
      for (const id of ["a", "b"]) {
        const supervisorId = "supervisor-" + id;
        const project = await nativeTool("t3_project_read", {
          projectId: "project",
        });
        const { thread } = await nativeTool("t3_thread_read", {
          threadId: supervisorId,
        });
        const prepared = await runSkillHelper(
          cli,
          packageRoot,
          "prepare-recovery.mjs",
          {
            project,
            thread,
            capabilities: {
              ...deliveryCapabilities(supervisorId),
              inheritedProviderInstanceId: "fixture",
            },
            exception: "Fixture exception " + id,
            resourcePaths: [checkout],
          },
        );
        assert.equal(prepared.code, 0, prepared.output);
        const receipt = await nativeTool(
          "t3_thread_launch",
          JSON.parse(prepared.output),
        );
        assert.deepEqual(receipt, {
          threadId: "recovery-" + id,
          projectId: "project",
          runId: "initial-" + id,
          status: "completed",
        });
        const launched = await nativeTool("t3_thread_read", {
          threadId: receipt.threadId,
        });
        assert.equal(launched.thread.worktreePath, null);
        assert.equal(launched.thread.parentThreadId, null);
        await startObserver(id, receipt);
      }
      const [a, b] = observers;
      assert.notEqual(a.pid, b.pid);
      await Promise.all([a.poll(1), b.poll(1)]);
      assert.deepEqual(recoveryWakes.map((w) => w.runId).sort(), [
        "initial-a",
        "initial-b",
      ]);
    },
    async afterExit(nativeTool) {
      const [a, b] = observers;
      // Script a fixed operator authorization, not an AI decision. The real
      // Observers supply wake identities; public native calls carry the reports.
      const reminder = (
        await readFile(
          join(
            packageRoot,
            "skills",
            "issue-runner-t3",
            "references",
            "recovery-resume.md",
          ),
          "utf8",
        )
      ).trim();
      for (const id of ["a", "b"]) {
        const wake = recoveryWakes.find((w) => w.threadId === "recovery-" + id);
        assert.equal(
          await readReport(nativeTool, wake),
          fixtureReport(id, "initial-" + id),
        );
        const queue = await nativeTool("t3_queue", {
          threadId: wake.threadId,
          action: "list",
          limit: 1,
        });
        assert.deepEqual(queue.items, []);
        const receipt = await nativeTool("t3_thread_send", {
          threadId: wake.threadId,
          mode: "queue",
          message: reminder + "\nAuthorized fixture repair within scope.",
          clientRequestId: "authorization-" + id,
        });
        assert.equal(receipt.threadId, wake.threadId);
        assert.equal(receipt.runId, "repair-" + id);
      }
      await Promise.all([a.advance(1), b.advance(1)]);
      await Promise.all([a.poll(2), b.poll(2)]);
      assert.deepEqual(recoveryWakes.map((w) => w.runId).sort(), [
        "initial-a",
        "initial-b",
        "repair-a",
        "repair-b",
      ]);
      for (const id of ["a", "b"]) {
        const wake = recoveryWakes.find((w) => w.runId === "repair-" + id);
        assert.equal(
          await readReport(nativeTool, wake),
          fixtureReport(id, "repair-" + id),
        );
      }
      await stopObserver(a);
      const aOperations = recoveryOperations.filter((op) =>
        op.threadId.endsWith("-a"),
      );
      recoveryRuns
        .get("b")
        .unshift({ runId: "last-b", ordinal: 3, status: "completed" });
      await b.advance(2);
      await b.poll(3);
      assert.deepEqual(
        recoveryOperations.filter((op) => op.threadId.endsWith("-a")),
        aOperations,
      );
      assert.equal(recoveryWakes.at(-1).runId, "last-b");
      // Reconcile a prior closed Observer before restarting the same Thread.
      const restarted = await startObserver("a", a.receipt);
      assert.equal(restarted.terminalId, a.terminalId);
      await restarted.poll(1);
      assert.deepEqual(
        recoveryWakes
          .filter((w) => w.threadId === "recovery-a")
          .map((w) => w.runId),
        ["initial-a", "repair-a", "initial-a", "repair-a"],
      );
      await stopObserver(restarted);
      await stopObserver(b);
      const closed = (await terminalCalls())
        .filter((call) => call.tag === "terminal.close")
        .map((call) => call.payload);
      assert.deepEqual(
        closed,
        [a, restarted, b].map((observer) => ({
          threadId: "supervisor-" + observer.id,
          terminalId: observer.terminalId,
          deleteHistory: false,
        })),
      );
      assert.deepEqual(
        recoveryWakes
          .filter((w) => w.threadId === "recovery-b")
          .map((w) => w.runId),
        ["initial-b", "repair-b", "last-b"],
      );
      assert.equal(
        recoveryOperations.filter((op) => op.view === "messages").length,
        4,
      );
      // The substitute rejects unexpected mutations, including archive or Worktree creation.
    },
    async dispose() {
      await Promise.all(observers.map((observer) => observer.dispose()));
    },
  };
}
