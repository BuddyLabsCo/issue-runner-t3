# Clean up Project state

1. Require Full Access. Verify the [Project](project.md) at `<launchDirectory>/<projectKey>` lies directly under `<launchDirectory>` and its config matches `<repository>` and `<checkout>`. Preserve `config.yaml` and all of `prompts/`. Require exact casing, correct file types and no links or junctions at these paths.
2. Show the absolute path and all other top-level entries, including hidden ones. Have the user confirm Runner has stopped and approve the exact list. Never stop Runner.
3. Recursively delete only approved entries without following symbolic links or junctions. Verify and report the result.
