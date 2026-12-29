import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";

const BRACKETED_PASTE_ON = "\x1b[?2004h";
const BRACKETED_PASTE_OFF = "\x1b[?2004l";
const QUIET_FALLBACK_MS = 3_000;
const READINESS_CAP_MS = 10_000;
const POST_WRITE_LIVENESS_MS = 500;

const positiveInteger = (value) =>
  /^[1-9]\d*$/.test(value ?? "") && Number.isSafeInteger(Number(value));

const positivePid = (value) =>
  Number.isInteger(value) && value > 0 ? value : null;

function sameCwd(actual, expected) {
  try {
    return realpathSync(actual) === expected;
  } catch {
    return false;
  }
}

const safeId = (value) => /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value ?? "");

function lineEditorReading(text, previous) {
  const on = text.lastIndexOf(BRACKETED_PASTE_ON);
  const off = text.lastIndexOf(BRACKETED_PASTE_OFF);
  return on === off ? previous : on > off;
}

function terminalFailure(terminalId, failure, phase) {
  const details = [
    `terminal ${terminalId}`,
    `status ${failure.status}`,
    `exitCode ${failure.exitCode ?? "null"}`,
    `exitSignal ${failure.exitSignal ?? "null"}`,
  ];
  if (failure.error) details.push(`error ${failure.error}`);
  return `Runner ${phase}: ${details.join(", ")}.`;
}

function runnerCommand(projectKey, args) {
  const noMerge = args.at(-1) === "--no-auto-merge";
  const [selector, number, ...rest] = noMerge ? args.slice(0, -1) : args;
  const valid =
    (selector === "--document" && number === undefined) ||
    (selector === "--issue" && number === undefined && !noMerge) ||
    ((selector === "--issue" || (selector === "--parent" && !noMerge)) &&
      positiveInteger(number) &&
      rest.length === 0);
  if (!valid)
    throw new Error(
      "Use --issue [number], --parent <number>, or --document. --no-auto-merge requires a numbered --issue or --document.",
    );
  return `issue-runner-t3 run --project=${projectKey} ${args.join(" ")}`;
}

function waitFor(socket, event, select, send) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const finish = (fn, value) => {
      clearTimeout(timer);
      controller.abort();
      fn(value);
    };
    const fail = () =>
      finish(
        reject,
        new Error("T3 WebSocket did not acknowledge the request."),
      );
    const timer = setTimeout(fail, 10_000);
    socket.addEventListener("error", fail, options);
    socket.addEventListener("close", fail, options);
    socket.addEventListener(
      event,
      (message) => {
        try {
          const value = select(message);
          if (value !== undefined) finish(resolve, value);
        } catch {
          fail();
        }
      },
      options,
    );
    try {
      send?.();
    } catch {
      fail();
    }
  });
}

// T3 v0.1.11's internal Effect RPC protocol is JSON over an authenticated WebSocket.
async function rpc(socket, id, tag, payload) {
  const exit = await waitFor(
    socket,
    "message",
    (event) => {
      const message = JSON.parse(event.data);
      return message._tag === "Exit" && message.requestId === id
        ? message.exit
        : undefined;
    },
    () =>
      socket.send(
        JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }),
      ),
  );
  if (exit._tag !== "Success") throw new Error(`${tag} was rejected by T3.`);
  return exit.value;
}

async function readSnapshot(socket, tag, payload) {
  const id = randomUUID();
  const snapshot = await waitFor(
    socket,
    "message",
    (event) => {
      const message = JSON.parse(event.data);
      if (message.requestId !== id) return;
      if (message._tag === "Exit") return null;
      if (message._tag === "Chunk")
        return message.values?.find(
          (value) => value?.type === "snapshot" || value?.type === "closed",
        );
    },
    () =>
      socket.send(
        JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }),
      ),
  );
  socket.send(JSON.stringify({ _tag: "Interrupt", requestId: id }));
  if (snapshot?.type !== "snapshot")
    throw new Error(`${tag} did not return a Terminal snapshot.`);
  return snapshot;
}

async function terminalMetadata(socket, identity) {
  const snapshot = await readSnapshot(socket, "subscribeTerminalMetadata", {});
  if (
    !Array.isArray(snapshot.terminals) ||
    !snapshot.terminals.every(
      (terminal) =>
        typeof terminal?.threadId === "string" &&
        terminal.threadId.trim() &&
        typeof terminal.terminalId === "string" &&
        terminal.terminalId.trim(),
    )
  )
    throw new Error("Invalid Terminal metadata.");
  const matches = snapshot.terminals.filter(
    (terminal) =>
      terminal.threadId === identity.threadId &&
      terminal.terminalId === identity.terminalId,
  );
  if (!matches.length) return;
  const [terminal] = matches;
  if (
    matches.length !== 1 ||
    typeof terminal.hasRunningSubprocess !== "boolean"
  )
    throw new Error("Invalid Terminal metadata.");
  return terminal;
}

async function readTerminal(socket, identity) {
  const terminal = await terminalMetadata(socket, identity);
  if (!terminal)
    throw new Error("Terminal not found in this Thread. Exit is unconfirmed.");
  const { snapshot } = await readSnapshot(socket, "terminal.observe", {
    ...identity,
    maxHistoryBytes: 16384,
  });
  if (
    snapshot?.threadId !== identity.threadId ||
    snapshot.terminalId !== identity.terminalId ||
    typeof snapshot.history !== "string"
  )
    throw new Error("Invalid or inconsistent Terminal snapshot.");
  const status =
    typeof snapshot.status === "string"
      ? snapshot.status
      : (terminal.status ?? null);
  const exitCode =
    snapshot.exitCode !== undefined
      ? snapshot.exitCode
      : (terminal.exitCode ?? null);
  const exitSignal =
    snapshot.exitSignal !== undefined
      ? snapshot.exitSignal
      : (terminal.exitSignal ?? null);
  console.log(
    JSON.stringify({
      history: stripVTControlCharacters(snapshot.history),
      status,
      exitCode,
      exitSignal,
      hasRunningSubprocess: terminal.hasRunningSubprocess,
      error: snapshot.error,
    }),
  );
}

function terminalOperation(projectKey, selector) {
  const [action, target] = selector;
  if (action === "--read") {
    if (selector.length !== 2 || !safeId(target))
      throw new Error("Supply the exact Terminal ID.");
    return { action, terminalId: target };
  }
  return {
    command: runnerCommand(projectKey, selector),
    terminalId: `issue-runner-${randomUUID()}`,
  };
}

function applyAttachValue(state, value, identity, cwd) {
  if (!value || typeof value !== "object") return;
  if (value.type === "snapshot") {
    const snapshot = value.snapshot;
    if (
      snapshot?.threadId !== identity.threadId ||
      snapshot.terminalId !== identity.terminalId ||
      typeof snapshot.cwd !== "string" ||
      !sameCwd(snapshot.cwd, cwd)
    ) {
      state.fatal = "T3 did not open the expected terminal.";
      return "fatal";
    }
    state.snapshot = snapshot;
    state.pid = positivePid(snapshot.pid);
    if (snapshot.status !== "running") {
      if (snapshot.status === "exited" || snapshot.status === "error") {
        state.failure = {
          status: snapshot.status,
          exitCode: snapshot.exitCode ?? null,
          exitSignal: snapshot.exitSignal ?? null,
          ...(snapshot.error ? { error: snapshot.error } : {}),
        };
        return "failure";
      }
      state.fatal = "T3 did not open the expected terminal.";
      return "fatal";
    }
    if (typeof snapshot.history === "string") {
      state.reading = lineEditorReading(snapshot.history, false);
      state.carry = snapshot.history.slice(-(BRACKETED_PASTE_ON.length - 1));
    }
    return "snapshot";
  }
  if (value.type === "output") {
    if (typeof value.data !== "string") return;
    const text = state.carry + value.data;
    state.carry = text.slice(-(BRACKETED_PASTE_ON.length - 1));
    state.reading = lineEditorReading(text, state.reading);
    return "output";
  }
  if (value.type === "activity") {
    if (typeof value.hasRunningSubprocess !== "boolean") return;
    state.busy = value.hasRunningSubprocess;
    return "activity";
  }
  if (value.type === "exited") {
    state.failure ??= {
      status: "exited",
      exitCode: value.exitCode ?? null,
      exitSignal: value.exitSignal ?? null,
    };
    return "failure";
  }
  if (value.type === "closed") {
    state.failure ??= {
      status: "closed",
      exitCode: null,
      exitSignal: null,
    };
    return "failure";
  }
  if (value.type === "error") {
    state.failure ??= {
      status: "error",
      exitCode: null,
      exitSignal: null,
      ...(value.message ? { error: value.message } : {}),
    };
    return "failure";
  }
}

function createTerminalAttach(socket, identity, cwd) {
  const requestId = randomUUID();
  const state = {
    snapshot: null,
    pid: null,
    reading: false,
    carry: "",
    busy: false,
    failure: null,
    fatal: null,
    ended: false,
  };
  const listeners = new Set();
  const emit = (kind) => {
    for (const listener of [...listeners]) listener(kind);
  };
  const apply = (value) => applyAttachValue(state, value, identity, cwd);
  const abort = new AbortController();
  const listenerOptions = { signal: abort.signal };
  socket.addEventListener(
    "message",
    (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        state.fatal ??= "T3 sent an invalid Terminal event.";
        emit("fatal");
        return;
      }
      if (message?.requestId !== requestId) return;
      const kinds = new Set();
      if (message._tag === "Chunk") {
        if (!Array.isArray(message.values)) {
          state.fatal ??= "T3 sent an invalid Terminal event.";
          kinds.add("fatal");
        } else {
          for (const value of message.values) {
            let kind;
            try {
              kind = apply(value);
            } catch {
              state.fatal ??= "T3 sent an invalid Terminal event.";
              kind = "fatal";
            }
            if (kind) kinds.add(kind);
          }
        }
      } else if (message._tag === "Exit" && !state.ended) {
        state.ended = true;
        if (!state.failure && !state.fatal) {
          if (!state.snapshot || message.exit?._tag !== "Success") {
            state.fatal =
              message.exit?._tag === "Failure"
                ? "T3 rejected terminal attach."
                : "T3 did not acknowledge terminal attach.";
            kinds.add("fatal");
          } else {
            state.failure = {
              status: "closed",
              exitCode: null,
              exitSignal: null,
            };
            kinds.add("failure");
          }
        }
      }
      for (const kind of kinds) emit(kind);
    },
    listenerOptions,
  );
  const disconnected = () => {
    if (state.ended) return;
    state.ended = true;
    if (!state.failure && !state.fatal)
      state.fatal = "T3 WebSocket closed during terminal launch.";
    emit("fatal");
  };
  socket.addEventListener("error", disconnected, listenerOptions);
  socket.addEventListener("close", disconnected, listenerOptions);
  let interrupted = false;
  try {
    socket.send(
      JSON.stringify({
        _tag: "Request",
        id: requestId,
        tag: "terminal.attach",
        payload: {
          ...identity,
          cwd,
          stopOnSettle: false,
          maxHistoryBytes: 16384,
        },
        headers: [],
      }),
    );
  } catch {
    state.fatal = "T3 did not acknowledge terminal attach.";
    state.ended = true;
  }
  return {
    state,
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    interrupt() {
      if (interrupted) return;
      interrupted = true;
      try {
        socket.send(JSON.stringify({ _tag: "Interrupt", requestId }));
      } catch {
        // The socket may already be closed; keep the original outcome.
      }
    },
    dispose() {
      abort.abort();
      listeners.clear();
    },
  };
}

function waitForSnapshot(attach) {
  const { state } = attach;
  if (state.snapshot || state.failure || state.fatal || state.ended)
    return Promise.resolve();
  return new Promise((resolve) => {
    let timer;
    const finish = () => {
      clearTimeout(timer);
      off();
      resolve();
    };
    const off = attach.onEvent((kind) => {
      if (kind === "snapshot" || kind === "failure" || kind === "fatal")
        finish();
    });
    timer = setTimeout(() => {
      if (!state.snapshot && !state.failure && !state.fatal) {
        state.fatal = "T3 did not acknowledge terminal attach.";
        state.ended = true;
      }
      finish();
    }, 10_000);
  });
}

function waitForReadiness(attach) {
  const { state } = attach;
  if (state.failure || state.fatal || state.reading) return Promise.resolve();
  return new Promise((resolve) => {
    let quietTimer;
    let capTimer;
    const finish = () => {
      clearTimeout(quietTimer);
      clearTimeout(capTimer);
      off();
      resolve();
    };
    const armQuiet = () => {
      clearTimeout(quietTimer);
      quietTimer = setTimeout(() => {
        if (!state.failure && !state.fatal && !state.reading && !state.busy)
          finish();
      }, QUIET_FALLBACK_MS);
    };
    const off = attach.onEvent((kind) => {
      if (kind === "failure" || kind === "fatal") return finish();
      if (state.failure || state.fatal || state.reading) return finish();
      if (kind === "output" || kind === "activity") armQuiet();
    });
    armQuiet();
    capTimer = setTimeout(finish, READINESS_CAP_MS);
  });
}

function waitForPostWriteExit(attach) {
  const { state } = attach;
  if (state.failure) return Promise.resolve(state.failure);
  if (state.fatal)
    return Promise.resolve({
      status: "error",
      exitCode: null,
      exitSignal: null,
      error: state.fatal,
    });
  return new Promise((resolve) => {
    let timer;
    const finish = (failure) => {
      clearTimeout(timer);
      off();
      resolve(failure);
    };
    const off = attach.onEvent((kind) => {
      if (state.failure) return finish(state.failure);
      if (kind === "fatal")
        finish({
          status: "error",
          exitCode: null,
          exitSignal: null,
          error: state.fatal,
        });
    });
    timer = setTimeout(() => finish(null), POST_WRITE_LIVENESS_MS);
  });
}

async function closeFailedTerminal(socket, identity) {
  try {
    await rpc(socket, randomUUID(), "terminal.close", {
      threadId: identity.threadId,
      terminalId: identity.terminalId,
      deleteHistory: true,
    });
  } catch {
    // Best-effort cleanup before the single retry.
  }
}

async function writeCommand(socket, identity, command, pid) {
  const payload = { ...identity, data: `${command}\r` };
  if (pid) payload.expectedPid = pid;
  try {
    await rpc(socket, randomUUID(), "terminal.write", payload);
  } catch {
    throw new Error(
      `Runner command was not acknowledged. Inspect the terminal before retrying (${identity.terminalId}).`,
    );
  }
}

// macOS can delay the shell behind Gatekeeper's scan of node-pty's spawn-helper.
async function launchDarwin(socket, identity, { command, cwd }) {
  let terminalId = identity.terminalId;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const current = { threadId: identity.threadId, terminalId };
    const attach = createTerminalAttach(socket, current, cwd);
    try {
      await waitForSnapshot(attach);
      if (!attach.state.failure && !attach.state.fatal)
        await waitForReadiness(attach);
      if (attach.state.fatal) throw new Error(attach.state.fatal);
      if (attach.state.failure) {
        const failure = attach.state.failure;
        if (attempt === 1) {
          attach.interrupt();
          await closeFailedTerminal(socket, current);
          terminalId = `issue-runner-${randomUUID()}`;
          continue;
        }
        throw new Error(terminalFailure(terminalId, failure, "did not start"));
      }
      await writeCommand(socket, current, command, attach.state.pid);
      const stopped = await waitForPostWriteExit(attach);
      if (stopped)
        throw new Error(
          terminalFailure(
            terminalId,
            stopped,
            "stopped after the command was sent; inspect the terminal before retrying",
          ),
        );
      console.log(`Runner command sent to T3 terminal ${terminalId}.`);
      return;
    } finally {
      attach.interrupt();
      attach.dispose();
    }
  }
}

async function operateTerminal(socket, identity, { action, command, cwd }) {
  const { threadId, terminalId } = identity;
  if (action === "--read") return readTerminal(socket, identity);
  if (process.platform === "darwin") {
    await launchDarwin(socket, identity, { command, cwd });
    return;
  }
  const opened = await rpc(socket, "1", "terminal.open", {
    threadId,
    terminalId,
    cwd,
    stopOnSettle: false,
  });
  if (
    opened?.threadId !== threadId ||
    opened.terminalId !== terminalId ||
    opened.status !== "running" ||
    realpathSync(opened.cwd) !== cwd
  ) {
    throw new Error("T3 did not open the expected terminal.");
  }
  try {
    await rpc(socket, "2", "terminal.write", {
      ...identity,
      data: `${command}\r`,
    });
  } catch {
    throw new Error(
      `Runner command was not acknowledged. Inspect the terminal before retrying (${terminalId}).`,
    );
  }
  console.log(`Runner command sent to T3 terminal ${terminalId}.`);
}

async function main() {
  const [threadId, launchDirectory, projectKey, ...selector] =
    process.argv.slice(2);
  if (!safeId(threadId) || !launchDirectory || !isAbsolute(launchDirectory)) {
    throw new Error(
      "Usage: launch-terminal.mjs <threadId> <launchDirectory> <projectKey> <selector | --read terminalId>",
    );
  }
  if (
    !/^[A-Za-z0-9._-]+$/.test(projectKey ?? "") ||
    [".", ".."].includes(projectKey)
  )
    throw new Error("Invalid Project key.");
  const { action, command, terminalId } = terminalOperation(
    projectKey,
    selector,
  );
  const identity = { threadId, terminalId };
  const cwd = command && realpathSync(launchDirectory);
  if (cwd && !statSync(join(cwd, projectKey, "config.yaml")).isFile())
    throw new Error("Project config.yaml is missing.");

  const baseDir = resolve(process.env.T3CODE_HOME || join(homedir(), ".t3"));
  let origin;
  try {
    const runtime = JSON.parse(
      readFileSync(join(baseDir, "userdata", "server-runtime.json"), "utf8"),
    );
    origin = new URL(runtime.origin);
    if (origin.hostname === "0.0.0.0") origin.hostname = "127.0.0.1";
    if (origin.hostname === "[::]") origin.hostname = "[::1]";
    if (
      !["http:", "https:"].includes(origin.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname) ||
      origin.username ||
      origin.password
    )
      throw new Error();
  } catch {
    throw new Error(
      "Cannot locate the local T3 Server. Check T3CODE_HOME and that T3 is running.",
    );
  }

  const t3 = (args) =>
    execFileSync("t3", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
      cwd: baseDir,
      env: { ...process.env, T3CODE_HOME: baseDir },
      shell: process.platform === "win32",
    });
  try {
    t3(["thread", "show", threadId, "--json", "--messages", "0"]);
  } catch {
    throw new Error("Cannot find the current thread on the local T3 Server.");
  }
  let token;
  try {
    token = t3([
      "auth",
      "session",
      "issue",
      "--scope",
      action === "--read" ? "terminal:read" : "terminal:operate",
      "--ttl",
      "5m",
      "--token-only",
    ]).trim();
  } catch {
    throw new Error("T3 could not issue a terminal session.");
  }
  if (!token) throw new Error("T3 did not issue a terminal session.");

  let ticket;
  try {
    const response = await fetch(
      new URL("/api/auth/websocket-ticket/rpc", origin),
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "x-t3-orchestration-protocol": "2",
        },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) throw new Error();
    ({ ticket } = await response.json());
    if (typeof ticket !== "string" || !ticket) throw new Error();
  } catch {
    throw new Error("T3 rejected terminal authorization.");
  }

  const url = new URL("/ws", origin);
  url.protocol = origin.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("orchestrationProtocol", "2");
  url.searchParams.set("wsTicket", ticket);
  let socket;
  try {
    socket = new WebSocket(url);
  } catch {
    throw new Error("Cannot connect to the T3 WebSocket.");
  }
  try {
    await waitFor(socket, "open", () => true);
    await operateTerminal(socket, identity, { action, command, cwd });
  } finally {
    socket.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
