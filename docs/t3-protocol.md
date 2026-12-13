# T3 Code protocol

Native interfaces used by Runner with [T3 Code](https://github.com/pingdotgg/t3code) v0.1.14.

## MCP

[Tool contracts](https://github.com/pingdotgg/t3code/blob/main/packages/contracts/src/orchestratorMcp.ts): Streamable HTTP JSON-RPC, default endpoint `http://127.0.0.1:3773/mcp`. OAuth authorization code with PKCE; scopes `orchestration:read` and `orchestration:operate`. Tool responses use `structuredContent` or JSON in a text result.

| Tool | Parameters used | Purpose |
| --- | --- | --- |
| `orchestrator_capabilities` | Current calling thread | Invoking thread and inherited provider/model/options |
| `t3_project_read` | `projectId` | Project workspace root |
| `t3_project_list` | `limit: 1` | Authorization check |
| `t3_thread_read` | `threadId`, `view`, `runLimit`, `beforePosition` | Thread identity, Project, Worktree, recent Native Turns and paged messages |
| `t3_thread_wait` | `threadId`, exact `runId`, `timeoutMs` | Reconcile historical Native Turn settlement |
| `t3_thread_launch` | `projectId`, `title`, `modelSelection`, `workspaceStrategy`, `clientRequestId` | Create an idle task thread |
| `t3_thread_send` | `threadId`, `message`, `mode: "queue"`, `clientRequestId` | Queue Core messages and Supervisor wakes |
| `t3_thread_interrupt` | `threadId`, exact prior `runId` | Request ordinary interruption during explicit resume |
| `t3_pending_request` | `threadId`, `action: "list"` | List exact pending native user question IDs (`requestIds: string[]`) |
| `t3_queue` | `threadId`, `action: "list"`, `limit: 1` | Check for queued turns |
| `t3_pending_request` | `threadId`, `action: "read"` or `"respond"`, `requestId`, `answers` for respond | Re-read or answer an exact still-pending question |
| `t3_thread_organize` | `threadId`, `action: "unarchive"` or `"archive"` | Reopen or archive threads |
| `t3_thread_update` | `threadId`, `action: "rename"`, `title` | Rename threads |

- Create with `modelSelection: {instanceId, model, options: [{id, value}]}` and `workspaceStrategy: {type: "existing_worktree", worktreePath: cwd}`.
- Resume reopens the exact saved Thread and requests ordinary interruption of its prior active Native Turn, if still active. It accepts an acknowledged request without waiting for termination and preserves queued work.
- Archive and readiness require inactivity, an empty queue, no pending native requests, known background tasks or Thread wait, and a subsequent Thread read.

## Terminal RPC

[Native RPC contract](https://github.com/pingdotgg/t3code/blob/main/packages/contracts/src/rpc.ts): JSON over WebSocket. Requests use `{_tag: "Request", id, tag, payload, headers}`; success is a correlated `Exit` containing `Success`.

| Interface | Parameters used | Purpose |
| --- | --- | --- |
| `t3 thread show` | Current thread ID | Verify local thread |
| `t3 auth session issue` | `terminal:read` for `--read`, `terminal:operate` for Runner launch, both for Observer operations, TTL 5m | Terminal session credential |
| `POST /api/auth/websocket-ticket/rpc` | Bearer credential | WebSocket ticket |
| `terminal.open` | `threadId`, new `terminalId`, `cwd`, `stopOnSettle: false` | Open Runner or Observer Terminal |
| `terminal.write` | `threadId`, `terminalId`, command plus Enter or Ctrl-C | Start or interrupt the exact command |
| `subscribeTerminalMetadata` | Empty payload, initial correlated stream snapshot | Check the exact Terminal and subprocess without opening it |
| `terminal.observe` | `threadId`, `terminalId`, `maxHistoryBytes: 16384` | Read a single snapshot of recent Terminal output |
| `terminal.close` | `threadId`, exact `terminalId`, `deleteHistory: false` | Close an inactive Observer Terminal |

The Terminal helper returns a Terminal ID after submitting the command. Use `--read <terminalId>` with the same Thread, Launch Directory and project key to get JSON with recent `history`, `hasRunningSubprocess` and an optional `error`. Subprocess activity alone cannot confirm Runner initialization or successful delivery.

The installed Terminal helper uses a stable Observer Terminal ID derived from the Recovery Thread. It refuses to open a second Terminal for the same Recovery Thread in the Supervisor. The Observer checks its containing Thread against the expected Supervisor ID before querying native state. For shutdown, the helper checks subprocess inactivity before closing and reconciles the exact Terminal against a fresh metadata snapshot. Missing or uncertain prior state does not prove termination.

## Interaction sequences

### Authorize Runner

```mermaid
sequenceDiagram
    participant R as Runner
    participant U as Browser
    participant T as Native T3
    R->>T: POST /oauth/mcp/register
    T-->>R: Client ID
    R->>U: Authorization URL (PKCE)
    U->>T: Approve access
    T-->>U: Loopback redirect
    U->>R: Code, state, issuer
    R->>T: POST /oauth/mcp/token
    T-->>R: Access token, scope, expiry
    R->>T: t3_project_list (limit 1)
    T-->>R: Projects
```

### Launch a Supervisor from the companion Skill

```mermaid
sequenceDiagram
    participant S as Companion Skill
    participant T as Native T3
    participant P as Supervisor
    S->>T: orchestrator_capabilities, t3_thread_read, t3_project_read
    T-->>S: Owning Project and workspace root
    Note over S: Update issueList as needed and choose the CLI selector
    S->>T: t3_thread_launch (root, full Supervisor instructions, role directory, task details and command)
    T-->>S: Supervisor Thread receipt
    T->>P: Initial Native Turn
    Note over P: Before each launch or restart, verify repository, checkout and issueList (if expectedIssueList is provided). Stop on mismatch.
    P->>T: Open dedicated integrated Terminal (stopOnSettle: false)
    P->>T: Verify Terminal identity and start Runner
    P->>T: Read Terminal metadata and output by Thread and Terminal ID
    Note over P,T: After 10 seconds without CLI errors, stop waiting and leave Runner running
```

### Create a task thread and submit an Assignment

```mermaid
sequenceDiagram
    participant P as T3 Adapter
    participant T as Native T3
    P->>T: t3_project_list (limit 1)
    T-->>P: Projects
    P->>T: t3_thread_read (T3CODE_THREAD_ID)
    T-->>P: Exact Thread and Project ID
    P->>T: t3_project_read (projectId)
    T-->>P: Project and workspace root
    Note over P: Verify Core's canonical stage Worktree belongs to the Project
    P->>T: t3_thread_launch (existing_worktree, no message)
    T-->>P: threadId, projectId, matching modelSelection, runId and status null
    P->>T: t3_thread_read (launched threadId)
    T-->>P: Exact idle top-level Thread, Worktree, title and model
    Note over P: Return threadId to Core as nativeSessionReference
    P->>T: t3_thread_read (owned threadId)
    T-->>P: Verified identity and Worktree
    P->>T: t3_thread_send (threadId, mode queue)
    T-->>P: threadId, messageId, runId, native run status, started or queued
    Note over P,T: Delivery acknowledgement, not task completion
```

### Resume a native thread

```mermaid
sequenceDiagram
    participant P as T3 Adapter
    participant T as Native T3
    P->>T: t3_thread_read (saved threadId)
    T-->>P: Project, Worktree, Native Turn status
    Note over P: Verify exact identity and canonical Worktree
    P->>T: t3_queue (list, limit 1)
    T-->>P: Queue snapshot (preserved)
    P->>T: t3_thread_read (same threadId)
    T-->>P: Revalidated thread
    opt Archived
        P->>T: t3_thread_organize (unarchive)
        T-->>P: Acknowledgement
    end
    opt Prior Native Turn still active
        P->>T: t3_thread_interrupt (exact runId, ordinary)
        T-->>P: Interruption acknowledgement
    end
    opt Title differs
        P->>T: t3_thread_update (rename)
        T-->>P: Acknowledgement
    end
```

### Observe Worker settlement

Core subscribes before submitting an Assignment. The Adapter polls the Thread and correlates acknowledged native run IDs with the latest Native Turn. It retains terminal evidence even while a newer Turn is active or blocked.

[T3 0.1.14 returns recent runs in descending ordinal order](https://github.com/pingdotgg/t3code/blob/c0eed7328db2609e5a535be704e90638aef1c111/apps/server/src/mcp/OrchestratorMcpService.ts#L3746). If the total run count exceeds 50 and a complete 50-run window omits an unconfirmed submission, the Adapter requests its exact run with a short, abortable `t3_thread_wait`. A matching terminal result establishes settlement; the oldest returned ordinal bounds the missing run's ordinal. Missing, timed-out, mismatched or nonterminal results leave readiness unconfirmed.

Before emitting `input_ready`, the Adapter checks the queue and re-reads the Thread in the messages view. It follows decreasing `beforePosition` cursors until it establishes the relevant Turn's final reply, prompt or history boundary. Each page must still confirm the same settled Turn.

Initial idle state, unacknowledged submissions, pending work and a final reply starting with `[action required]` suppress readiness. A failed or interrupted relevant Turn can still be ready. Core alone checks Handoff evidence and applies recovery and correction limits.

Pending request counts trigger a native question list lookup, not an assumption that the Worker needs an answer. Only listed user question IDs and confirmed action-required replies wake the Supervisor. The Adapter deduplicates each question or Turn within the Session and continues polling independently of notification delivery. Native question lists do not identify the associated Turn; the notification leaves that association unknown. When available, the latest acknowledged Core submission includes its Core message and Assignment IDs, plus the native message and run IDs. These identify the submission, not the origin of a later blocker. The Supervisor rechecks current native state before answering or queueing a continuation. Separate reads and sends cannot atomically prevent a concurrent human Turn.

The Adapter emits `session_closed` for confirmed disappearance or unexpected archival, not for query or authorization failures. Polling reconciles temporary failures; revocation, unsubscribe and disposal stop observation without archiving retained Threads. Separate state and queue reads cannot guarantee an atomic readiness lock against concurrent human input.

### Archive a task thread

```mermaid
sequenceDiagram
    participant P as T3 Adapter
    participant T as Native T3
    P->>T: t3_thread_read (owned threadId)
    alt Already archived or thread_not_found
        T-->>P: Archived state or not found
    else Present and unarchived
        T-->>P: Thread state
        Note over P: Verify Worktree and require inactivity
        P->>T: t3_queue (list, limit 1)
        T-->>P: Empty queue
        P->>T: t3_thread_read (same threadId)
        T-->>P: Revalidated thread
        opt Still present and unarchived
            P->>T: t3_thread_organize (archive)
            T-->>P: Acknowledgement
        end
    end
```

### Handle uncertain create/send requests

For Worker launches, the Adapter uses a unique `clientRequestId` for each attempt and includes it in failure diagnostics. For Worker submissions, it uses Core's `messageId` as the T3 request key and tracks the returned native message and run IDs separately. A missing or invalid Worker receipt fails the operation without automatic replay.

Each Supervisor wake uses its own `clientRequestId`. For these wakes only, the Adapter retries a transient connection failure, timeout or temporary server outage once using the same `clientRequestId`, target and message. Replay requires the same saved access token and authorization scope. Permanent rejections and invalid returned receipts do not trigger replay. A receipt acknowledges submission, not execution. The Adapter logs final notification failures in Runner's Terminal without interrupting Core.

Core owns Assignment and Handoff verification, Pauses, recovery and stage Worktree cleanup. The Adapter retains unverified or busy Worker resources for Core and the Supervisor to reconcile. Disposing the Adapter does not archive Threads or delete Worktrees.


### Observe a Recovery Thread

The Observer is a separate CLI process in the Supervisor's dedicated Terminal. It reads the containing Supervisor and native Project, verifies the configured checkout and repository, then binds the exact Recovery Thread and initial Native Turn.

```mermaid
sequenceDiagram
    participant O as Observer
    participant T as Native T3
    participant S as Supervisor
    O->>T: t3_thread_read (Recovery, activity)
    opt Initial Turn missing from recentRuns
        O->>T: t3_thread_wait (exact initial run, 250 ms)
    end
    alt Pending native question
        O->>T: t3_pending_request (list)
        T-->>O: Exact requestIds
        O->>T: t3_thread_send (queue wake to Supervisor)
        T-->>S: Native question wake
    else Quiescent terminal Turn
        O->>T: t3_queue (list)
        O->>T: t3_thread_read (confirm)
        O->>T: t3_thread_send (queue wake to Supervisor)
        T-->>S: Turn settlement wake
    end
```

Poll every five seconds; retry failed queries after ten seconds. A settlement requires a terminal Native Turn, empty queue, no pending requests or known background work, and a confirming Thread read. The pending-request list returns user question IDs, not approval requests. Associate a Native Turn only when the activity item explicitly identifies both the request and run.

Wakes contain the Recovery Thread ID, native link (or `null` when unavailable), observed status, and exact run or request ID. The Supervisor reads the Recovery Thread by ID and decides the next step. Deduplicate per Observer by notification kind and run or request ID. The existing bounded notification retry uses the same request key. A receipt acknowledges submission only. Log confirmed disappearance or archival in the Observer Terminal without sending a wake or changing Thread history.
