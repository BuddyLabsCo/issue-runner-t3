import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  CallToolResultSchema,
  ErrorCode,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import {
  loginCommand,
  requireCredential,
  type Credential,
} from "./credentials.js";

class TemporaryMcpError extends Error {}

export async function callMcp(
  endpoint: string,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return authenticatedCall(
    endpoint,
    name,
    args,
    await requireCredential(endpoint),
    signal,
  );
}

// Only Supervisor notifications may replay an uncertain submission.
export async function sendNotification(
  endpoint: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const credential = await requireCredential(endpoint);
  try {
    return await authenticatedCall(
      endpoint,
      "t3_thread_send",
      args,
      credential,
      signal,
    );
  } catch (error) {
    if (!(error instanceof TemporaryMcpError)) throw error;
    const current = await requireCredential(endpoint);
    if (
      current.accessToken !== credential.accessToken ||
      current.scope !== credential.scope
    )
      throw new Error(
        "T3 authorization changed; cannot replay Supervisor wake.",
      );
    return authenticatedCall(endpoint, "t3_thread_send", args, current, signal);
  }
}

async function authenticatedCall(
  endpoint: string,
  name: string,
  args: Record<string, unknown>,
  credential: Credential,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(10_000);
  const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: {
      headers: { Authorization: `Bearer ${credential.accessToken}` },
      redirect: "error",
    },
    // Notifications and transport negotiation do not have MCP request timeouts.
    fetch: (url, init) =>
      fetch(url, {
        ...init,
        signal: init?.signal
          ? AbortSignal.any([deadline, init.signal])
          : deadline,
      }),
  });
  const client = new Client({ name: "issue-runner-t3", version: "0.1.0" });
  try {
    await client.connect(transport, { timeout: 10_000 });
    const result = CallToolResultSchema.parse(
      await client.callTool({ name, arguments: args }, undefined, {
        timeout: 10_000,
      }),
    );
    const text = result.content.find((item) => item.type === "text");
    const payload: unknown =
      result.structuredContent ??
      (text?.type === "text" ? JSON.parse(text.text) : undefined);
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
      throw new Error("MCP call failed");
    const data = payload as Record<string, unknown>;
    if (typeof data.code === "string") {
      return {
        code: data.code,
        message:
          typeof data.message === "string"
            ? data.message.replaceAll(credential.accessToken, "[redacted]")
            : "Request rejected",
      };
    }
    // Never expose credential material as a returned native identity or diagnostic.
    if (
      typeof data.threadId === "string" &&
      data.threadId.includes(credential.accessToken)
    )
      throw new Error("MCP call failed");
    if (result.isError) throw new Error("MCP call failed");
    return data;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof StreamableHTTPError && error.code === 401) {
      throw new Error(
        `Credentials rejected by ${endpoint} (HTTP 401). Sign in again: ${loginCommand(endpoint)}.`,
      );
    }
    if (error instanceof StreamableHTTPError && error.code === 403) {
      throw new Error(
        `Insufficient access at ${endpoint} (HTTP 403). Run ${loginCommand(endpoint)} and approve operation access.`,
      );
    }
    if (
      error instanceof StreamableHTTPError &&
      error.code !== undefined &&
      error.code >= 400 &&
      error.code < 500 &&
      error.code !== 408
    ) {
      throw new Error(
        `MCP ${name} rejected by ${endpoint} (HTTP ${error.code}).`,
      );
    }
    if (
      error instanceof McpError &&
      [
        ErrorCode.ParseError,
        ErrorCode.InvalidRequest,
        ErrorCode.MethodNotFound,
        ErrorCode.InvalidParams,
      ].includes(error.code)
    ) {
      throw new Error(
        `MCP ${name} rejected by ${endpoint} (JSON-RPC ${error.code}).`,
      );
    }
    const temporary =
      (error instanceof DOMException && error.name === "TimeoutError") ||
      (error instanceof McpError && error.code === ErrorCode.RequestTimeout) ||
      (error instanceof StreamableHTTPError &&
        [408, 500, 502, 503, 504].includes(error.code ?? 0)) ||
      (error instanceof TypeError &&
        [
          "ECONNRESET",
          "ECONNREFUSED",
          "ETIMEDOUT",
          "EAI_AGAIN",
          "EPIPE",
          "ENETUNREACH",
          "EHOSTUNREACH",
          "UND_ERR_SOCKET",
          "UND_ERR_CONNECT_TIMEOUT",
          "UND_ERR_HEADERS_TIMEOUT",
          "UND_ERR_BODY_TIMEOUT",
        ].includes(
          (error.cause as NodeJS.ErrnoException | undefined)?.code ?? "",
        ));
    const Failure = temporary ? TemporaryMcpError : Error;
    throw new Failure(
      `Cannot complete an authenticated MCP ${name === "t3_project_list" ? "read" : name} at ${endpoint}${timeout.aborted ? ": timed out" : ""}. Check that T3 is running and reachable.`,
    );
  } finally {
    await transport.close();
  }
}

export async function checkAuthorization(endpoint: string): Promise<void> {
  const payload = await callMcp(endpoint, "t3_project_list", { limit: 1 });
  if (!Array.isArray(payload.projects))
    throw new Error(
      `Cannot complete an authenticated MCP read at ${endpoint}. Check that T3 is running and reachable.`,
    );
}
