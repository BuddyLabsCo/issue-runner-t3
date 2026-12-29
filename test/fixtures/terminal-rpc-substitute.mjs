import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import "node:path";
import "node:os";

const record = (value) =>
  appendFileSync(process.env.RPC_LOG, `${JSON.stringify(value)}\n`);
const mode = process.env.RPC_MODE;
const rawSetTimeout = globalThis.setTimeout;
const timeScale = Number(process.env.RPC_TIME_SCALE || 12);
globalThis.setTimeout = (callback, delay, ...args) =>
  rawSetTimeout(
    callback,
    typeof delay === "number" && delay >= 100 ? delay / timeScale : delay,
    ...args,
  );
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

const sessionDefaults = {
  status: "running",
  exitCode: null,
  exitSignal: null,
  hasRunningSubprocess: false,
};

function applySessionOperation(sessions, operation) {
  const fields = operation.payload;
  if (!fields?.terminalId || operation.rejected) return;
  const key = JSON.stringify([fields.threadId, fields.terminalId]);
  if (operation.tag === "terminal.open" || operation.tag === "terminal.attach")
    sessions.set(key, { ...fields, ...sessionDefaults });
  if (operation.tag === "terminal.write" && sessions.get(key))
    sessions.get(key).hasRunningSubprocess = true;
  if (operation.tag === "terminal.close") sessions.delete(key);
}

function configureSessionMode(terminals) {
  const terminal = terminals[0];
  if (!terminal) return;
  if (mode === "runner-failed") {
    delete terminal.status;
    terminal.hasRunningSubprocess = false;
  }
  if (mode === "exited")
    Object.assign(terminal, {
      status: "exited",
      exitCode: 0,
      exitSignal: 0,
      hasRunningSubprocess: false,
    });
  if (mode === "partial-observe")
    Object.assign(terminal, {
      status: "exited",
      exitCode: 3,
      exitSignal: 9,
      hasRunningSubprocess: false,
    });
  if (mode === "malformed-metadata") delete terminal.hasRunningSubprocess;
}

function readTerminalMetadata() {
  if (mode === "absent-terminal") return [];
  const sessions = new Map();
  for (const operation of readFileSync(process.env.RPC_LOG, "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse))
    applySessionOperation(sessions, operation);
  const terminals = [...sessions.values()];
  configureSessionMode(terminals);
  return terminals;
}

function terminalReceipt(tag, payload) {
  if (
    (mode === "reject-write" && tag === "terminal.write") ||
    (mode === "darwin-attach-rejected" && tag === "terminal.attach")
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

let attachCount = 0;
let activeAttach = null;
let capPassed = false;

function emitAttachEvents(attach, values) {
  if (!attach || activeAttach !== attach) return;
  for (const value of values) {
    record({
      streamEvent: value.type,
      ...(value.type === "output" ? { data: value.data } : {}),
    });
  }
  attach.send({
    _tag: "Chunk",
    requestId: attach.requestId,
    values,
  });
}

function emitAttachEvent(attach, value) {
  emitAttachEvents(attach, [value]);
}

function observeChunk(payload) {
  if (mode === "closed") return { type: "closed" };
  const exited = mode === "exited";
  const histories = {
    "runner-failed": "\x1b[31mStartup failed\x1b[0m\r\n",
    exited: "issue-runner-t3 run --project=demo --issue 42\r\n",
  };
  const snapshot = {
    threadId: mode === "wrong-thread" ? "other-thread" : payload.threadId,
    terminalId: mode === "wrong-terminal" ? "term-2" : payload.terminalId,
    history: histories[mode] ?? "Running",
  };
  if (mode === "partial-observe") {
    snapshot.history = "Partial";
  } else {
    Object.assign(snapshot, {
      status: exited ? "exited" : "running",
      exitCode: exited ? 0 : null,
      exitSignal: exited ? 0 : null,
    });
  }
  return { type: "snapshot", snapshot };
}

function schedulePostWriteExit(payload, rejected) {
  if (mode !== "darwin-postwrite-exit" || rejected) return;
  const terminal = activeAttach;
  rawSetTimeout(() => {
    emitAttachEvents(terminal, [
      {
        type: "exited",
        threadId: payload.threadId,
        terminalId: payload.terminalId,
        exitCode: 0,
        exitSignal: 0,
      },
      {
        type: "closed",
        threadId: payload.threadId,
        terminalId: payload.terminalId,
      },
    ]);
  }, 2);
}

function scheduleAttachEvents(terminal, payload, count) {
  const event = (type, fields = {}) => ({
    type,
    threadId: payload.threadId,
    terminalId: payload.terminalId,
    ...fields,
  });
  const at = (ms, value) =>
    rawSetTimeout(() => emitAttachEvent(terminal, value), ms);
  const atAll = (ms, values) =>
    rawSetTimeout(() => emitAttachEvents(terminal, values), ms);
  const output = (data) => event("output", { data });
  const activity = (hasRunningSubprocess) =>
    event("activity", { hasRunningSubprocess, label: "" });
  const quiet = 3_000 / timeScale;
  const exitedEvent = event("exited", { exitCode: 0, exitSignal: 0 });
  const busies = (ms) => at(ms, activity(true));
  if (mode === "darwin-prewrite-exit-once") {
    if (count === 1) at(2, exitedEvent);
    else at(2, output("\x1b[?2004h"));
    return;
  }
  if (mode === "darwin-prewrite-exit-twice") {
    at(2, exitedEvent);
    return;
  }
  if (mode === "darwin-exited-then-closed") {
    atAll(2, [
      { ...exitedEvent, exitCode: 7, exitSignal: null },
      event("closed"),
    ]);
    return;
  }
  if (mode === "darwin-split-paste") {
    busies(1);
    at(2, output("\x1b[?2004l"));
    at(4, output("\x1b[?20"));
    at(6, output("04h"));
    at(quiet * 1.5, activity(false));
    return;
  }
  if (mode === "darwin-history-paste") {
    busies(1);
    at(quiet * 1.5, activity(false));
    return;
  }
  if (mode === "darwin-quiet-fallback") {
    busies(quiet * 0.1);
    at(quiet * 0.25, output("work"));
    at(quiet * 1.5, activity(false));
    at(quiet * 1.8, output("more work"));
    at(quiet * 2.65, event("restarted"));
    return;
  }
  if (
    ![
      "failed-open",
      "wrong-thread",
      "wrong-terminal",
      "darwin-bad-cwd",
    ].includes(mode)
  )
    at(2, output("\x1b[?2004h"));
}

function startAttach(webSocket, request, payload) {
  attachCount += 1;
  capPassed = false;
  rawSetTimeout(() => {
    capPassed = true;
  }, 10_000 / timeScale);
  const terminal = {
    requestId: request.id,
    send: (message) => webSocket.respond(message),
  };
  activeAttach = terminal;
  const snapshot = {
    threadId: mode === "wrong-thread" ? "other-thread" : payload.threadId,
    terminalId: mode === "wrong-terminal" ? "term-2" : payload.terminalId,
    cwd: mode === "darwin-bad-cwd" ? `${payload.cwd}-missing` : payload.cwd,
    status: mode === "failed-open" ? "error" : "running",
    pid: mode === "failed-open" ? null : 4241 + attachCount,
    history: mode === "darwin-history-paste" ? "\x1b[?2004h$ " : "",
    exitCode: null,
    exitSignal: null,
  };
  webSocket.respond({
    _tag: "Chunk",
    requestId: request.id,
    values: [{ type: "snapshot", snapshot }],
  });
  scheduleAttachEvents(terminal, payload, attachCount);
}

function respondAttach(socket, request, payload, exit) {
  if (mode === "darwin-attach-rejected")
    socket.respond({ _tag: "Exit", requestId: request.id, exit });
  else if (mode === "darwin-attach-exit")
    socket.respond({
      _tag: "Exit",
      requestId: request.id,
      exit: { _tag: "Success", value: undefined },
    });
  else startAttach(socket, request, payload);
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
    if (request._tag === "Interrupt") {
      if (activeAttach?.requestId === request.requestId) activeAttach = null;
      return;
    }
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
      ...(tag === "terminal.write" ? { afterCap: capPassed } : {}),
    });
    assert.ok(
      [
        "terminal.open",
        "terminal.attach",
        "terminal.write",
        "terminal.close",
        "terminal.observe",
        "subscribeTerminalMetadata",
      ].includes(tag),
    );
    if (tag === "terminal.attach") {
      respondAttach(this, request, payload, exit);
      return;
    }
    if (tag === "subscribeTerminalMetadata") {
      this.respond({
        _tag: "Chunk",
        requestId: request.id,
        values: [{ type: "snapshot", terminals: readTerminalMetadata() }],
      });
      return;
    }
    if (tag === "terminal.observe") {
      this.respond({
        _tag: "Chunk",
        requestId: request.id,
        values: [observeChunk(payload)],
      });
      return;
    }
    this.respond({ _tag: "Exit", requestId: request.id, exit });
    if (tag === "terminal.write") schedulePostWriteExit(payload, rejected);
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
