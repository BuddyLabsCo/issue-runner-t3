# Deliver a task

For a restart, recover the existing Delivery Task and its original selection. Confirm that the previous Runner process exited and address any fault before starting a replacement. Carry the same scope, command and configuration checks into the Supervisor selection below.

## Prepare delivery

Require Full Access and resolve the [Project parameters](project.md). Verify `<launchDirectory>/<projectKey>/config.yaml` matches `<repository>`, `<checkout>` and the effective `<mcpUrl>`. Stop on mismatch or missing config or required prompts.

- `scope` — Selected Issues, Parent and children, or documentation target, including the user's merge preferences.
- `selector` — CLI arguments for `<scope>` from the table. Substitute the actual Issue numbers.
- `expectedIssueList` — The exact `issueList` required by `<scope>` in the table, including `[]`. Omit this field from the Supervisor YAML for rows marked `Preserve`.
- `runnerCommand` — `issue-runner-t3 run --project=<projectKey> <selector>`. For manual PR review, use `--no-auto-merge` with `--issue <number>` or `--document` and reject all other selectors.

Update only `issueList` as shown.

| Selected work | Selector | `issueList` |
| --- | --- | --- |
| One Issue | `--issue 42` | Preserve |
| Independent Issues | `--issue` | Set to `[42, 43]` |
| All eligible children | `--parent 42` | Clear to `[]` |
| Specific children | `--parent 42` | Set to `[43, 44]` |
| Standalone documentation | `--document` | Preserve |

## Choose the Supervisor Thread

Use the first applicable rule for both manual and automatic delivery.

1. Honor an explicit request to use the current Thread or open a new top-level Thread. This takes precedence for restarts too.
2. For a requested restart in this Delivery Task's existing Supervisor Thread, reuse it.
3. Determine the current Thread's context usage. Reuse the Thread below 50,000 tokens. Open a new top-level Thread at 50,000 tokens or above, or when you cannot determine the usage reliably.

Resolve `referencesDirectory` to the absolute directory containing this file and `supervisor.md`. Use the following task context.

```yaml
referencesDirectory: <referencesDirectory>
scope: <scope>
expectedIssueList: <expectedIssueList>
projectId: <projectId>
repository: <repository>
checkout: <checkout>
launchDirectory: <launchDirectory>
runnerCommand: <runnerCommand>
dispatchThreadId: <dispatchThreadId>
```

- **Current Thread.** Record the resolved task context here and follow [supervisor.md](supervisor.md) directly. Omit `dispatchThreadId` for a new Delivery Task. On an in-place restart, retain the existing task's `dispatchThreadId`, if present.
- **New top-level Thread.** Set `dispatchThreadId` to the exact ID of this Thread. Call `t3_thread_launch` once with `projectId: <projectId>`, `workspaceStrategy: {type: "root"}` and `runtimeMode: "full-access"`. Omit `modelSelection` and `delegatedFrom`. Set `message` to [supervisor.md](supervisor.md) verbatim followed by the resolved YAML. Report the Supervisor's native link, selection and absolute links to the config and required prompts, then end this Turn.
