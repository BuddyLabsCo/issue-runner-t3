import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { isDeepStrictEqual, parseArgs, promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import {
  adapterContractVersion,
  type AgentMessage,
  type AgentEvent,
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

const observedRunLimit = 50;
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

function nonnegativeInteger(value: unknown): value is number {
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

const terminalRunStatuses = new Set<unknown>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

function isRunStatus(status: unknown) {
  return (
    typeof status === "string" &&
    (isTerminalRun(status) ||
      ["preparing", "queued", "starting", "running", "waiting"].includes(
        status,
      ))
  );
}

function hasInactiveRunStatus(thread: Record<string, unknown>) {
  return (
    thread.activeRunId === null &&
    (thread.status === "idle" || isTerminalRun(thread.status))
  );
}

function isQuiescent(thread: Record<string, unknown>) {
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

function isTerminalRun(status: unknown) {
  return terminalRunStatuses.has(status);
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

async function readThreadSnapshot(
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
    throw new Error("Saved T3 thread belongs to another project.");
  return {
    thread: thread as Record<string, unknown> & { projectId: string },
    recentRuns: result.recentRuns,
    items: result.items,
    hasMore: result.hasMore,
    earlierPosition: result.earlierPosition,
  };
}

async function readThread(
  endpoint: string,
  threadId: string,
  projectId?: string,
  signal?: AbortSignal,
) {
  return (await readThreadSnapshot(endpoint, threadId, projectId, signal))
    .thread;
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
  signal: AbortSignal,
) {
  const thread = await readThread(endpoint, threadId, projectId, signal);
  await verifyWorktree(thread, cwd);
  if (thread.parentThreadId !== null)
    throw new Error("Saved T3 Worker Thread is not top-level.");
  if (!hasInactiveRunStatus(thread) && !nativeId(thread.activeRunId))
    throw new Error(busyThreadMessage);
  return thread;
}

async function assertEmptyQueue(
  endpoint: string,
  threadId: string,
  message: string,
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
    queue.items.length ||
    queue.nextCursor !== null
  )
    throw new Error(message);
}

async function interruptRun(
  endpoint: string,
  threadId: string,
  runId: string,
  signal: AbortSignal,
) {
  const receipt = await call(
    endpoint,
    "t3_thread_interrupt",
    { threadId, runId },
    signal,
  );
  if (
    receipt.threadId !== threadId ||
    receipt.runId !== runId ||
    !(receipt.status === "interrupt_requested" || isTerminalRun(receipt.status))
  )
    throw new Error(
      "T3 did not acknowledge interruption of the saved active run.",
    );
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
  const prior = await readResumeCandidate(
    endpoint,
    threadId,
    projectId,
    options.cwd,
    options.signal,
  );
  // Preserve held work. Re-read after the queue query in case a turn started.
  await call(
    endpoint,
    "t3_queue",
    { threadId, action: "list", limit: 1 },
    options.signal,
  );
  // An empty queue may mean a held turn started since the first read.
  const thread = await readResumeCandidate(
    endpoint,
    threadId,
    projectId,
    options.cwd,
    options.signal,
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
    if (!nonnegativeInteger(receipt.sequence))
      throw new Error("T3 did not acknowledge thread unarchive.");
  }
  // Do not interrupt unrelated queued work that started during validation.
  if (nativeId(prior.activeRunId) && thread.activeRunId === prior.activeRunId)
    await interruptRun(endpoint, threadId, prior.activeRunId, options.signal);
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
      !nonnegativeInteger(receipt.sequence) ||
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
      if (!isQuiescent(thread)) throw new Error(busy);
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
    if (!nonnegativeInteger(receipt.sequence))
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
  controller: AbortController;
  observation?: Promise<void>;
  interventions: Set<string>;
  wakes: Set<Promise<void>>;
  latestSubmission?: {
    messageId: string;
    assignmentId: string;
    nativeRunId: string;
  };
  // Values bound the ordinal of a positively settled submission; undefined is unknown.
  pendingRuns: Map<string, number | undefined>;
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
    session.pendingRuns.set(receipt.runId, undefined);
    session.latestSubmission = {
      messageId: message.messageId,
      assignmentId: message.assignmentId,
      nativeRunId: receipt.runId,
    };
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

type ThreadSnapshot = Awaited<ReturnType<typeof readThreadSnapshot>>;

function validOrdinal(value: unknown): value is number {
  return nonnegativeInteger(value) && value > 0;
}

function rememberTerminalRuns(
  snapshot: ThreadSnapshot,
  pendingRuns: OwnedSession["pendingRuns"],
) {
  if (!Array.isArray(snapshot.recentRuns)) return;
  // Keep positive evidence even when another Turn is active or blocked.
  for (const id of pendingRuns.keys()) {
    const run = snapshot.recentRuns.find(
      (candidate) => candidate?.runId === id,
    );
    if (run)
      pendingRuns.set(
        id,
        isTerminalRun(run.status) && validOrdinal(run.ordinal)
          ? run.ordinal
          : undefined,
      );
  }
}

function settledTurn(snapshot: ThreadSnapshot) {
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
  return { id: thread.latestRunId, ordinal: latest.ordinal };
}

function submissionsSettled(
  pendingRuns: OwnedSession["pendingRuns"],
  latestOrdinal: number,
) {
  return [...pendingRuns.values()].every(
    (ordinal) => ordinal !== undefined && ordinal <= latestOrdinal,
  );
}

// The pinned T3 read projection contains the highest run ordinals, but wait
// returns only identity and status. A missing ID in a complete 50-run window
// must precede the oldest returned ordinal; use that upper bound, not a guessed ordinal.
function historicalOrdinalBound(snapshot: ThreadSnapshot, runId: string) {
  const runs = snapshot.recentRuns;
  if (
    !Array.isArray(runs) ||
    runs.length !== observedRunLimit ||
    !validOrdinal(snapshot.thread.runCount) ||
    snapshot.thread.runCount <= observedRunLimit ||
    runs.some(
      (run) =>
        !nativeId(run?.runId) ||
        !validOrdinal(run.ordinal) ||
        run.runId === runId,
    ) ||
    new Set(runs.map((run) => run.runId)).size !== observedRunLimit ||
    runs.some(
      (run, index) => index > 0 && run.ordinal >= runs[index - 1].ordinal,
    )
  )
    return;
  const oldest = runs.at(-1).ordinal;
  if (oldest > 1) return oldest - 1;
}

async function reconcileHistoricalRun(
  endpoint: string,
  session: OwnedSession,
  snapshot: ThreadSnapshot,
) {
  for (const [runId, ordinal] of session.pendingRuns) {
    if (ordinal !== undefined) continue;
    const bound = historicalOrdinalBound(snapshot, runId);
    if (bound === undefined) continue;
    const receipt = await call(
      endpoint,
      "t3_thread_wait",
      {
        threadId: session.threadId,
        runId,
        timeoutMs: 250,
      },
      session.signal,
    );
    if (
      receipt.threadId === session.threadId &&
      receipt.runId === runId &&
      receipt.timedOut === false &&
      isTerminalRun(receipt.status)
    )
      session.pendingRuns.set(runId, bound);
    // At most one bounded historical query per poll.
    return;
  }
}

function messageBlocker(
  snapshot: ThreadSnapshot,
  runId: string,
): "unconfirmed" | "action_required" | "ready" | "earlier_page" {
  if (!Array.isArray(snapshot.items)) return "unconfirmed";
  const last = snapshot.items
    .filter(
      (item) =>
        item?.sourceThreadId === snapshot.thread.threadId &&
        item.visibility === "local" &&
        item.runId === runId &&
        item.type === "assistant_message" &&
        !item.subagentId,
    )
    .sort((a, b) => b.position - a.position)[0];
  if (last)
    return typeof last.text !== "string"
      ? "unconfirmed"
      : last.text.startsWith("[action required]")
        ? "action_required"
        : "ready";
  // If the message page contains the Turn's prompt, any later reply would be on this page.
  if (
    snapshot.items.some(
      (item) =>
        item?.sourceThreadId === snapshot.thread.threadId &&
        item.visibility === "local" &&
        item.runId === runId &&
        item.type === "user_message" &&
        !item.subagentId,
    )
  )
    return "ready";
  if (
    snapshot.earlierPosition === null ||
    (snapshot.earlierPosition === undefined && snapshot.hasMore === false)
  )
    return "ready";
  return "earlier_page";
}

async function readObservedThread(
  endpoint: string,
  projectId: string,
  session: OwnedSession,
  view: "activity" | "messages",
  beforePosition?: number,
) {
  const snapshot = await readThreadSnapshot(
    endpoint,
    session.threadId,
    projectId,
    session.signal,
    view,
    beforePosition,
  );
  if (snapshot.thread.archived === true)
    throw new ThreadNotFoundError("Worker archived.");
  await verifyWorktree(snapshot.thread, session.cwd);
  return snapshot;
}

type Intervention =
  | { intervention: "native_question"; requestId: string; nativeRunId: null }
  | { intervention: "action_required"; nativeRunId: string };

type WorkerInterventionNotification = Intervention & {
  type: "worker_intervention";
  threadId: string;
  threadLink: string | null;
  core: {
    runId: string | null;
    worktree: string;
    submission: OwnedSession["latestSubmission"] | null;
  };
};

type ReportIntervention = (
  session: OwnedSession,
  snapshot: ThreadSnapshot,
  intervention: Intervention,
) => void;

async function reportPendingQuestions(
  endpoint: string,
  session: OwnedSession,
  snapshot: ThreadSnapshot,
  report: ReportIntervention,
) {
  if (!validOrdinal(snapshot.thread.pendingRequestCount)) return;
  const result = await call(
    endpoint,
    "t3_pending_request",
    {
      threadId: session.threadId,
      action: "list",
    },
    session.signal,
  );
  if (!Array.isArray(result.requestIds)) return;
  for (const requestId of result.requestIds) {
    if (nativeId(requestId))
      report(session, snapshot, {
        intervention: "native_question",
        requestId,
        nativeRunId: null,
      });
  }
}

async function confirmReadyTurn(
  endpoint: string,
  projectId: string,
  session: OwnedSession,
  lastOrdinal: number,
  report: ReportIntervention,
) {
  const { messages, pendingRuns, signal, threadId } = session;
  const revision = messages.size;
  const first = await readObservedThread(
    endpoint,
    projectId,
    session,
    "activity",
  );
  if (first.thread.archived !== false) return;
  // Preserve verified settlement even if the independent question lookup fails.
  rememberTerminalRuns(first, pendingRuns);
  // Exact native questions are actionable even without a Core submission.
  try {
    await reportPendingQuestions(endpoint, session, first, report);
  } catch (error) {
    if (error instanceof ThreadNotFoundError) throw error;
    signal.throwIfAborted();
    // Retry the lookup on a later poll; the activity snapshot still suppresses readiness.
  }
  // No relevant settled Turn before the first acknowledged Core submission.
  if (![...messages.values()].at(-1)) return;
  const turn = settledTurn(first);
  if (!turn || turn.ordinal <= lastOrdinal) return;
  if (!submissionsSettled(pendingRuns, turn.ordinal))
    await reconcileHistoricalRun(endpoint, session, first);
  if (!submissionsSettled(pendingRuns, turn.ordinal)) return;

  await assertEmptyQueue(
    endpoint,
    threadId,
    "Worker queue is not empty.",
    signal,
  );
  let beforePosition: number | undefined;
  for (;;) {
    const page = await readObservedThread(
      endpoint,
      projectId,
      session,
      "messages",
      beforePosition,
    );
    if (page.thread.archived !== false || messages.size !== revision) return;
    rememberTerminalRuns(page, pendingRuns);
    const confirmed = settledTurn(page);
    if (
      confirmed?.id !== turn.id ||
      confirmed.ordinal !== turn.ordinal ||
      !submissionsSettled(pendingRuns, confirmed.ordinal)
    )
      return;
    const blocker = messageBlocker(page, turn.id);
    switch (blocker) {
      case "action_required":
        report(session, page, {
          intervention: "action_required",
          nativeRunId: turn.id,
        });
        return;
      case "unconfirmed":
        return;
      case "ready":
        return { ...turn, revision };
      case "earlier_page":
        break;
    }
    const cursor = page.earlierPosition;
    if (
      typeof cursor !== "number" ||
      !Number.isSafeInteger(cursor) ||
      cursor < 0 ||
      (beforePosition !== undefined && cursor >= beforePosition)
    )
      return;
    beforePosition = cursor;
  }
}

async function observeWorker(
  endpoint: string,
  projectId: string,
  session: OwnedSession,
  onEvent: (event: AgentEvent) => void,
  report: ReportIntervention,
) {
  const { signal, pendingRuns } = session;
  let lastOrdinal = 0;
  while (!signal.aborted) {
    try {
      const turn = await confirmReadyTurn(
        endpoint,
        projectId,
        session,
        lastOrdinal,
        report,
      );
      if (turn && turn.revision === session.messages.size && !signal.aborted) {
        lastOrdinal = turn.ordinal;
        pendingRuns.clear();
        onEvent({ type: "input_ready" });
      }
    } catch (error) {
      if (!signal.aborted && error instanceof ThreadNotFoundError) {
        session.controller.abort();
        onEvent({ type: "session_closed" });
        return;
      }
      // Transport, authorization and incomplete projections are not closure.
      // Reconcile with a fresh snapshot on the next poll.
    }
    await delay(250, undefined, { signal }).catch(() => {});
  }
}

function subscribeWorker(
  endpoint: string,
  projectId: string,
  session: OwnedSession,
  onEvent: (event: AgentEvent) => void,
  report: ReportIntervention,
) {
  session.signal.throwIfAborted();
  if (session.observation)
    throw new Error("Worker already has a subscription.");
  session.observation = observeWorker(
    endpoint,
    projectId,
    session,
    onEvent,
    report,
  );
  return async () => stopObservation(session);
}

async function stopObservation(session: OwnedSession) {
  session.controller.abort();
  await session.observation;
  await Promise.all(session.wakes);
}

function createOwnedSession(
  threadId: string,
  cwd: string,
  signal: AbortSignal,
): OwnedSession {
  signal.throwIfAborted();
  const controller = new AbortController();
  return {
    threadId,
    cwd,
    signal: AbortSignal.any([signal, controller.signal]),
    controller,
    messages: new Map(),
    interventions: new Set(),
    wakes: new Set(),
    pendingRuns: new Map(),
  };
}

async function createSupervisorNotifications(
  endpoint: string,
  launcherId: string,
) {
  const coreTemplate = await readFile(
    new URL(
      "../skills/issue-runner-t3/references/supervisor-wake.md",
      import.meta.url,
    ),
    "utf8",
  );
  const interventionTemplate = await readFile(
    new URL(
      "../skills/issue-runner-t3/references/worker-intervention.md",
      import.meta.url,
    ),
    "utf8",
  );
  let runId: string | undefined;
  const notifications: CoreNotification[] = [];
  async function onCoreNotification(notification: CoreNotification) {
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
    await wake(coreTemplate, notification);
  }
  async function wake(
    template: string,
    notification: CoreNotification | WorkerInterventionNotification,
    signal?: AbortSignal,
  ) {
    const clientRequestId = randomUUID();
    try {
      const receipt = await sendNotification(
        endpoint,
        {
          threadId: launcherId,
          mode: "queue",
          clientRequestId,
          message: template.replace("{{notification}}", () =>
            JSON.stringify(notification, null, 2),
          ),
        },
        signal,
      );
      if ("code" in receipt)
        throw new Error(`t3_thread_send: ${receipt.message}`);
      if (!isQueuedReceipt(receipt, launcherId))
        throw new Error("T3 did not acknowledge queued Supervisor wake.");
    } catch (error) {
      const worker =
        notification.type === "worker_intervention"
          ? ` (Worker ${notification.threadId}, ${notification.intervention === "native_question" ? notification.requestId : notification.nativeRunId})`
          : "";
      if (!signal?.aborted)
        console.error(
          `Supervisor wake ${clientRequestId} to T3 Thread ${launcherId} for Core Run ${runId ?? "unknown"}${worker} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
  }
  const report: ReportIntervention = (session, snapshot, intervention) => {
    if (session.signal.aborted) return;
    const key = JSON.stringify(intervention);
    if (session.interventions.has(key)) return;
    session.interventions.add(key);
    // A Core submission is Session context, not proof of a request's origin.
    const delivery = wake(
      interventionTemplate,
      {
        type: "worker_intervention",
        ...intervention,
        threadId: session.threadId,
        threadLink:
          typeof snapshot.thread.link === "string"
            ? snapshot.thread.link
            : null,
        core: {
          runId: runId ?? null,
          worktree: session.cwd,
          submission: session.latestSubmission ?? null,
        },
      },
      session.signal,
    );
    session.wakes.add(delivery);
    void delivery.finally(() => session.wakes.delete(delivery));
  };
  return { onCoreNotification, report };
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
  const { onCoreNotification, report } = await createSupervisorNotifications(
    endpoint,
    launcherId,
  );
  const sessions = new Map<SessionHandle, OwnedSession>();
  const closed = new WeakSet<SessionHandle>();
  const lifetime = new AbortController();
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
    sessions.set(handle, createOwnedSession(threadId, cwd, signal));
    return { handle, nativeSessionReference: threadId };
  }
  return {
    onCoreNotification,
    async startSession(options) {
      options = {
        ...options,
        signal: AbortSignal.any([options.signal, lifetime.signal]),
      };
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
      options = {
        ...options,
        signal: AbortSignal.any([options.signal, lifetime.signal]),
      };
      if (options.nativeSessionReference === launcherId)
        throw new Error("Cannot resume the containing T3 Thread as a Worker.");
      if (
        [...sessions.values()].some(
          (session) => session.threadId === options.nativeSessionReference,
        )
      )
        throw new Error(
          "Saved T3 Thread already belongs to a live Agent Session.",
        );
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
    async subscribeSessionEvents(handle, onEvent) {
      return subscribeWorker(
        endpoint,
        projectId,
        owned(handle),
        onEvent,
        report,
      );
    },
    async closeSession(handle) {
      if (closed.has(handle)) return;
      const session = owned(handle);
      const { threadId, cwd } = session;
      await stopObservation(session);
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
      lifetime.abort();
      await Promise.all([...sessions.values()].map(stopObservation));
      sessions.clear();
    },
  };
}
