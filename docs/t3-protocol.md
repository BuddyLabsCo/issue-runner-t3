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
    S->>S: Update issueList if needed and select the CLI command
    S->>T: t3_thread_launch (root, Supervisor instructions,<br/>role directory, task and command)
    T-->>S: Supervisor Thread receipt
    T->>P: Initial Native Turn
    loop Each launch or restart
        P->>P: Verify repository and checkout<br/>Compare issueList if expectedIssueList is set
        break Any mismatch
            P->>P: Stop before launch
        end
        P->>T: Open Terminal (stopOnSettle: false)
        P->>T: Verify Terminal identity and start Runner
        loop Watch startup for 20 seconds or until a CLI error
            P->>T: Read metadata and output by Thread and Terminal ID
        end
        Note over P,T: Leave Runner running after the startup check
    end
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

```mermaid
sequenceDiagram
    participant C as Core
    participant A as T3 Adapter
    participant T as Native T3
    C->>A: Subscribe before submitting the Assignment
    loop While subscribed
        A->>T: t3_thread_read (activity)
        break Thread missing or archived
            A-->>C: session_closed
        end
        alt Query or authorization failure
            A->>A: Retry on the next poll
        else Verified Worker Thread
            T-->>A: Recent Turns, newest first
            A->>A: Remember settled submissions by runId
            opt Pending requests
                A->>T: t3_pending_request (list)
                T-->>A: User question IDs only
                loop Each new question ID in this Session
                    A-)T: Queue Supervisor wake (requestId, nativeRunId null)
                end
            end
            opt Latest submission acknowledged and Thread quiescent
                A->>A: Confirm Worker readiness
            end
        end
    end
    Note over A,T: Revocation, unsubscribe or disposal stops polling without archiving
```

### Confirm Worker readiness

```mermaid
sequenceDiagram
    participant C as Core
    participant A as T3 Adapter
    participant T as Native T3
    opt Over 50 Turns and a submission missing from the latest 50
        A->>T: t3_thread_wait (one missing runId per poll, 250 ms)
        opt Matching terminal result
            A->>A: Bound its ordinal below the oldest returned Turn
        end
    end
    break Any submission still unsettled or unconfirmed
        A->>A: Wait for the next poll
    end
    A->>T: t3_queue (list, limit 1)
    T-->>A: Empty queue
    loop Until the final reply, prompt or history boundary
        A->>T: t3_thread_read (messages, decreasing beforePosition)
        T-->>A: Message page
        break Turn changed, new submission or incomplete evidence
            A->>A: Wait for the next poll
        end
    end
    alt Final reply starts with [action required]
        A-)T: Queue Supervisor wake once per runId in this Session
    else New settled Turn, including failure or interruption
        A-->>C: input_ready
        C->>C: Verify Handoff and enforce recovery and correction limits
    end
```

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

```mermaid
sequenceDiagram
    participant C as Core
    participant A as T3 Adapter
    participant T as Native T3
    alt Launch Worker
        A->>T: t3_thread_launch (fresh clientRequestId)
    else Submit Assignment
        A->>T: t3_thread_send (clientRequestId = Core messageId)
    end
    alt Valid receipt
        T-->>A: Thread ID or native message and run IDs
    else Missing or invalid receipt
        A-->>C: Fail with request ID, no replay
        Note over C,A: Retain uncertain Threads and Worktrees for reconciliation
    end
```

### Deliver a Supervisor wake

```mermaid
sequenceDiagram
    participant N as Adapter or Observer
    participant T as Native T3
    participant S as Supervisor
    N->>T: t3_thread_send (queue, fresh clientRequestId)
    opt Transient failure or timeout with unchanged token and scope
        N->>T: Retry once with the same ID, target and message
    end
    alt Valid receipt
        T-->>N: Submission acknowledged
        T-->>S: Deliver wake when scheduled
        S->>T: Recheck current state before acting
        Note over S,T: Human input can arrive between the read and the response
    else Rejection, invalid receipt or final failure
        N->>N: Log in Terminal and let Core continue
    end
```

### Observe a Recovery Thread

```mermaid
sequenceDiagram
    participant S as Supervisor
    participant O as Observer
    participant T as Native T3
    S->>O: Start in dedicated Terminal<br/>(Recovery threadId, initial runId)
    O->>T: t3_thread_read (Supervisor), t3_project_read
    O->>O: Verify Supervisor, checkout and repository
    loop Every 5 seconds, 10 seconds after a query failure
        O->>T: t3_thread_read (Recovery, activity)
        break Thread missing or archived
            O->>O: Log and exit without a wake
        end
        opt Initial Turn missing from recentRuns
            O->>T: t3_thread_wait (initial runId, 250 ms)
        end
        alt Pending requests
            O->>T: t3_pending_request (list)
            T-->>O: User question IDs only
            O->>T: Queue wake per new requestId<br/>Include runId only if activity links it
        else Initial Turn settled and Thread quiescent
            O->>T: t3_queue (list)
            T-->>O: Empty queue
            O->>T: t3_thread_read (confirm same settled Turn)
            O->>T: Queue wake for initial and latest Turns, once per runId
        end
        opt Wake delivered
            T-->>S: threadId, link or null, status and event ID
            S->>T: Read Recovery Thread by ID
        end
    end
```
