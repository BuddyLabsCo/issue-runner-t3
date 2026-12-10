import { parseArgs } from "node:util";

const startUsage =
  "Expected t3 start --provider <instance-id> --model <model> [--option <id>=<string>] [--boolean-option <id>=<true|false>].";

export function startSelection(command: string) {
  const [tool, action, ...args] = command.trim().split(/\s+/);
  if (tool !== "t3" || action !== "start") throw new Error(startUsage);
  const { values, tokens } = parseArgs({
    args,
    options: {
      provider: { type: "string" },
      model: { type: "string" },
      option: { type: "string", multiple: true },
      "boolean-option": { type: "string", multiple: true },
    },
    tokens: true,
  });
  if (
    !values.provider ||
    !values.model ||
    tokens.filter((t) => t.kind === "option" && t.name === "provider")
      .length !== 1 ||
    tokens.filter((t) => t.kind === "option" && t.name === "model").length !== 1
  )
    throw new Error(startUsage);

  const options: Array<{ id: string; value: string | boolean }> = [];
  for (const token of tokens) {
    if (
      token.kind !== "option" ||
      !["option", "boolean-option"].includes(token.name)
    )
      continue;
    const option = token.value ?? "";
    const separator = option.indexOf("=");
    const id = option.slice(0, separator);
    const value = option.slice(separator + 1);
    if (
      separator <= 0 ||
      !value ||
      options.some((o) => o.id === id) ||
      (token.name === "boolean-option" && value !== "true" && value !== "false")
    )
      throw new Error(startUsage);
    options.push({
      id,
      value: token.name === "boolean-option" ? value === "true" : value,
    });
  }
  return {
    instanceId: values.provider,
    model: values.model,
    ...(options.length ? { options } : {}),
  };
}
