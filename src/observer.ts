import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { parse } from "yaml";
import { callMcp, sendNotification } from "./authorization.js";
import { normalizeEndpoint, requireCredential } from "./credentials.js";
import {
  call,
  isEmptyQueue,
  isQueuedReceipt,
  isRunStatus,
  isTerminalRun,
  nativeId,
  readThread,
  readUnarchivedThreadSnapshot,
  settledTurn,
  ThreadNotFoundError,
  ThreadIdentityError,
  validOrdinal,
} from "./native-thread.js";

const usage =
  "Usage: issue-runner-t3 observe --project <key> --thread <recovery-thread-id> --run <native-run-id>";

export async function observeCommand(args: string[]) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
    console.log(usage);
    return;
  }
  const { values, tokens } = parseArgs({
    args,
    options: {
      project: { type: "string" },
      thread: { type: "string" },
      run: { type: "string" },
    },
    tokens: true,
  });
  const { project, thread, run } = values;
  if (
    tokens.length !== 3 ||
    !project ||
    !/^[A-Za-z0-9._-]+$/u.test(project) ||
    [".", ".."].includes(project) ||
    !nativeId(thread) ||
    !nativeId(run)
  )
    throw new Error(usage);
  const supervisorId = process.env.T3CODE_THREAD_ID;
  if (!nativeId(supervisorId) || supervisorId === thread)
    throw new Error(
      "Start the Observer from its Supervisor's T3 integrated terminal.",
    );
  const config = parse(await readFile(join(project, "config.yaml"), "utf8"));
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new Error("Invalid Project configuration.");
  if (
    config.platformAdapter !== undefined &&
    (!config.platformAdapter ||
      typeof config.platformAdapter !== "object" ||
      Array.isArray(config.platformAdapter))
  )
    throw new Error("Invalid Project platformAdapter configuration.");
  const endpoint = normalizeEndpoint(config.platformAdapter?.mcpUrl);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    await observeRecovery({
      endpoint,
      supervisorId,
      threadId: thread,
      initialRunId: run,
      signal: controller.signal,
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

interface Observation {
  endpoint: string;
  supervisorId: string;
  threadId: string;
  initialRunId: string;
  signal: AbortSignal;
}

class InvalidObservation extends Error {}

export async function observeRecovery(
  { endpoint, supervisorId, threadId, initialRunId, signal }: Observation,
  sleep = (ms: number) => delay(ms, undefined, { signal }),
) {
  if (
    !nativeId(supervisorId) ||
    !nativeId(threadId) ||
    supervisorId === threadId ||
    !nativeId(initialRunId)
  )
    throw new Error("Invalid Observer Thread or initial Turn identity.");
  await requireCredential(endpoint);
  const template = await readFile(
    new URL(
      "../skills/issue-runner-t3/references/recovery-wake.md",
      import.meta.url,
    ),
    "utf8",
  );
  let projectId: string | undefined;
  let initialOrdinal: number | undefined;
  let initialStatus: string | undefined;
  const notified = new Set<string>();

  async function wake(
    link: unknown,
    status: string,
    kind: "settlement" | "question",
    runId?: string,
    requestId?: string,
  ) {
    const key = JSON.stringify([threadId, kind, requestId ?? runId]);
    if (signal.aborted || notified.has(key)) return;
    notified.add(key);
    const clientRequestId = randomUUID();
    try {
      const receipt = await sendNotification(
        endpoint,
        {
          threadId: supervisorId,
          mode: "queue",
          clientRequestId,
          message: template.replace("{{notification}}", () =>
            JSON.stringify({
              threadId,
              ...(typeof link === "string" ? { link } : {}),
              kind,
              status,
              runId,
              requestId,
            }),
          ),
        },
        signal,
      );
      if ("code" in receipt)
        throw new Error(`t3_thread_send: ${receipt.message}`);
      if (!isQueuedReceipt(receipt, supervisorId))
        throw new Error("T3 did not acknowledge queued Supervisor wake.");
    } catch (error) {
      if (signal.aborted) return;
      console.error(
        `Observer wake ${clientRequestId} to ${supervisorId} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async function read() {
    const snapshot = await readUnarchivedThreadSnapshot(
      endpoint,
      threadId,
      projectId,
      signal,
      "activity",
    );
    if (snapshot.thread.parentThreadId !== null)
      throw new InvalidObservation("Recovery Thread must be top-level.");
    return snapshot;
  }

  async function poll() {
    if (!projectId) {
      const supervisor = await readThread(
        endpoint,
        supervisorId,
        undefined,
        signal,
      );
      if (supervisor.archived !== false || supervisor.parentThreadId !== null)
        throw new InvalidObservation(
          "Containing Supervisor must be an unarchived top-level Thread.",
        );
      projectId = supervisor.projectId;
    }
    const first = await read();
    if (first.thread.archived !== false) return;
    if (!initialStatus) {
      const initial =
        Array.isArray(first.recentRuns) &&
        first.recentRuns.find(
          (run) => run?.runId === initialRunId && validOrdinal(run.ordinal),
        );
      if (initial && isRunStatus(initial.status)) {
        initialOrdinal = initial.ordinal;
        if (isTerminalRun(initial.status)) initialStatus = initial.status;
      } else {
        // Exact lookup also handles an initial Turn outside the recent-run window.
        const receipt = await callMcp(
          endpoint,
          "t3_thread_wait",
          { threadId, runId: initialRunId, timeoutMs: 250 },
          signal,
        );
        if (receipt.code === "run_not_found")
          throw new InvalidObservation(
            "Initial Native Turn not found in Recovery Thread.",
          );
        if ("code" in receipt)
          throw new Error(`t3_thread_wait: ${receipt.message}`);
        if (
          receipt.threadId !== threadId ||
          receipt.runId !== initialRunId ||
          !isRunStatus(receipt.status)
        )
          throw new Error(
            "Initial Native Turn identity or status unconfirmed.",
          );
        if (receipt.timedOut === false && isTerminalRun(receipt.status))
          initialStatus = receipt.status as string;
      }
    }
    if (
      typeof first.thread.pendingRequestCount === "number" &&
      first.thread.pendingRequestCount > 0
    ) {
      const pending = await call(
        endpoint,
        "t3_pending_request",
        { threadId, action: "list" },
        signal,
      );
      if (
        !Array.isArray(pending.requestIds) ||
        !pending.requestIds.every(nativeId)
      )
        throw new Error("T3 returned invalid pending request identities.");
      for (const requestId of pending.requestIds) {
        // Only associate a run when the native activity explicitly links the request.
        const item =
          Array.isArray(first.items) &&
          first.items.find(
            (item) =>
              item?.type === "user_input_request" &&
              item.sourceThreadId === threadId &&
              item.requestId === requestId &&
              nativeId(item.runId),
          );
        if (typeof first.thread.status === "string")
          await wake(
            first.thread.link,
            first.thread.status,
            "question",
            item ? item.runId : undefined,
            requestId,
          );
      }
      return;
    }
    const turn = settledTurn(first);
    if (
      !initialStatus ||
      !turn ||
      (initialOrdinal !== undefined && turn.ordinal < initialOrdinal) ||
      !(await isEmptyQueue(endpoint, threadId, signal))
    )
      return;
    const second = await read();
    const confirmed = settledTurn(second);
    if (
      second.thread.archived !== false ||
      confirmed?.id !== turn.id ||
      confirmed.ordinal !== turn.ordinal
    )
      return;
    if (confirmed.id !== initialRunId)
      await wake(second.thread.link, initialStatus, "settlement", initialRunId);
    await wake(
      second.thread.link,
      confirmed.status,
      "settlement",
      confirmed.id,
    );
  }

  while (!signal.aborted) {
    let interval = 5000;
    try {
      await poll();
    } catch (error) {
      if (signal.aborted) return;
      if (
        error instanceof InvalidObservation ||
        error instanceof ThreadIdentityError
      )
        throw error;
      if (error instanceof ThreadNotFoundError) {
        console.error(
          `Observer for Recovery Thread ${threadId}: ${error.message}`,
        );
        return;
      }
      console.error(
        `Observer for Recovery Thread ${threadId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      interval = 10000;
    }
    if (!signal.aborted)
      await sleep(interval).catch((error) => {
        if (!signal.aborted) throw error;
      });
  }
}
