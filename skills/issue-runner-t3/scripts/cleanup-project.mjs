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
  if (
    !lstatSync(projectDirectory).isDirectory() ||
    !lstatSync(configPath).isFile() ||
    !lstatSync(join(projectDirectory, "prompts")).isDirectory()
  )
    throw new Error(
      "Expected an owning Project directory with config.yaml and prompts, not symbolic links.",
    );
  configDocument(readFileSync(configPath, "utf8"), checkout, repository);
  const entries = () =>
    readdirSync(projectDirectory)
      .filter((name) => !["config.yaml", "prompts"].includes(name))
      .sort();
  const plan = { status: "plan", projectDirectory, entries: entries() };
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
