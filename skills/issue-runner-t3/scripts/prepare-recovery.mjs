import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { projectIdentity } from "./project-config.mjs";

function verifySupervisor(thread, capabilities) {
  const providerId = capabilities?.inheritedProviderInstanceId;
  const provider =
    typeof providerId === "string" &&
    providerId.trim() &&
    Array.isArray(capabilities.providers) &&
    capabilities.providers.find((p) => p?.providerInstanceId === providerId);
  if (
    thread.parentThreadId !== null ||
    thread.worktreePath !== null ||
    thread.archived !== false ||
    capabilities?.parentThreadId !== thread.threadId ||
    capabilities.runtimeMode !== "full-access" ||
    provider?.canRunChildTask !== true ||
    !Array.isArray(provider.runtimeModes) ||
    !provider.runtimeModes.includes("full-access")
  )
    throw new Error(
      "Verify the top-level Supervisor in Full Access mode and its inherited provider.",
    );
}

// The Supervisor owns native launch and subsequent repair authorization.
export function prepareRecovery({
  project,
  thread,
  capabilities,
  exception,
  resourcePaths,
}) {
  const { checkout, repository } = projectIdentity(project, thread);
  verifySupervisor(thread, capabilities);
  if (
    typeof exception !== "string" ||
    !exception.trim() ||
    !Array.isArray(resourcePaths) ||
    !resourcePaths.length ||
    !resourcePaths.every((path) => typeof path === "string" && isAbsolute(path))
  )
    throw new Error(
      "Supply exception context and absolute affected resource paths.",
    );

  const roleDefinitionPath = fileURLToPath(
    new URL("../references/recovery-agent.md", import.meta.url),
  );
  const role = readFileSync(roleDefinitionPath, "utf8");
  const template = readFileSync(
    new URL("../references/recovery-task.md", import.meta.url),
    "utf8",
  );
  const context = {
    supervisorThreadId: thread.threadId,
    projectId: project.id,
    checkout,
    resourcePaths,
    exception,
    roleDefinitionPath,
  };
  return {
    projectId: project.id,
    title: `Recovery: ${repository}`,
    workspaceStrategy: { type: "root" },
    runtimeMode: "full-access",
    interactionMode: "default",
    clientRequestId: randomUUID(),
    message: `${role}\n${template.replace("{{context}}", () => JSON.stringify(context, null, 2))}`,
  };
}

if (import.meta.main) {
  try {
    const request = JSON.parse(readFileSync(process.argv[2] ?? 0, "utf8"));
    console.log(JSON.stringify(prepareRecovery(request), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
