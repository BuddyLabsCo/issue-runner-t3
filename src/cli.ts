#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { runCli } from "issue-runner-core/cli";
import * as adapter from "./adapter.js";
import { checkAuthorization } from "./authorization.js";
import { defaultEndpoint, normalizeEndpoint } from "./credentials.js";
import { login } from "./oauth.js";
import { observeCommand } from "./observer.js";

const commandName = "issue-runner-t3";
const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const args = process.argv.slice(2);
const authHelp = `Usage: ${commandName} auth <login|status> [mcp-url]\n\nDefault MCP URL: ${defaultEndpoint}`;

async function main() {
  if (args[0] === "auth") {
    if (args.includes("--help") || args.includes("-h")) {
      console.log(authHelp);
      return;
    }
    if (args.length > 3 || !["login", "status"].includes(args[1]))
      throw new Error(authHelp);
    const endpoint = normalizeEndpoint(args[2]);
    if (args[1] === "login") await login(endpoint);
    else await checkAuthorization(endpoint);
    console.log(`Authorized for ${endpoint}.`);
    return;
  }
  if (args[0] === "observe") {
    await observeCommand(args.slice(1));
    return;
  }
  // Core's registry uses Windows PowerShell, not PowerShell 7 modules.
  if (process.platform === "win32") delete process.env.PSModulePath;
  // Core routes mcp, init and help without initializing a per-Run Adapter.
  await runCli({ commandName, commandVersion: version, adapter });
  if (!args.length || ["--help", "-h"].includes(args[0])) {
    console.log(`\nT3 commands:
  auth login [mcp-url]       Approve access in your browser
  auth status [mcp-url]      Check saved authorization
  observe --project <key> --thread <id> --run <id> [--supervisor <id>]
                             Observe a Recovery Thread

Options: --help, --version`);
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
