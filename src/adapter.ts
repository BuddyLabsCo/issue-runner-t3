import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { isDeepStrictEqual, parseArgs, promisify } from "node:util";
import {
  adapterContractVersion,
  type AgentMessage,
  type CoreNotification,
  type PlatformAdapterConfig,
  type PlatformAdapter,
  type SessionOptions,
  type ResumeSessionOptions,
  type SessionHandle,
} from "issue-runner-core/adapter";
import {
  callMcp,
  checkAuthorization,
  sendNotification,
} from "./authorization.js";
import { normalizeEndpoint } from "./credentials.js";

export const contractVersion = adapterContractVersion;

const startUsage =
  "Expected t3 start --provider <instance-id> --model <model> [--option <id>=<value>].";
const busyThreadMessage =
  "Saved T3 thread is busy or its idle state is unconfirmed. Finish or stop the turn in T3.";
class ThreadNotFoundError extends Error {}

function nativeId(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && !/[\s\p{Cc}]/u.test(value)
  );
}

function acknowledgedSequence(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function startSelection(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      provider: { type: "string" },
      model: { type: "string" },
      option: { type: "string", multiple: true },
    },
  });
  if (!values.provider || !values.model) throw new Error(startUsage);
  const options = (values.option ?? []).map((option) => {
    const separator = option.indexOf("=");
    if (separator <= 0 || separator === option.length - 1)
      throw new Error(startUsage);
    return {
      id: option.slice(0, separator),
      value: option.slice(separator + 1),
    };
  });
  if (new Set(options.map(({ id }) => id)).size !== options.length)
    throw new Error(startUsage);
  return {
    instanceId: values.provider,
    model: values.model,
    ...(options.length ? { options } : {}),
  };
}

function matchesModelSelection(
  received: unknown,
  expected: ReturnType<typeof startSelection>,
) {
  if (
    !received ||
    typeof received !== "object" ||
    !("instanceId" in received) ||
    received.instanceId !== expected.instanceId ||
    !("model" in received) ||
    received.model !== expected.model
  )
    return false;
  const options = "options" in received ? received.options : undefined;
  const requested = expected.options ?? [];
  if (matchesModelOptions(options, requested)) return true;
  if (
    !requested.some(({ id, value }) => id === "effort" && value === "ultracode")
  )
    return false;

  // T3 migrates legacy ultracode effort to xhigh and a separate boolean toggle
  // when the provider offers that toggle. All other requested options must match.
  const normalized: Array<{ id: string; value: string | boolean }> =
    requested.map(({ id, value }) => ({
      id,
      value: id === "effort" ? "xhigh" : value,
    }));
  if (!requested.some(({ id }) => id === "ultracode"))
    normalized.push({ id: "ultracode", value: true });
  return matchesModelOptions(options, normalized);
}

function matchesModelOptions(
  options: unknown,
  requested: ReadonlyArray<{ id: string; value: string | boolean }>,
) {
  // T3's wire contract permits both the selection array and a legacy option map.
  if (options == null) return requested.length === 0;
  if (Array.isArray(options))
    return (
      options.length === requested.length &&
      requested.every(({ id, value }) =>
        options.some((option) => option?.id === id && option?.value === value),
      )
    );
  return (
    typeof options === "object" &&
    Object.keys(options).length === requested.length &&
    requested.every(
      ({ id, value }) =>
        Object.hasOwn(options, id) &&
        (options as Record<string, unknown>)[id] === value,
    )
  );
}

function isRunStatus(status: unknown) {
  return (
    typeof status === "string" &&
    [
      "preparing",
      "queued",
      "starting",
      "running",
      "waiting",
      "completed",
      "interrupted",
      "failed",
      "cancelled",
      "rolled_back",
    ].includes(status)
  );
}

function hasInactiveRunStatus(thread: Record<string, unknown>) {
  return (
    thread.activeRunId === null &&
    typeof thread.status === "string" &&
    [
      "idle",
      "completed",
      "failed",
      "cancelled",
      "interrupted",
      "rolled_back",
    ].includes(thread.status)
  );
}

async function sameWorktree(saved: string, cwd: string) {
  if (!isAbsolute(saved)) return false;
  try {
    return relative(await realpath(saved), await realpath(cwd)) === "";
  } catch {
    return false;
  }
}

async function call(
  endpoint: string,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const result = await callMcp(endpoint, name, args, signal);
  if ("code" in result) {
    if (result.code === "thread_not_found")
      throw new ThreadNotFoundError("T3 thread not found.");
    throw new Error(`${name}: ${result.message}`);
  }
  return result;
}

async function readThread(
  endpoint: string,
  threadId: string,
  projectId?: string,
  signal?: AbortSignal,
) {
  const { thread } = await call(
    endpoint,
    "t3_thread_read",
    { threadId },
    signal,
  );
  if (
    !thread ||
    typeof thread !== "object" ||
    !("threadId" in thread) ||
    thread.threadId !== threadId ||
    !("projectId" in thread) ||
    !nativeId(thread.projectId)
  ) {
    throw new Error("T3 returned an invalid thread identity.");
  }
  if (projectId !== undefined && thread.projectId !== projectId)
    throw new Error("Saved T3 thread belongs to another project.");
  return thread as Record<string, unknown> & { projectId: string };
}

async function verifyWorktree(thread: Record<string, unknown>, cwd: string) {
  if (
    typeof thread.worktreePath !== "string" ||
    !(await sameWorktree(thread.worktreePath, cwd))
  ) {
    throw new Error("T3 thread Worktree does not resolve to the Core cwd.");
  }
}

async function readResumeCandidate(
  endpoint: string,
  threadId: string,
  projectId: string,
  cwd: string,
) {
  const thread = await readThread(endpoint, threadId, projectId);
  await verifyWorktree(thread, cwd);
  if (!hasInactiveRunStatus(thread)) throw new Error(busyThreadMessage);
  return thread;
}

async function assertEmptyQueue(
  endpoint: string,
  threadId: string,
  message: string,
) {
  const queue = await call(endpoint, "t3_queue", {
    threadId,
    action: "list",
    limit: 1,
  });
  if (
    !Array.isArray(queue.items) ||
    queue.items.length ||
    queue.nextCursor !== null
  )
    throw new Error(message);
}

async function resumeThread(
  endpoint: string,
  projectId: string,
  args: string[],
  options: ResumeSessionOptions,
) {
  const [threadId] = args;
  if (threadId !== options.nativeSessionReference || args.length !== 1)
    throw new Error("Expected t3 resume <sessionref>.");
  await readResumeCandidate(endpoint, threadId, projectId, options.cwd);
  // A held queued turn can be older than the latest (terminal) run.
  await assertEmptyQueue(endpoint, threadId, busyThreadMessage);
  // An empty queue may mean a held turn started since the first read.
  const thread = await readResumeCandidate(
    endpoint,
    threadId,
    projectId,
    options.cwd,
  );
  if (
    typeof thread.archived !== "boolean" ||
    typeof thread.title !== "string"
  ) {
    throw new Error(
      "T3 did not return the saved thread title and archival state.",
    );
  }
  if (thread.archived) {
    options.signal.throwIfAborted();
    const receipt = await call(
      endpoint,
      "t3_thread_organize",
      {
        threadId,
        action: "unarchive",
      },
      options.signal,
    );
    if (!acknowledgedSequence(receipt.sequence))
      throw new Error("T3 did not acknowledge thread unarchive.");
  }
  if (thread.title !== options.label) {
    options.signal.throwIfAborted();
    const receipt = await call(
      endpoint,
      "t3_thread_update",
      {
        threadId,
        action: "rename",
        title: options.label,
      },
      options.signal,
    );
    if (
      !acknowledgedSequence(receipt.sequence) ||
      receipt.title !== options.label
    )
      throw new Error("T3 did not acknowledge thread rename.");
  }
  return threadId;
}

async function archiveThread(
  endpoint: string,
  threadId: string,
  projectId: string,
  cwd: string,
) {
  const busy =
    "Cannot archive a T3 thread that is busy or its idle state is unconfirmed.";
  async function readArchivedOrRequireIdle() {
    const thread = await readThread(endpoint, threadId, projectId);
    if (typeof thread.archived !== "boolean")
      throw new Error("T3 did not return the thread archival state.");
    if (!thread.archived) {
      await verifyWorktree(thread, cwd);
      if (
        !hasInactiveRunStatus(thread) ||
        thread.pendingRequestCount !== 0 ||
        (thread.blockedOnThreadWait != null &&
          thread.blockedOnThreadWait !== false) ||
        (thread.pendingBackgroundTasks != null &&
          (!Array.isArray(thread.pendingBackgroundTasks) ||
            thread.pendingBackgroundTasks.length > 0))
      )
        throw new Error(busy);
    }
    return thread.archived;
  }
  try {
    if (await readArchivedOrRequireIdle()) return;
    await assertEmptyQueue(endpoint, threadId, busy);
    // A held turn may have started while the queue was being read.
    if (await readArchivedOrRequireIdle()) return;
    const receipt = await call(endpoint, "t3_thread_organize", {
      threadId,
      action: "archive",
    });
    if (!acknowledgedSequence(receipt.sequence))
      throw new Error("T3 did not acknowledge thread archival.");
  } catch (error) {
    if (error instanceof ThreadNotFoundError) return;
    throw error;
  }
}

interface OwnedSession {
  threadId: string;
  cwd: string;
  signal: AbortSignal;
  messages: Map<
    string,
    { nativeMessageId: string; nativeRunId: string } | null
  >;
}

async function readProjectRoot(endpoint: string, projectId: string) {
  const project = await call(endpoint, "t3_project_read", { projectId });
  if (
    project.id !== projectId ||
    typeof project.workspaceRoot !== "string" ||
    !isAbsolute(project.workspaceRoot)
  )
    throw new Error("T3 returned an invalid containing Project.");
  const projectRoot = await realpath(project.workspaceRoot);
  if (!(await stat(projectRoot)).isDirectory())
    throw new Error("T3 Project workspace root is not a directory.");
  const { stdout } = await promisify(execFile)(
    "git",
    ["rev-parse", "--show-toplevel"],
    { cwd: projectRoot },
  );
  if (!(await sameWorktree(stdout.trim(), projectRoot)))
    throw new Error("Project root is not the checkout root.");
  return projectRoot;
}

async function validateWorktree(
  endpoint: string,
  projectRoot: string,
  options: SessionOptions,
) {
  options.signal.throwIfAborted();
  if (!isAbsolute(options.cwd))
    throw new Error("T3 requires an absolute Worktree.");
  const cwd = await realpath(options.cwd);
  if (!(await stat(cwd)).isDirectory())
    throw new Error("T3 requires an existing Worktree directory.");
  const { stdout } = await promisify(execFile)(
    "git",
    ["worktree", "list", "--porcelain", "-z"],
    { cwd: projectRoot, signal: options.signal },
  );
  const worktrees = stdout
    .split("\0")
    .filter((line) => line.startsWith("worktree "));
  if (
    !(
      await Promise.all(
        worktrees.map((line) => sameWorktree(line.slice(9), cwd)),
      )
    ).some(Boolean)
  )
    throw new Error("Core Worktree does not belong to the T3 Project.");
  await checkAuthorization(endpoint);
  options.signal.throwIfAborted();
  return cwd;
}

async function launchWorker(
  endpoint: string,
  projectId: string,
  launcherId: string,
  cwd: string,
  options: SessionOptions,
) {
  const [tool, action, ...args] = options.command.trim().split(/\s+/);
  if (tool !== "t3" || action !== "start") throw new Error(startUsage);
  const modelSelection = startSelection(args);
  const clientRequestId = randomUUID();
  let identity = "";
  try {
    const result = await call(
      endpoint,
      "t3_thread_launch",
      {
        projectId,
        title: options.label,
        modelSelection,
        workspaceStrategy: { type: "existing_worktree", worktreePath: cwd },
        clientRequestId,
      },
      options.signal,
    );
    if (typeof result.threadId === "string" && result.threadId.trim())
      identity = ` (unverified threadId: ${JSON.stringify(result.threadId)})`;
    if (
      !nativeId(result.threadId) ||
      result.threadId === launcherId ||
      result.projectId !== projectId ||
      result.runId !== null ||
      result.status !== null ||
      !matchesModelSelection(result.modelSelection, modelSelection)
    )
      throw new Error("T3 did not acknowledge an idle Worker Thread launch.");
    const thread = await readThread(
      endpoint,
      result.threadId,
      projectId,
      options.signal,
    );
    await verifyWorktree(thread, cwd);
    if (
      thread.parentThreadId !== null ||
      thread.archived !== false ||
      thread.activeRunId !== null ||
      thread.status !== "idle" ||
      thread.title !== options.label ||
      thread.providerInstanceId !== modelSelection.instanceId ||
      thread.model !== modelSelection.model
    )
      throw new Error(
        "T3 did not verify the launched idle top-level Worker Thread.",
      );
    options.signal.throwIfAborted();
    return result.threadId;
  } catch (error) {
    throw new Error(
      `Worker launch ${clientRequestId} at ${endpoint} in Project ${projectId} at ${cwd}${identity}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function isQueuedReceipt(
  receipt: Record<string, unknown>,
  threadId: string,
): receipt is Record<string, unknown> & { messageId: string; runId: string } {
  return (
    receipt.threadId === threadId &&
    nativeId(receipt.messageId) &&
    nativeId(receipt.runId) &&
    isRunStatus(receipt.status) &&
    (receipt.delivery === "started" || receipt.delivery === "queued")
  );
}

async function sendWorkerMessage(
  endpoint: string,
  projectId: string,
  session: OwnedSession,
  message: AgentMessage,
) {
  const { threadId, cwd, signal, messages } = session;
  signal.throwIfAborted();
  if (messages.has(message.messageId))
    throw new Error(
      `Core message ${message.messageId} already submitted to T3 thread ${threadId} (${messages.get(message.messageId) ? "acknowledged" : "uncertain"}); do not replay.`,
    );
  // Reserve the Core ID before sending; an uncertain receipt is not permission to replay.
  messages.set(message.messageId, null);
  try {
    const thread = await readThread(endpoint, threadId, projectId, signal);
    await verifyWorktree(thread, cwd);
    if (thread.archived !== false)
      throw new Error(
        "T3 Worker Thread is archived or its archival state is unconfirmed.",
      );
    signal.throwIfAborted();
    const receipt = await call(
      endpoint,
      "t3_thread_send",
      {
        threadId,
        message: message.text,
        mode: "queue",
        clientRequestId: message.messageId,
      },
      signal,
    );
    if (!isQueuedReceipt(receipt, threadId))
      throw new Error("T3 did not acknowledge queued message delivery.");
    messages.set(message.messageId, {
      nativeMessageId: receipt.messageId,
      nativeRunId: receipt.runId,
    });
  } catch (error) {
    throw new Error(
      `Core message ${message.messageId} to T3 thread ${threadId} at ${endpoint} in Project ${projectId} at ${cwd}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

async function createCoreNotificationHandler(
  endpoint: string,
  launcherId: string,
) {
  const wakeTemplate = await readFile(
    new URL(
      "../skills/issue-runner-t3/references/supervisor-wake.md",
      import.meta.url,
    ),
    "utf8",
  );
  let runId: string | undefined;
  const notifications: CoreNotification[] = [];
  return async (notification: CoreNotification) => {
    runId ??= notification.runId;
    if (notification.runId !== runId) {
      console.error(
        `Ignoring Core notification for another Run: ${notification.runId}.`,
      );
      return;
    }
    if (
      notifications.some((seen) =>
        notification.type === "pause" && seen.type === "pause"
          ? notification.pause.pauseId === seen.pause.pauseId
          : isDeepStrictEqual(seen, notification),
      )
    )
      return;
    notifications.push(structuredClone(notification));
    if (
      notification.type === "process" &&
      notification.event === "batch_completed"
    ) {
      console.log(`Core batch completed: ${JSON.stringify(notification)}`);
      return;
    }
    const clientRequestId = randomUUID();
    try {
      const receipt = await sendNotification(endpoint, {
        threadId: launcherId,
        mode: "queue",
        clientRequestId,
        message: wakeTemplate.replace("{{notification}}", () =>
          JSON.stringify(notification, null, 2),
        ),
      });
      if ("code" in receipt)
        throw new Error(`t3_thread_send: ${receipt.message}`);
      if (!isQueuedReceipt(receipt, launcherId))
        throw new Error("T3 did not acknowledge queued Supervisor wake.");
    } catch (error) {
      console.error(
        `Supervisor wake ${clientRequestId} to T3 Thread ${launcherId} for Core Run ${runId} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
}

export async function createPlatformAdapter(
  config: PlatformAdapterConfig,
): Promise<PlatformAdapter> {
  const launcherId = process.env.T3CODE_THREAD_ID;
  if (!nativeId(launcherId))
    throw new Error(
      "Start issue-runner-t3 from a T3 Code integrated terminal.",
    );
  const endpoint = normalizeEndpoint(config.mcpUrl);
  await checkAuthorization(endpoint);
  const launcher = await readThread(endpoint, launcherId);
  const projectId = launcher.projectId;
  const projectRoot = await readProjectRoot(endpoint, projectId);
  const onCoreNotification = await createCoreNotificationHandler(
    endpoint,
    launcherId,
  );
  const sessions = new Map<SessionHandle, OwnedSession>();
  const closed = new WeakSet<SessionHandle>();
  function owned(handle: SessionHandle) {
    const session = sessions.get(handle);
    if (!session) throw new Error("Unknown T3 session handle.");
    return session;
  }
  function bind(threadId: string, cwd: string, signal: AbortSignal) {
    if ([...sessions.values()].some((session) => session.threadId === threadId))
      throw new Error(
        `T3 Thread ${threadId} at ${endpoint} in Project ${projectId} at ${cwd} already belongs to a live Agent Session.`,
      );
    const handle = {};
    sessions.set(handle, { threadId, cwd, signal, messages: new Map() });
    return { handle, nativeSessionReference: threadId };
  }
  return {
    onCoreNotification,
    async startSession(options) {
      const cwd = await validateWorktree(endpoint, projectRoot, options);
      const threadId = await launchWorker(
        endpoint,
        projectId,
        launcherId,
        cwd,
        options,
      );
      return bind(threadId, cwd, options.signal);
    },
    async resumeSession(options) {
      if (options.nativeSessionReference === launcherId)
        throw new Error("Cannot resume the containing T3 Thread as a Worker.");
      const cwd = await validateWorktree(endpoint, projectRoot, options);
      const [tool, action, ...args] = options.command.trim().split(/\s+/);
      if (tool !== "t3" || action !== "resume")
        throw new Error("Expected t3 resume <sessionref>.");
      const threadId = await resumeThread(endpoint, projectId, args, options);
      return bind(threadId, cwd, options.signal);
    },
    async sendMessage(handle, message) {
      await sendWorkerMessage(endpoint, projectId, owned(handle), message);
    },
    async closeSession(handle) {
      if (closed.has(handle)) return;
      const { threadId, cwd } = owned(handle);
      try {
        await archiveThread(endpoint, threadId, projectId, cwd);
      } catch (error) {
        throw new Error(
          `${error instanceof Error ? error.message : String(error)} Retained T3 thread ${threadId} at ${endpoint} in Project ${projectId} at ${cwd}.`,
          { cause: error },
        );
      }
      sessions.delete(handle);
      closed.add(handle);
    },
    async dispose() {
      sessions.clear();
    },
  };
}
