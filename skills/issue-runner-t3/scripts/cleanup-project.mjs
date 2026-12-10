import { lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { configDocument, projectIdentity } from "./project-config.mjs";

function cleanup({
  project,
  thread,
  launchDirectory,
  approvedPlan,
  runnerStopped,
}) {
  const { checkout, repository, projectKey } = projectIdentity(project, thread);
  if (!isAbsolute(launchDirectory))
    throw new Error("Launch Directory must be absolute.");
  const projectDirectory = join(launchDirectory, projectKey);
  const configPath = join(projectDirectory, "config.yaml");
  const preserved = ["config.yaml", "prompts"];
  if (!lstatSync(projectDirectory).isDirectory())
    throw new Error(
      "Expected an owning Project directory, not a symbolic link.",
    );
  const entries = () => {
    const names = readdirSync(projectDirectory);
    // Filesystem lookup may accept a different case than readdir reports.
    if (!preserved.every((name) => names.includes(name)))
      throw new Error(
        "Project config.yaml and prompts must use exact casing before cleanup.",
      );
    return names.filter((name) => !preserved.includes(name)).sort();
  };
  const plan = { status: "plan", projectDirectory, entries: entries() };
  if (
    !lstatSync(configPath).isFile() ||
    !lstatSync(join(projectDirectory, "prompts")).isDirectory()
  )
    throw new Error(
      "Expected an owning Project directory with config.yaml and prompts, not symbolic links.",
    );
  configDocument(readFileSync(configPath, "utf8"), checkout, repository);
  if (approvedPlan === undefined && runnerStopped === undefined) return plan;
  if (runnerStopped !== true || !isDeepStrictEqual(approvedPlan, plan))
    throw new Error(
      "Confirm Runner has stopped and approve the current Project deletion list.",
    );
  for (const name of plan.entries)
    rmSync(join(projectDirectory, name), { recursive: true });
  if (entries().length) throw new Error("Project state remains after cleanup.");
  return { ...plan, status: "cleaned" };
}

try {
  const request = JSON.parse(readFileSync(process.argv[2] ?? 0, "utf8"));
  console.log(JSON.stringify(cleanup(request), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
