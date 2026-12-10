import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { promisify } from "node:util";
import { callMcp, sendNotification } from "./authorization.js";

export const observedRunLimit = 50;
export class ThreadNotFoundError extends Error {}
export class ThreadIdentityError extends Error {}
export class RunNotFoundError extends Error {}

export function nativeId(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && !/[\s\p{Cc}]/u.test(value)
  );
}

export function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const terminalRunStatuses = new Set<unknown>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

export function isRunStatus(status: unknown) {
  return (
    typeof status === "string" &&
    (isTerminalRun(status) ||
      ["preparing", "queued", "starting", "running", "waiting"].includes(
        status,
      ))
  );
}

export function hasInactiveRunStatus(thread: Record<string, unknown>) {
  return (
    thread.activeRunId === null &&
    (thread.status === "idle" || isTerminalRun(thread.status))
  );
}

export function isQuiescent(thread: Record<string, unknown>) {
  return (
    hasInactiveRunStatus(thread) &&
    thread.pendingRequestCount === 0 &&
    (thread.blockedOnThreadWait == null ||
      thread.blockedOnThreadWait === false) &&
    (thread.pendingBackgroundTasks == null ||
      (Array.isArray(thread.pendingBackgroundTasks) &&
        thread.pendingBackgroundTasks.length === 0))
  );
}

export function isTerminalRun(status: unknown) {
  return terminalRunStatuses.has(status);
}

export async function call(
  endpoint: string,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const result = await callMcp(endpoint, name, args, signal);
  if ("code" in result) {
    if (result.code === "thread_not_found")
      throw new ThreadNotFoundError("T3 thread not found.");
    if (result.code === "run_not_found")
      throw new RunNotFoundError(`${name}: ${result.message}`);
    throw new Error(`${name}: ${result.message}`);
  }
  return result;
}

export async function readThreadSnapshot(
  endpoint: string,
  threadId: string,
  projectId?: string,
  signal?: AbortSignal,
  view?: "activity" | "messages",
  beforePosition?: number,
) {
  const result = await call(
    endpoint,
    "t3_thread_read",
    {
      threadId,
      ...(view
        ? { view, runLimit: observedRunLimit, limit: 100, maxCharsPerItem: 200 }
        : {}),
      ...(beforePosition !== undefined ? { beforePosition } : {}),
    },
    signal,
  );
  const { thread } = result;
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
    throw new ThreadIdentityError(
      "Saved T3 thread belongs to another project.",
    );
  return {
    thread: thread as Record<string, unknown> & { projectId: string },
    recentRuns: result.recentRuns,
    items: result.items,
    hasMore: result.hasMore,
    earlierPosition: result.earlierPosition,
  };
}

export async function readUnarchivedThreadSnapshot(
  ...args: Parameters<typeof readThreadSnapshot>
) {
  const snapshot = await readThreadSnapshot(...args);
  if (snapshot.thread.archived === true)
    throw new ThreadNotFoundError("T3 Thread archived.");
  return snapshot;
}

export async function readThread(
  endpoint: string,
  threadId: string,
  projectId?: string,
  signal?: AbortSignal,
) {
  return (await readThreadSnapshot(endpoint, threadId, projectId, signal))
    .thread;
}

export async function isEmptyQueue(
  endpoint: string,
  threadId: string,
  signal?: AbortSignal,
) {
  const queue = await call(
    endpoint,
    "t3_queue",
    {
      threadId,
      action: "list",
      limit: 1,
    },
    signal,
  );
  if (
    !Array.isArray(queue.items) ||
    !(
      queue.nextCursor === null ||
      typeof queue.nextCursor === "string" ||
      typeof queue.nextCursor === "number"
    )
  )
    throw new Error("T3 returned an invalid queue projection.");
  return queue.items.length === 0 && queue.nextCursor === null;
}

export function isQueuedReceipt(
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

export type ThreadSnapshot = Awaited<ReturnType<typeof readThreadSnapshot>>;

export function validOrdinal(value: unknown): value is number {
  return nonnegativeInteger(value) && value > 0;
}

export function settledTurn(snapshot: ThreadSnapshot) {
  const { thread, recentRuns } = snapshot;
  if (
    !isQuiescent(thread) ||
    !nativeId(thread.latestRunId) ||
    !Array.isArray(recentRuns)
  )
    return;
  const latest = recentRuns.find((run) => run?.runId === thread.latestRunId);
  if (!latest || !isTerminalRun(latest.status) || !validOrdinal(latest.ordinal))
    return;
  return {
    id: thread.latestRunId,
    ordinal: latest.ordinal,
    status: latest.status as string,
  };
}

export async function assertEmptyQueue(
  endpoint: string,
  threadId: string,
  message: string,
  signal?: AbortSignal,
) {
  if (!(await isEmptyQueue(endpoint, threadId, signal)))
    throw new Error(message);
}

export async function sameWorktree(saved: string, cwd: string) {
  if (!isAbsolute(saved)) return false;
  try {
    return relative(await realpath(saved), await realpath(cwd)) === "";
  } catch {
    return false;
  }
}

export async function readProjectRoot(
  endpoint: string,
  projectId: string,
  signal?: AbortSignal,
) {
  const project = await call(
    endpoint,
    "t3_project_read",
    { projectId },
    signal,
  );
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

export async function queryNativeTurn(
  endpoint: string,
  threadId: string,
  runId: string,
  signal?: AbortSignal,
) {
  const receipt = await call(
    endpoint,
    "t3_thread_wait",
    { threadId, runId, timeoutMs: 250 },
    signal,
  );
  if (
    receipt.threadId !== threadId ||
    receipt.runId !== runId ||
    !isRunStatus(receipt.status) ||
    typeof receipt.timedOut !== "boolean"
  )
    return;
  return {
    status: receipt.status as string,
    settled: receipt.timedOut === false && isTerminalRun(receipt.status),
  };
}

export async function sendSupervisorWake(
  endpoint: string,
  threadId: string,
  clientRequestId: string,
  message: string,
  signal?: AbortSignal,
) {
  const receipt = await sendNotification(
    endpoint,
    { threadId, mode: "queue", clientRequestId, message },
    signal,
  );
  if ("code" in receipt) throw new Error(`t3_thread_send: ${receipt.message}`);
  if (!isQueuedReceipt(receipt, threadId))
    throw new Error("T3 did not acknowledge queued Supervisor wake.");
}
