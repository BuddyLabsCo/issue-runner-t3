import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse, stringify } from "yaml";

export async function configureDeliveryProject(
  core,
  launch,
  checkout,
  model,
  endpoint,
) {
  await core.initializeProject(launch, "demo");
  const configPath = join(launch, "demo", "config.yaml");
  const config = parse(await readFile(configPath, "utf8"));
  Object.assign(config, {
    repository: "fixture/demo",
    checkout,
    issueList: [7],
  });
  for (const profile of Object.values(config.agents)) {
    if (Object.hasOwn(profile, "agent")) profile.agent = "t3";
    profile.start = `t3 start --provider fixture --model ${model}`;
    profile.resume = "t3 resume {sessionref}";
  }
  if (endpoint)
    (config.platformAdapter ?? config.terminalPlugins).mcpUrl = endpoint;
  const original = stringify(config);
  await writeFile(configPath, original);
  await core.loadProject(launch, "demo", {
    requireDocumentationMaintenance: true,
  });
  return { config, original, configPath };
}

export function deliveryCapabilities(threadId) {
  return {
    parentThreadId: threadId,
    runtimeMode: "full-access",
    providers: [
      {
        providerInstanceId: "fixture",
        canRunChildTask: true,
        runtimeModes: ["full-access"],
        models: ["old", "new", "current"].map((id) => ({
          id,
          options: [{ id: "effort", values: ["low", "high"] }],
        })),
      },
    ],
  };
}

export function deliveryContext(message) {
  return JSON.parse(
    message
      .split("## Authorized Delivery Task\n")[1]
      .match(/```json\n([\s\S]*?)\n```/)[1],
  );
}
