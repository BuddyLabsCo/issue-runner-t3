# T3 thread observation capabilities

**Decision:** use deterministic observation of native T3 thread state as the baseline for Workers and Recovery Agents. T3 0.1.14 also supports MCP Events; they can reduce observation latency but cannot replace state reconciliation. An authorized outside client can submit a new turn to wake an idle Supervisor. Neither a terminal turn nor an acknowledged wake establishes successful Issue delivery.

Scope: [T3 thread observation capabilities](https://github.com/BuddyLabsCo/issue-runner-t3/issues/82), the [agreed architecture](https://github.com/BuddyLabsCo/issue-runner-t3/issues/81/artifacts/1), T3 [0.1.14](https://github.com/pingdotgg/t3code/tree/c0eed7328db2609e5a535be704e90638aef1c111) and the pinned [Core 2.0 integration contract][core]. Source inspection and existing read-only observations on 2026-12-08; no model launches or acceptance runs.

## Identity and readiness

Core's Run ID identifies a CLI invocation, not a T3 turn. Keep these identities distinct:

| Identity | Meaning |
| --- | --- |
| Core `runId`, `executionId`, `assignmentId`, `messageId` | Workflow invocation, Issue execution, Assignment and submission |
| T3 environment, `projectId`, `threadId` | Native conversation; verify workspace binding as well |
| T3 `runId` | One native turn, including queued turns |
| T3 `messageId`, `itemId`, `requestId` | Submitted message, timeline item, native input request |
| T3 `taskId` | App-owned delegated task, not a top-level thread or its run |

The native Session reference is the conversation ID in its environment. Launch without a message or attachments to create an idle thread. The [launch schema][launch] returns the thread, Project, model selection, and a nullable run ID and status. Resume the exact reference, not a title match. Archived threads cannot accept sends until reopened.

Use `t3_thread_read(threadId, view: "activity")` for the durable projection, and `t3_queue(action: "list", threadId, limit: 1)` for queued work. Use the messages view when extracting a Recovery Agent report. The [read schema][schema] and [projection implementation][service] expose the following:

| Signal | Interpretation |
| --- | --- |
| `activeRunId`, thread status, `recentRuns` | Preparing, queued, starting, running and waiting are nonterminal. Idle or terminal status alone is insufficient. |
| `pendingRequestCount` | Number of pending runtime requests; nonzero means investigate native input before assuming readiness. |
| `pendingBackgroundTasks`, `blockedOnThreadWait` | Known work outside the foreground turn, or a run blocked on another thread. Neither is a Handoff. |
| Queue `items`, `nextCursor` | Empty and null respectively establish an empty queue at that read. Queued entries identify `queuedRunId`, including held work after Stop. |
| `archived`, `settled`, `snoozed` | Archive blocks sends. Settled and snoozed describe organization, not execution success. |

A conservative quiescence check requires the exact available, unarchived thread, no active run, idle or terminal status, no pending requests, no known background work, and an empty queue. Re-read the thread after checking the queue because these are separate calls, not an atomic readiness lock. Missing required evidence is unknown, not ready. A current human or automatic send can still race the read.

T3's own [background-work predicate][background] distinguishes subagents and background tasks (hold completion) from commands and monitors (hold only when explicitly awaited). The thread status may be `waiting` despite a terminal run. Non-awaited work can remain after a completed turn, including watchers; thus report both T3-defined turn settlement and strict observed quiescence rather than treating them as synonymous. T3 cannot prove that arbitrary provider subprocesses or unreported work ceased. A strict policy can delay readiness indefinitely if persistent work remains.

Core's optional Session subscription has two events: `input_ready` and unexpected `session_closed`. Subscribe before dispatch and reconcile state throughout the Session. Readiness is a signal for Core to check the current Assignment's Handoff, not an assertion that the Assignment succeeded. Intervention belongs in the affected native conversation; Core continues observing Handoff. [Core contract][core]

## Outcomes, input and disappearance

Track the native run associated with each acknowledged submission. Its terminal statuses are `completed`, `failed`, `interrupted`, `cancelled`, and `rolled_back`; do not collapse these into success. A failed tool or completed assistant message is not the root turn's outcome. Use activity items of the matching run for diagnostic `error`, interruption or request records. A failed/interrupted run can coexist with a retained, resumable conversation. The next human turn or background wake can replace `latestRunId` before the Observer reads.

- `t3_thread_wait(threadId, runId)` returns the selected run identity, outcome/status and `timedOut`. It can follow an interrupt-and-restart continuation to another run ID. Omit the ID only when deliberately observing the latest unheld run. The timeout is not failure (default 30s, cap 45s). The server waits on stored events, then re-reads on timeout. With `untilDelegatedWorkSettled: true`, inspect the distinct `resultRun` for the final reply after known delegated/background work and completion follow-ups. It can describe later work, so retain both IDs. `untilOutput` and `outputSchema` are available for an explicitly requested structured result, not proof of remediation. [Wait implementation][management] [Wait schema][schema]
- `recentRuns` is bounded (maximum 50 requested recent runs, plus active runs). Absence is not proof of failure or closure. Read the exact run with wait or report unknown if unavailable. For a report, identify local items with matching `sourceThreadId`, `runId`, and `itemId`; page older items with `beforePosition` and recover truncated text using `itemId` and `nextTextOffset`. Incremental positions alone can miss updates to existing items; re-read state. [Read schema][schema]
- `t3_pending_request(action: "list")` returns `requestIds` for pending **user questions only**. `read` takes an exact request ID; resolved/expired requests are rejected. It cannot list or approve permission requests. Inspect activity items of type `user_input_request` or `approval_request` and their state for clues; their item IDs are not request IDs. The aggregate count includes other native requests, so a positive count with no listed questions is not no intervention. `waiting` alone does not mean human input. Native records may outlive actionable provider callbacks. Never answer approvals or infer answer success from a message. [Request and queue handlers][handlers] [Timeline schema][schema]
- A typed `thread_not_found` for the exact previously known identity indicates its unavailability (deleted or inaccessible). Confirm environment and authorization, and distinguish that result from transport errors, timeouts, permission failures and generic `orchestration_error`. An archived thread still exists. Neither a terminal run nor UI settlement is Session disappearance. If an owned thread is deleted or unexpectedly archived and can no longer receive input, report the closure to Core; explicit cleanup should not trigger an unexpected-closure event. Archival via `t3_thread_organize` preserves history. No public milestone specifically represents thread deletion or archive. [Thread lookup][service] [Organization actions][threadtools] [Milestone schema][milestones]

## Submission, wake-up and deduplication

`t3_thread_send` with the exact thread ID and a stable `clientRequestId` submits a prompt. For a wake use a separate queued turn, not steering or restarting an unrelated live run. The [send contract][schema] returns `threadId`, `messageId`, `runId`, `status` and `delivery` (`started`, `queued`, `steered`, `restarted`). `auto` can steer a busy run; `queue` requests a new turn instead. On an eligible idle top-level thread, ordinary message dispatch can start a turn. Queueing on a busy or held thread does not guarantee immediate execution.

The [send implementation][management] checks durable message/run projection after dispatch. A positive receipt acknowledges submission, not provider receipt, execution, AI response or Core action. For a lost response, reuse the same request key, scope and intent; a new key represents new work. Both launch and send derive stable command/message identity from the request namespace and key ([launch handler][launchhandler], [send handler][service]). A retry can encounter changed state (for example archive) or a new authentication namespace. Deduplication is not a global, indefinite exactly-once guarantee. A changed credential/session or missing receipt requires reconciliation rather than blind resend. Core requires immediate failure on uncertain submission and owns the corresponding Pause.

The Observer must use a suitable outside-client credential independent of the idle Supervisor's provider session. A provider-bound MCP credential has its own lifecycle and cross-thread mutation needs a live caller. The outside-client path does not need a live parent run; it requires authorized operate access and respects runtime/interaction ceilings. Read-only clients cannot send. [Invocation and access][access] [OAuth][oauth] [Thread session registry][registry] Do not use a provider's transient credential as the Observer's independent identity.

An app-owned delegated task can deliver a result and wake its parent; reading the result from that parent can acknowledge its delivery. That mechanism is tied to task lineage, not ordinary top-level threads. The Recovery Agent is top-level by architecture, so the Observer must explicitly notify the Supervisor. A wake receipt can be reconciled against the exact native message/run; there is no top-level equivalent of delegated result acknowledgement, or guarantee that the receiving AI has understood the message. [Delegated read acknowledgement][service] [T3 orchestration overview][overview]

Core's notification callback is ordered but Core does not await delivery or retry it. Its final error notification is best effort. Notification identity must remain scoped to the exact Core Run and relevant Pause, process event, or observed native turn/request. A notification is a reason to re-read authoritative Core state, not permission to resolve a Pause or conclude success. Distinct events can refer to the same decision; suppressing duplicate wakes must not suppress fresh intervention or later turns. [Core contract][core]

## Polling versus MCP Events

The 0.1.14 [MCP HTTP server][http] registers milestone events and supports both protocol revisions `2025-06-18` and `2026-07-28`. This is a shipped source capability, not merely the older [feature discussion](https://github.com/pingdotgg/t3code/discussions/19534). Events are for outside clients, not agent threads. The [event contract][milestones] and [feeder][feeder] define:

| Event | Identity and scope |
| --- | --- |
| `thread.run_settled` | Project, thread and native run ID; completed, failed, interrupted or cancelled. Requires a started and completed run; no never-started cancellation or rolled-back event. |
| `thread.needs_input` | Project, thread and runtime request ID; `user_input` includes MCP elicitation, `approval` includes command/file/permission requests. No run ID in this payload. |
| `thread.input_resolved` | Same request ID and kind; resolved, expired or cancelled. |

Filter by `projectIds` and `threadIds`; subagent children are excluded unless requested. The feeder emits on terminal run updates, not an independent guarantee of queue emptiness, native readiness or all follow-ups finishing. It ignores old transitions on server startup. Events are coarse hints; do not infer an exact run association for a request from timing.

[Milestone transport][events] supports discovery, cursor polling, streaming and verified webhook subscriptions. The event ID derives from the stable milestone ID (run or runtime request plus event type), with the same ID across delivery modes. [Hub][hub] retains 1,000 events and 4,000 dedup IDs in memory; the subscriber backlog is 256. A null cursor starts at the present. Old/foreign-boot cursors, eviction and age filters can truncate replay; stream lag can produce a gap. A restart cannot restore the lost milestone history. Webhooks belong to an outside OAuth client session and end when its access is revoked.

| Approach | Strength | Limitation |
| --- | --- | --- |
| Snapshot polling with read + queue | No subscription infrastructure; current state after reconnect | Can miss transient requests and intermediate turns. Separate reads race. |
| Bounded wait on explicit run | Server waits on committed updates; precise result lookup | Does not monitor all input requests, idle periods, or disappearance continuously. |
| MCP Events poll/stream/webhook | Lower-latency transitions, stable IDs and bounded replay | In-memory history, incomplete event coverage, subscription gaps, no direct Supervisor turn dispatch. |

OpenAI's [MCP Events documentation](https://developers.openai.com/plugins/build/mcp-events) describes webhook receipt and asynchronous ChatGPT wake-up, not native T3 Supervisor wake-up. T3's own protocol supports stream/poll too. A T3 Observer can use these notifications to re-read state and send a native message; no external AI or webhook receiver is needed for the polling baseline.

## Evidence for deterministic CI

Read-only inspection of the installed server's exposed tools and CLI confirmed:

- `t3 --version`: `t3 v0.1.14`.
- `t3 thread show <current-thread> --messages 1 --json` and `t3_thread_read` on this existing research thread: running, matching active/latest IDs, zero pending requests, empty background tasks, not archived, not settled.
- `t3_queue(action: "list", limit: 1)`: `{"items":[],"nextCursor":null}`; `t3_pending_request(action: "list")`: `{"requestIds":[]}`.
- `orchestrator_capabilities` reported thread management, incremental read, cancellation and async polling.

Upstream [orchestration tests][orchestratortests] use provider replay and controlled projections. [Milestone feeder tests][feedertests] use in-memory SQLite and no provider process. [MCP Events tests][eventtests] exercise cursor truncation, stream heartbeats/revocation, callback verification, signed delivery, retry with stable event ID, and cursor advancement. These are test-source findings, not tests executed during this research.

For Runner CI, use a scripted MCP transport and fake clock with these cases:

- Initial idle/readiness; active-to-terminal transition; completed turn with queued, held or background work; background completion generating another turn; read/queue race.
- Pending question vs approval (positive count, empty question list); repeated poll, request resolved, expired or cancelled, waiting with zero requests; no response to native approvals.
- Each terminal run status; exact prior-run result after newer human turn; restarted run ID; bounded history and truncated report; absence of valid Handoff despite completed turn.
- Missing/archived target vs timeout, malformed response, auth failure; expected cleanup vs unexpected disappearance; unsubscribe and revocation.
- Lost launch/send response, same key replay, changed auth scope, accepted-but-queued send, stale duplicate notification, concurrent new run, ordered and out-of-order events, missed milestone after restart and bounded cursor gap. Verify no action from delivery acknowledgement alone.

**Not verified live:** provider-specific fidelity of background work and pending approvals, behavior of an actual idle or held target receiving a wake, outside-client authentication expiry and retry across a new credential, event discovery/delivery on this installed endpoint, subscription restoration after server restart, timing of human/provider races. No public guarantee of durable exactly-once notifications, atomic readiness, or successful model response. CI substitutes establish Runner's handling of the contract, not those runtime properties.

[core]: https://github.com/BuddyLabsCo/issue-runner-core/blob/462e37300ddddad93ef05470e97423190255ef95/docs/terminal-contract.md
[launch]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/apps/server/src/mcp/toolkits/project/tools.ts#L133-L181
[launchhandler]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/apps/server/src/mcp/toolkits/project/handlers.ts#L180-L293
[schema]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/packages/contracts/src/orchestratorMcp.ts
[service]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/apps/server/src/mcp/OrchestratorMcpService.ts
[management]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/apps/server/src/orchestration-v2/ThreadManagementService.ts#L851-L1201
[background]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/packages/shared/src/orchestrationV2PendingBackgroundWork.ts#L52-L130
[handlers]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/apps/server/src/mcp/toolkits/thread/handlers.ts
[threadtools]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/apps/server/src/mcp/toolkits/thread/tools.ts
[access]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/apps/server/src/mcp/McpToolAccess.ts
[registry]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/apps/server/src/mcp/McpSessionRegistry.ts
[oauth]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/apps/server/src/auth/McpOAuth.ts
[overview]: https://github.com/pingdotgg/t3code/blob/main/docs/orchestration-v2/README.md
[http]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/apps/server/src/mcp/McpHttpServer.ts#L1782-L1845
[milestones]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/packages/contracts/src/milestones.ts
[feeder]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/apps/server/src/milestones/OrchestrationMilestones.ts
[events]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/apps/server/src/milestones/MilestoneEvents.ts
[hub]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/apps/server/src/milestones/MilestoneHub.ts
[orchestratortests]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/apps/server/src/mcp/OrchestratorMcpService.test.ts
[feedertests]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/apps/server/src/milestones/OrchestrationMilestones.test.ts
[eventtests]: https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/apps/server/src/milestones/MilestoneEvents.test.ts
