import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { parseArgs } from "node:util";
import {
  adapterContractVersion,
  type PlatformAdapterConfig,
  type PlatformAdapter,
  type SessionOptions,
  type ResumeSessionOptions,
  type SessionHandle,
} from "issue-runner-core/adapter";
import { callMcp, checkAuthorization } from "./authorization.js";
import { normalizeEndpoint } from "./credentials.js";

export const contractVersion = adapterContractVersion;

const startUsage =
  "Expected t3 start --provider <instance-id> --model <model> [--option <id>=<value>].";
const busyThreadMessage =
  "Saved T3 thread is busy or its idle state is unconfirmed. After exiting, finish or stop the turn in T3, then rerun the same command.";
class ThreadNotFoundError extends Error {}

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
  return {
    instanceId: values.provider,
    model: values.model,
    ...(options.length ? { options } : {}),
  };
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
) {
  const { thread } = await call(endpoint, "t3_thread_read", { threadId });
  if (
    !thread ||
    typeof thread !== "object" ||
    !("threadId" in thread) ||
    thread.threadId !== threadId ||
    !("projectId" in thread) ||
    typeof thread.projectId !== "string" ||
    !thread.projectId.trim()
  ) {
    throw new Error("T3 returned an invalid thread identity.");
  }
  if (projectId !== undefined && thread.projectId !== projectId)
    throw new Error("Saved T3 thread belongs to another project.");
  return thread as Record<string, unknown> & { projectId: string };
}

async function readResumeCandidate(
  endpoint: string,
  threadId: string,
  projectId: string,
  cwd: string,
) {
  const thread = await readThread(endpoint, threadId, projectId);
  if (
    typeof thread.worktreePath !== "string" ||
    !(await sameWorktree(thread.worktreePath, cwd))
  ) {
    throw new Error(
      "Saved T3 thread Worktree does not resolve to the Core cwd.",
    );
  }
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
    if (typeof receipt.sequence !== "number")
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
    if (typeof receipt.sequence !== "number" || receipt.title !== options.label)
      throw new Error("T3 did not acknowledge thread rename.");
  }
  return threadId;
}

async function archiveThread(
  endpoint: string,
  threadId: string,
  projectId: string,
) {
  const busy =
    "Cannot archive a T3 thread that is busy or its idle state is unconfirmed. Finish or stop the work in T3 before retrying.";
  async function readArchivedOrRequireIdle() {
    const thread = await readThread(endpoint, threadId, projectId);
    if (typeof thread.archived !== "boolean")
      throw new Error("T3 did not return the thread archival state.");
    if (!thread.archived && !hasInactiveRunStatus(thread))
      throw new Error(busy);
    return thread.archived;
  }
  try {
    if (await readArchivedOrRequireIdle()) return;
    await assertEmptyQueue(endpoint, threadId, busy);
    // A held turn may have started while the queue was being read.
    if (await readArchivedOrRequireIdle()) return;
  } catch (error) {
    if (error instanceof ThreadNotFoundError) return;
    throw error;
  }
  const receipt = await call(endpoint, "t3_thread_organize", {
    threadId,
    action: "archive",
  });
  if (typeof receipt.sequence !== "number")
    throw new Error("T3 did not acknowledge thread archival.");
}

export async function createPlatformAdapter(
  config: PlatformAdapterConfig,
): Promise<PlatformAdapter> {
  const launcherId = process.env.T3CODE_THREAD_ID;
  if (!launcherId?.trim())
    throw new Error(
      "Start issue-runner-t3 from a T3 Code integrated terminal.",
    );
  const endpoint = normalizeEndpoint(config.mcpUrl);
  await checkAuthorization(endpoint);
  const launcher = await readThread(endpoint, launcherId);
  const projectId = launcher.projectId;
  const sessions = new Map<
    SessionHandle,
    { threadId: string; signal: AbortSignal }
  >();
  const closed = new WeakSet<SessionHandle>();
  function owned(handle: SessionHandle) {
    const session = sessions.get(handle);
    if (!session) throw new Error("Unknown T3 session handle.");
    return session;
  }
  async function validate(options: SessionOptions) {
    options.signal.throwIfAborted();
    if (!isAbsolute(options.cwd))
      throw new Error("T3 requires an absolute Worktree.");
    const cwd = await realpath(options.cwd);
    await checkAuthorization(endpoint);
    options.signal.throwIfAborted();
    return cwd;
  }
  function bind(threadId: string, signal: AbortSignal) {
    const handle = {};
    sessions.set(handle, { threadId, signal });
    return { handle, nativeSessionReference: threadId };
  }
  return {
    async startSession(options) {
      const cwd = await validate(options);
      const [tool, action, ...args] = options.command.trim().split(/\s+/);
      if (tool !== "t3" || action !== "start") throw new Error(startUsage);
      const result = await callMcp(
        endpoint,
        "t3_thread_launch",
        {
          projectId,
          title: options.label,
          modelSelection: startSelection(args),
          workspaceStrategy: { type: "existing_worktree", worktreePath: cwd },
          clientRequestId: randomUUID(),
        },
        options.signal,
      );
      if ("code" in result)
        throw new Error(`t3_thread_launch: ${result.message}`);
      if (
        typeof result.threadId !== "string" ||
        !result.threadId.trim() ||
        result.threadId === launcherId ||
        result.projectId !== projectId ||
        result.runId !== null
      ) {
        const identity =
          typeof result.threadId === "string" && result.threadId.trim()
            ? ` (unverified threadId: ${JSON.stringify(result.threadId)})`
            : "";
        throw new Error(
          `T3 did not acknowledge an idle Worker Thread launch${identity}. Inspect T3 before retrying.`,
        );
      }
      return bind(result.threadId, options.signal);
    },
    async resumeSession(options) {
      if (options.nativeSessionReference === launcherId)
        throw new Error("Cannot resume the containing T3 Thread as a Worker.");
      await validate(options);
      const [tool, action, ...args] = options.command.trim().split(/\s+/);
      if (tool !== "t3" || action !== "resume")
        throw new Error("Expected t3 resume <sessionref>.");
      const threadId = await resumeThread(endpoint, projectId, args, options);
      return bind(threadId, options.signal);
    },
    async sendMessage(handle, message) {
      const { threadId, signal } = owned(handle);
      signal.throwIfAborted();
      const receipt = await callMcp(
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
      if ("code" in receipt)
        throw new Error(`t3_thread_send: ${receipt.message}`);
      if (
        receipt.threadId !== threadId ||
        typeof receipt.messageId !== "string" ||
        !receipt.messageId.trim() ||
        typeof receipt.runId !== "string" ||
        !receipt.runId.trim()
      )
        throw new Error(
          `T3 did not acknowledge message delivery to ${threadId}. Inspect T3 before retrying.`,
        );
    },
    async closeSession(handle) {
      if (closed.has(handle)) return;
      const { threadId } = owned(handle);
      try {
        await archiveThread(endpoint, threadId, projectId);
      } catch (error) {
        throw new Error(
          `${error instanceof Error ? error.message : String(error)} T3 thread ${threadId} may need manual archival after restart.`,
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
