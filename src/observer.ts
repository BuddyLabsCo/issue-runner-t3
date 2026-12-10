import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { parseArgs, promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { parse } from "yaml";
import { normalizeEndpoint, requireCredential } from "./credentials.js";
import {
  call,
  isEmptyQueue,
  queryNativeTurn,
  sendSupervisorWake,
  readProjectRoot,
  sameWorktree,
  RunNotFoundError,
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
  "Usage: issue-runner-t3 observe --project <key> --thread <recovery-thread-id> --run <native-run-id> [--supervisor <supervisor-thread-id>]";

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
      supervisor: { type: "string" },
    },
    tokens: true,
  });
  const { project, thread, run, supervisor } = values;
  if (
    tokens.length !== (supervisor === undefined ? 3 : 4) ||
    !project ||
    !/^[A-Za-z0-9._-]+$/u.test(project) ||
    [".", ".."].includes(project) ||
    !nativeId(thread) ||
    !nativeId(run) ||
    (supervisor !== undefined && !nativeId(supervisor))
  )
    throw new Error(usage);
  const supervisorId = process.env.T3CODE_THREAD_ID;
  if (
    !nativeId(supervisorId) ||
    supervisorId === thread ||
    (supervisor !== undefined && supervisorId !== supervisor)
  )
    throw new Error(
      "Start the Observer from its Supervisor's T3 integrated terminal.",
    );
  const identity = await readObserverProject(project);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    await observeRecovery({
      ...identity,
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

async function readObserverProject(key: string) {
  const config = parse(await readFile(join(key, "config.yaml"), "utf8"));
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new Error("Invalid Project configuration.");
  if (
    config.platformAdapter !== undefined &&
    (!config.platformAdapter ||
      typeof config.platformAdapter !== "object" ||
      Array.isArray(config.platformAdapter))
  )
    throw new Error("Invalid Project platformAdapter configuration.");
  if (
    typeof config.checkout !== "string" ||
    !isAbsolute(config.checkout) ||
    typeof config.repository !== "string" ||
    !/^[\w.-]+\/[\w.-]+$/.test(config.repository)
  )
    throw new Error(
      "Project configuration requires an absolute checkout and GitHub repository.",
    );
  const projectIdentity = {
    checkout: config.checkout,
    repository: config.repository,
  };
  return {
    project: projectIdentity,
    endpoint: normalizeEndpoint(config.platformAdapter?.mcpUrl),
  };
}

interface ProjectIdentity {
  checkout: string;
  repository: string;
}

interface Observation {
  project: ProjectIdentity;
  endpoint: string;
  supervisorId: string;
  threadId: string;
  initialRunId: string;
  signal: AbortSignal;
}

class InvalidObservation extends Error {}

type Wake = { status: string } & (
  | { kind: "settlement"; runId: string }
  | { kind: "question"; requestId: string; runId?: string }
);

async function verifyProject(
  endpoint: string,
  projectId: string,
  project: ProjectIdentity,
  signal: AbortSignal,
) {
  const checkout = await readProjectRoot(endpoint, projectId, signal);
  if (!(await sameWorktree(project.checkout, checkout)))
    throw new InvalidObservation(
      "Selected Project checkout does not match the containing native Project.",
    );
  let repository: string;
  try {
    const { stdout } = await promisify(execFile)(
      "git",
      ["remote", "get-url", "origin"],
      { cwd: checkout, signal },
    );
    const url = new URL(
      stdout.trim().replace(/^git@github\.com:/i, "ssh://git@github.com/"),
    );
    repository = url.pathname.replace(/^\//, "").replace(/\.git$/i, "");
    if (
      url.hostname.toLowerCase() !== "github.com" ||
      !["https:", "ssh:"].includes(url.protocol) ||
      !/^[\w.-]+\/[\w.-]+$/.test(repository)
    )
      throw new Error();
  } catch {
    signal.throwIfAborted();
    throw new InvalidObservation(
      "Containing Project origin must identify a GitHub repository.",
    );
  }
  if (repository.toLowerCase() !== project.repository.toLowerCase())
    throw new InvalidObservation(
      "Selected Project repository does not match the containing native Project.",
    );
}

export async function observeRecovery(
  {
    endpoint,
    project,
    supervisorId,
    threadId,
    initialRunId,
    signal,
  }: Observation,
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

  async function wake(link: unknown, event: Wake) {
    const key = JSON.stringify([
      threadId,
      event.kind,
      event.kind === "question" ? event.requestId : event.runId,
    ]);
    if (signal.aborted || notified.has(key)) return;
    notified.add(key);
    const clientRequestId = randomUUID();
    try {
      await sendSupervisorWake(
        endpoint,
        supervisorId,
        clientRequestId,
        template.replace("{{notification}}", () =>
          JSON.stringify({
            threadId,
            link: typeof link === "string" && link.trim() ? link : null,
            ...event,
          }),
        ),
        signal,
      );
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
      await verifyProject(endpoint, supervisor.projectId, project, signal);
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
        const turn = await queryNativeTurn(
          endpoint,
          threadId,
          initialRunId,
          signal,
        );
        if (!turn)
          throw new Error(
            "Initial Native Turn identity or status unconfirmed.",
          );
        if (turn.settled) initialStatus = turn.status;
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
          await wake(first.thread.link, {
            kind: "question",
            status: first.thread.status,
            requestId,
            runId: item ? item.runId : undefined,
          });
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
      await wake(second.thread.link, {
        kind: "settlement",
        status: initialStatus,
        runId: initialRunId,
      });
    await wake(second.thread.link, {
      kind: "settlement",
      status: confirmed.status,
      runId: confirmed.id,
    });
  }

  while (!signal.aborted) {
    let interval = 5000;
    try {
      await poll();
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof RunNotFoundError)
        throw new InvalidObservation(
          "Initial Native Turn not found in Recovery Thread.",
        );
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
