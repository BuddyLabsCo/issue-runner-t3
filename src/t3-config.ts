export function pauseGuidanceEnabled(enabled: unknown = true): boolean {
  if (typeof enabled !== "boolean")
    throw new Error("terminalPlugins.pauseGuidance must be a boolean.");
  return enabled;
}

export function enhancementSettings(config: unknown = {}): {
  retryLimit: number;
  delay: number;
  logLevel: "error" | "info";
} {
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new Error("Invalid T3 observation.");
  const settings = config as Record<string, unknown>;
  const retryLimit =
    settings.retryLimit === undefined ? 3 : settings.retryLimit;
  const delay =
    settings.handoffRecoveryDelaySeconds === undefined
      ? 120
      : settings.handoffRecoveryDelaySeconds;
  const logLevel =
    settings.logLevel === undefined ? "error" : settings.logLevel;
  if (
    typeof retryLimit !== "number" ||
    !Number.isInteger(retryLimit) ||
    retryLimit < 0
  )
    throw new Error("retryLimit must be a nonnegative integer.");
  if (typeof delay !== "number" || !Number.isFinite(delay) || delay < 0)
    throw new Error(
      "handoffRecoveryDelaySeconds must be finite nonnegative seconds.",
    );
  if (logLevel !== "error" && logLevel !== "info")
    throw new Error("logLevel must be error or info.");
  return { retryLimit, delay, logLevel };
}
