import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers/promises";
import "node:path";
import "node:os";

const record = (value) =>
  appendFileSync(process.env.RPC_LOG, `${JSON.stringify(value)}\n`);
const mode = process.env.RPC_MODE;
const uncertainInterrupt = [
  "interrupt-continues",
  "interrupt-disappears",
  "interrupt-starting",
].includes(mode);
if (mode === "interrupt-continues") {
  // Advance only the shutdown polling clock; leave RPC timeouts untouched.
  let now = Date.now();
  const sleep = timers.setTimeout;
  Date.now = () => now;
  timers.setTimeout = async (ms, value, options) => {
    if (ms !== 250) return sleep(ms, value, options);
    now += ms;
    return value;
  };
}
// Exercise command selection without changing the fixture's native filesystem paths.
if (process.env.RPC_PLATFORM)
  Object.defineProperty(process, "platform", {
    value: process.env.RPC_PLATFORM,
  });

childProcess.execFileSync = (file, args, options) => {
  assert.equal(file, "t3");
  assert.equal(options.shell, process.platform === "win32");
  record({ args });
  if (args[0] === "thread") return "{}";
  assert.deepEqual(args, [
    "auth",
    "session",
    "issue",
    ...(args.includes("terminal:operate")
      ? ["--scope", "terminal:operate"]
      : []),
    ...(args.includes("terminal:read") ? ["--scope", "terminal:read"] : []),
    "--ttl",
    "5m",
    "--token-only",
  ]);
  return "fixture-token\n";
};
syncBuiltinESMExports();

globalThis.fetch = async (url, options) => {
  assert.equal(
    String(url),
    "http://127.0.0.1:4242/api/auth/websocket-ticket/rpc",
  );
  assert.equal(options.method, "POST");
  assert.equal(options.headers.Authorization, "Bearer fixture-token");
  assert.equal(options.redirect, "error");
  record({ ticket: true });
  return Response.json({ ticket: "fixture-ticket" });
};

function readTerminalMetadata() {
  const sessions = new Map();
  let interrupted = false;
  for (const operation of readFileSync(process.env.RPC_LOG, "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse)) {
    const fields = operation.payload;
    if (!fields?.terminalId || operation.rejected) continue;
    const key = JSON.stringify([fields.threadId, fields.terminalId]);
    if (operation.tag === "terminal.open")
      sessions.set(key, {
        ...fields,
        status: "running",
        hasRunningSubprocess: false,
      });
    if (operation.tag === "terminal.write") {
      const interrupt = fields.data === "\x03";
      if (interrupt) interrupted = true;
      sessions.get(key).hasRunningSubprocess =
        !interrupt || operation.subprocessContinues === true;
    }
    if (operation.tag === "terminal.close" && !operation.retained)
      sessions.delete(key);
  }
  return observedMetadata([...sessions.values()], interrupted);
}

function observedMetadata(terminals, interrupted) {
  if (mode === "runner-failed" && terminals[0]) {
    delete terminals[0].status;
    terminals[0].hasRunningSubprocess = false;
  }
  if (
    mode === "absent-observer" ||
    (mode === "interrupt-disappears" && interrupted)
  )
    return [];
  if (
    (mode === "starting-observer" ||
      (mode === "interrupt-starting" && interrupted)) &&
    terminals[0]
  )
    Object.assign(terminals[0], {
      status: "starting",
      hasRunningSubprocess: false,
    });
  if (mode === "malformed-status" && terminals[0])
    delete terminals[0].hasRunningSubprocess;
  if (mode === "exited-observer" && terminals[0])
    Object.assign(terminals[0], {
      status: "exited",
      hasRunningSubprocess: false,
    });
  return terminals;
}

function terminalReceipt(tag, payload) {
  if (
    (mode === "reject-write" && tag === "terminal.write") ||
    (mode === "reject-close" && tag === "terminal.close")
  )
    return { _tag: "Failure", cause: [] };
  return {
    _tag: "Success",
    value:
      tag === "terminal.open"
        ? {
            ...payload,
            status: mode === "failed-open" ? "error" : "running",
            ...(mode === "wrong-thread" ? { threadId: "other-thread" } : {}),
          }
        : undefined,
  };
}

globalThis.WebSocket = class extends EventTarget {
  constructor(url) {
    super();
    assert.equal(url.origin, "ws://127.0.0.1:4242");
    assert.equal(url.pathname, "/ws");
    assert.equal(url.searchParams.get("wsTicket"), "fixture-ticket");
    queueMicrotask(() => this.dispatchEvent(new Event("open")));
  }
  send(message) {
    const request = JSON.parse(message);
    if (request._tag === "Interrupt") return;
    assert.equal(request._tag, "Request");
    const { tag, payload } = request;
    const exit = terminalReceipt(tag, payload);
    const rejected =
      exit._tag === "Failure" ||
      (tag === "terminal.open" &&
        (exit.value.status !== "running" ||
          exit.value.threadId !== payload.threadId));
    record({
      ...request,
      ...(rejected ? { rejected: true } : {}),
      ...(uncertainInterrupt &&
      tag === "terminal.write" &&
      payload.data === "\x03"
        ? { subprocessContinues: true }
        : {}),
      ...(mode === "keep-open" && tag === "terminal.close"
        ? { retained: true }
        : {}),
    });
    assert.ok(
      [
        "terminal.open",
        "terminal.write",
        "terminal.close",
        "terminal.observe",
        "subscribeTerminalMetadata",
      ].includes(tag),
    );
    if (tag === "subscribeTerminalMetadata") {
      const terminals = readTerminalMetadata();
      this.respond({
        _tag: "Chunk",
        requestId: request.id,
        values: [{ type: "snapshot", terminals }],
      });
      return;
    }
    if (tag === "terminal.observe") {
      const snapshot = {
        threadId: mode === "wrong-thread" ? "other-thread" : payload.threadId,
        terminalId: mode === "wrong-terminal" ? "term-2" : payload.terminalId,
        status: "running",
        history:
          mode === "runner-failed"
            ? "\x1b[31mStartup failed\x1b[0m\r\n"
            : "Running",
      };
      this.respond({
        _tag: "Chunk",
        requestId: request.id,
        values: [
          mode === "closed"
            ? { type: "closed" }
            : { type: "snapshot", snapshot },
        ],
      });
      return;
    }
    this.respond({ _tag: "Exit", requestId: request.id, exit });
  }
  respond(message) {
    queueMicrotask(() =>
      this.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify(message),
        }),
      ),
    );
  }
  close() {
    record({ closed: true });
  }
};
