# Code architecture

This map describes where code belongs. The [Core integration contract](https://github.com/BuddyLabsCo/issue-runner-core/blob/main/docs/terminal-contract.md) defines the Platform Adapter interface; the [T3 protocol](t3-protocol.md) describes native calls and interaction sequences.

## Directory map

```text
/
|-- src/
|   |-- cli.ts                 # Executable and Core integration
|   |-- adapter.ts             # Native T3 Platform Adapter
|   |-- model-selection.ts     # Worker profile command parsing
|   |-- observer.ts            # Independent Recovery Thread observation
|   |-- native-thread.ts       # Shared native Thread queries and validation
|   |-- authorization.ts       # MCP transport and authorization checks
|   |-- credentials.ts         # Endpoint and credential storage
|   `-- oauth.ts               # Browser sign-in flow
|-- templates/                 # CLI notification templates
|-- skills/issue-runner-t3/     # Setup, init and Supervisor delivery
|   |-- references/            # Skill instructions and Agent roles
|   `-- scripts/               # T3 integrated Terminal operations
|-- scripts/release/           # Release proposal, validation and publication
|-- test/                      # CLI, adapter, Skill and release tests
|   |-- fixtures/              # Native protocol and external command substitutes
|   `-- release/               # Release script and workflow tests
|-- docs/                      # Project documentation
|   `-- agents/                # Repository instructions for Agents
`-- dist/                      # Generated JavaScript
```

## Module ownership

| Owner | Responsibility |
| --- | --- |
| `src/cli.ts` | Handle T3 authorization and Observer commands. Delegate all other commands to Core's public `runCli`, including shared stdio MCP without a per-Run Adapter. |
| `src/adapter.ts` | Implement Core's Platform Adapter contract. Own Session handles, Project and Thread identity, start/resume mapping, message delivery and archival. Initialize T3 authorization and native context only for a Run. |
| `src/model-selection.ts` | Parse typed Worker start commands for the Adapter. |
| `src/observer.ts` | Poll one Recovery Thread independently of Runner and notify its Supervisor. |
| `src/native-thread.ts` | Share Thread identity, readiness, queue queries and receipt validation between the Adapter and Observer. |
| `src/authorization.ts` | Connect to the MCP endpoint, make authenticated tool calls, validate authorization and handle cancellation, timeouts and rejections. |
| `src/credentials.ts` | Normalize endpoint URLs, store credentials privately per endpoint, and enforce token expiry and granted scope. |
| `src/oauth.ts` | Implement OAuth client registration, PKCE, browser authorization, loopback callback and token exchange. Pass the resulting credential to the credential store. |
| `templates/` | Ship notification templates for the Adapter and Observer with the CLI. Keep `skills/` dedicated to files used by the Skill. |
| `skills/issue-runner-t3/` | Route explicit commands to `references/manual.md` and AI-initiated delivery to `references/automatic.md`. Both use `references/run.md` to launch a Supervisor with the profile in `references/supervisor.md`. |
| `skills/issue-runner-t3/scripts/launch-terminal.mjs` | Operate Runner and Observer Terminals through T3 Terminal RPC. |
| `scripts/release/` | Prepare release proposals, validate packed artifacts, publish releases and recover incomplete publication stages. GitHub Actions supplies event identity and credentials. |
| `test/` | Verify installed CLI behavior, the adapter contract and Skill helpers. Keep simulated external interfaces under `fixtures/`. |
| `test/release/` | Verify workflow configuration and release-script behavior using disposable Git repositories and GitHub/npm substitutes in `test/fixtures/`. |
| `docs/` | Explain the architecture and native protocol. Keep Agent instructions under `docs/agents/`. |
| Core | Own Issue selection and Batches, Worktrees, Assignment dispatch, checkpoints, handoff verification, GitHub operations and integration. Own recovery wording, stale-Assignment rejection and serialized input. |

Keep T3-specific behavior in the T3 Platform Adapter or Skill. Shared workflow policy belongs to Core. Build output under `dist/` is generated from `src/`, not edited directly.
