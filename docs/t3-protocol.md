# T3 Code protocol

Native interfaces used by Runner with [T3 Code](https://github.com/pingdotgg/t3code) v0.1.11.

## MCP

[Tool contracts](https://github.com/pingdotgg/t3code/blob/main/packages/contracts/src/orchestratorMcp.ts): Streamable HTTP JSON-RPC, default endpoint `http://127.0.0.1:3773/mcp`. OAuth authorization code with PKCE; scopes `orchestration:read` and `orchestration:operate`. Tool responses use `structuredContent` or JSON in a text result.

| Tool | Parameters used | Purpose |
| --- | --- | --- |
| `orchestrator_capabilities` | Current calling thread | Invoking thread and inherited provider/model/options |
| `t3_project_read` | `projectId` | Project workspace root |
| `t3_project_list` | `limit: 1` | Authorization check |
| `t3_thread_read` | `threadId` | Thread identity, Project, Worktree and Native Turn status |
| `t3_thread_launch` | `projectId`, `title`, `modelSelection`, `workspaceStrategy`, `clientRequestId` | Create an idle task thread |
| `t3_thread_send` | `threadId`, `message`, `mode: "queue"`, `clientRequestId` | Queue Core messages |
| `t3_queue` | `threadId`, `action: "list"`, `limit: 1` | Check for queued turns |
| `t3_thread_organize` | `threadId`, `action: "unarchive"` or `"archive"` | Reopen or archive threads |
| `t3_thread_update` | `threadId`, `action: "rename"`, `title` | Rename threads |

- Create with `modelSelection: {instanceId, model, options: [{id, value}]}` and `workspaceStrategy: {type: "existing_worktree", worktreePath: cwd}`.
- Resume/archive require `activeRunId: null`, an inactive status (`idle`, `completed`, `failed`, `cancelled`, `interrupted`, `rolled_back`) and an empty queue (`items: []`, `nextCursor: null`).
- Archive also requires no pending native requests, known background tasks or Thread wait.

## Terminal RPC

[Native RPC contract](https://github.com/pingdotgg/t3code/blob/main/packages/contracts/src/rpc.ts): JSON over WebSocket. Requests use `{_tag: "Request", id, tag, payload, headers}`; success is a correlated `Exit` containing `Success`.

| Interface | Parameters used | Purpose |
| --- | --- | --- |
| `t3 thread show` | Current thread ID | Verify local thread |
| `t3 auth session issue` | `terminal:operate`, TTL 5m | Terminal session credential |
| `POST /api/auth/websocket-ticket/rpc` | Bearer credential | WebSocket ticket |
| `terminal.open` | `threadId`, new `terminalId`, `cwd`, `stopOnSettle: false` | Open Runner terminal |
| `terminal.write` | `threadId`, `terminalId`, Runner command plus Enter | Start Runner |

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
    Note over S: Verify selection and prepare effective config
    S->>T: t3_thread_launch (root, role and task context)
    T-->>S: Supervisor Thread receipt
    T->>P: Initial Native Turn
    P->>T: Open dedicated integrated Terminal (stopOnSettle: false)
    P->>T: Verify Terminal identity and start Runner
    Note over P,T: Observe exact Terminal for five seconds
    Note over P,T: End Turn; Runner stays alive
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
    Note over P: Require exact identity and inactive Native Turn
    P->>T: t3_queue (list, limit 1)
    T-->>P: Empty queue
    P->>T: t3_thread_read (same threadId)
    T-->>P: Revalidated thread
    opt Archived
        P->>T: t3_thread_organize (unarchive)
        T-->>P: Acknowledgement
    end
    opt Title differs
        P->>T: t3_thread_update (rename)
        T-->>P: Acknowledgement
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

For Worker launches, the Adapter uses a unique `clientRequestId` for each attempt and includes it in failure diagnostics. For Worker submissions, it uses Core's `messageId` as the T3 request key and tracks the returned native message and run IDs separately. A missing or invalid Worker receipt fails the operation without automatic replay.

Each Supervisor wake uses its own `clientRequestId`. For these wakes only, the Adapter retries a transient connection failure, timeout or temporary server outage once using the same `clientRequestId`, target and message. Replay requires the same saved access token and authorization scope. Permanent rejections and invalid returned receipts do not trigger replay. A receipt acknowledges submission, not execution. The Adapter logs final notification failures in Runner's Terminal without interrupting Core.

Core owns Assignment and Handoff verification, Pauses, recovery and stage Worktree cleanup. The Adapter retains unverified or busy Worker resources for Core and the Supervisor to reconcile. Disposing the Adapter does not archive Threads or delete Worktrees.
