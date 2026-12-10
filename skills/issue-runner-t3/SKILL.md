---
name: issue-runner-t3
description: Deliver authorized GitHub Issues or standalone documentation through Issue Runner in T3 Code. Invoke proactively for an authorized Delivery Task or explicitly with $issue-runner-t3 run. Also use for setup, init, upgrade, and cleanup.
---

# Issue Runner for T3 Code

Prepare the Runner host and Project, then launch an independent Supervisor for an authorized Delivery Task. Explicit and proactive run invocation follow the same workflow.

## Prepare project parameters (except upgrade)

- `checkout`: absolute T3 project root, not the current Worktree. Resolve via `orchestrator_capabilities` (`parentThreadId`) → `t3_thread_read` (`thread.projectId`) → `t3_project_read` (`workspaceRoot`) and verify it is a Git checkout.
- `repository`: GitHub `owner/repo` from `git remote get-url origin` in `checkout`; strip `.git` and redact credentials.
- `projectKey`: repository name, e.g. `widget-api` for `acme/widget-api`.
- `threadId` (`run` only): `parentThreadId` from `orchestrator_capabilities`. Verify the returned Thread ID and Project ID, and retain the capabilities, Thread and Project records for preparation.
- `launchDirectory` (`init`, `run`, and `cleanup` only): absolute path to `~/.issue-runner-t3/runner`. Create it if missing for `init` only. A Run requires a preconfigured Project.
- `mcpUrl` (`setup` and `init` only): the current T3 Server's [MCP URL](https://github.com/BuddyLabsCo/issue-runner-t3/blob/main/README.md#mcp-url). Ask the operator if it cannot be determined.
- `agentStart` (`init` only): `t3 start --provider <instance-id> --model <model> [--option <id>=<value>]` from `orchestrator_capabilities` (`inheritedProviderInstanceId`, `inheritedModel`, `inheritedOptions`). Require `canRunChildTask: true` and advertised values. Omit `--option` if no reasoning option is selected; resolve ambiguous or invalid selections with the operator.

If a required parameter is missing, ambiguous, or invalid, resolve it before `init`, `run`, or `cleanup`. For `setup`, report gaps and continue independent checks.

## `$issue-runner-t3 setup`

1. Check the [Issue Runner T3 prerequisites](https://github.com/BuddyLabsCo/issue-runner-t3/blob/main/README.md#prerequisites) without making changes, using `mcpUrl` where applicable. Report gaps and unverified permissions. Flag the legacy `issue-runner-t3` npm package for removal if installed globally.
2. Get the operator's approval for repairs and sign-ins, then address each reported gap in turn.
3. Recheck and report remaining blockers. Offer `init` when setup is ready.

## `$issue-runner-t3 upgrade`

1. Check latest `issue-runner-agent-t3`, both global packages, CLI links and Skill against the installed latest bundle if available.
2. If changes are needed, show version/actions. Require approval and confirmation all Runner processes stopped; do not inspect or terminate them.
3. Uninstall global legacy `issue-runner-t3` if present; install approved exact version globally if needed, including after legacy removal or broken CLI links. Replace the invoked Skill with the bundled Skill.
4. Stop on failure and report completed/failed actions.

## `$issue-runner-t3 init`

1. If `<launchDirectory>/<projectKey>/config.yaml` exists, provide clickable absolute file links in the chat for `config.yaml` and each existing User Prompt (`prompts/implement.md`, `prompts/review.md`, `prompts/documentation.md`). Report any missing User Prompts and stop without modifying existing files.
2. Run `issue-runner-t3 init --project <projectKey>` from `launchDirectory`, passing `--mcp-url <mcpUrl>` for a nondefault endpoint. If initialization fails, report the error and stop. Leave all files as they are.
3. Fill in `config.yaml` using the prepared parameters. Leave all other defaults and comments unchanged.
   ```yaml
   repository: <repository>
   checkout: <checkout>
   issueLabel: ""
   tracker:
     reservationLabel: t3:reserved
   ```
   Apply the following to all five profiles under `agents` (`implement`, `review`, `ciRepair`, `conflictRepair`, `documentation`):
   ```yaml
   agent: t3
   start: <agentStart>
   resume: 't3 resume {sessionref}'
   ```
4. Confirm these workflow settings, individually and in order, explaining the [Core workflow](https://github.com/BuddyLabsCo/issue-runner-core/blob/main/README.md#workflow-overview). Write the agreed values after each choice:
   - **Documentation Maintenance:** a Batch that delivers an Issue with the trigger label creates a Maintenance Ticket. Ask whether to enable it. If enabled, show and confirm `maintenanceTicket.title`, `.body`, `.label` and `workflow.docMaintainTriggerLabel`; all must be nonempty. If declined, retain the template defaults (empty trigger label).
   - **Review:** independent Review of implementation, with findings repaired in the original conversation. Set `workflow.review` to the choice. If enabled, confirm `workflow.maxReviewRounds` (positive integer, default 2).
   - **Batch size:** confirm `maxBatchSize`, the maximum number of Issues per Batch (positive integer, default 2).
   - **Administrator merge bypass:** set `codeHost.adminMerge` to the choice. Explain that GitHub still enforces the account's bypass permissions.
5. Link the completed `config.yaml` using an absolute local Markdown link. Apply requested corrections, revalidate the settings and wait for approval before moving on.
6. Present the generated User Prompts individually with their content and absolute local Markdown links. Confirm `prompts/implement.md` first. Confirm `prompts/review.md` only if Review is enabled, and `prompts/documentation.md` only if automatic Documentation Maintenance is enabled. Apply and confirm each prompt's edits before advancing.
7. Report `launchDirectory`, `projectKey`, and that `$issue-runner-t3 run` is available.

## `$issue-runner-t3 run`

1. Identify the authorized Delivery Task from the conversation. Require Full Access and a verified owning Project, even when invoked from a Worktree. Resolve ambiguity or a change to delivery scope with the human. Do not request a second approval for authorized delivery, config edits, or Supervisor launch.
2. Inspect the Project config and User Prompts. Verify repository and checkout identity. Read the installed Core configuration template and applicable documentation to identify supported settings and defaults. The T3 endpoint is `platformAdapter.mcpUrl` in Core 2.0 (`terminalPlugins.mcpUrl` in Core 1.x), defaulting to `http://127.0.0.1:3773/mcp`. Stop on missing prerequisites or unresolved mismatches.
3. Decide which supported config settings to change within the authorized Delivery Task, including Worker profiles and workflow settings. Preserve unrelated settings, repository/checkout identity and User Prompts. Do not expand the authorized delivery scope through settings, selection, or merge flags. Prepare the revised YAML as a draft without writing the Project file. Check the final Worker profiles against advertised T3 providers, models and options; query `orchestrator_capabilities` with a search if the catalog is incomplete. Leave `issueList` to the selection below.

| Requested work | Selection JSON | `issueList` effect | Core selector |
| --- | --- | --- | --- |
| One Issue | `{"kind":"issue","issue":42}` | Preserve | `--issue 42` |
| Multiple independent Issues | `{"kind":"issues","issues":[42,43]}` | Set list | `--issue` |
| All eligible children | `{"kind":"parent","parent":42}` | Clear to `[]` | `--parent 42` |
| Specific children | `{"kind":"children","parent":42,"issues":[43,44]}` | Set list | `--parent 42` |
| Standalone documentation | `{"kind":"document"}` | Preserve | `--document` |

Add `"noAutoMerge": true` to the selection only for a single numbered Issue or standalone documentation when manual PR review is authorized.

4. Run the installed package's [preparation helper](scripts/prepare-delivery.mjs) using Node. Locate the matching npm bundle under `npm root -g` (`issue-runner-agent-t3/skills/issue-runner-t3`), not a copied Skill directory without the package's dependencies. Supply a JSON file as the sole argument (or JSON on stdin). Include `project` from `t3_project_read`, `thread` from `t3_thread_read` (the nested Thread record), `capabilities` from `orchestrator_capabilities` (including the advertised selections for all configured Workers), absolute `launchDirectory`, and `selection` from the table. If changing config settings, also include `originalConfigYaml` (the exact originally read text) and `configYaml` (the revised YAML text). The helper verifies the owning checkout, requested Issues and specific Parent membership with read-only GitHub queries. Before writing, it validates the exact effective YAML and required prompts through the installed Core loader in a temporary Project, validates each configured Worker against the advertised capabilities, and checks outside-client authorization by reading the exact invoking Thread and owning Project identity at the effective endpoint. Only then does it save the config and return native launch arguments. Core owns eligibility and execution. Stop on any failure; do not launch an unverified task. Remove any temporary request file after preparation.
5. Review the returned effective configuration, command, and scope. Invoke native `t3_thread_launch` with the returned JSON arguments. It includes the complete installed [Supervisor role](references/supervisor.md), task context and effective configuration, `projectId` of the owning Project, `workspaceStrategy: {type: "root"}`, and Full Access. Omit `modelSelection` so the Supervisor inherits your selection. Do not use a subagent, create a Worktree, or launch Runner in this conversation. On an uncertain launch receipt, reconcile the exact request using its returned `clientRequestId` rather than creating another Supervisor.
6. Verify the acknowledged Supervisor Thread belongs to the owning Project and has no Worktree. Report its native link, the selection and changed settings, and absolute links to the config and relevant User Prompts. Return to the original task without waiting for Runner or joining the Supervisor's Native Turn. The Supervisor handles its own Terminal launch and subsequent events.

## `$issue-runner-t3 cleanup`

Verify the Project directory `<launchDirectory>/<projectKey>` matches the current repository and checkout. Show the deletion list and ask the operator to confirm Runner is stopped and approve cleanup. Recursively delete all entries, including hidden files, except `config.yaml` and `prompts/`, without following symbolic links. Verify and report the result.
