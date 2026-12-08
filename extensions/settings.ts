import {
  checkConfig,
  normalizeBaseUrl,
  piHonchoReader,
  resolveConfig,
} from "@honcho-ai/harness-plugin-core";
import { HOST, hostBlock } from "./config-file.js";
import { envMismatches } from "./env-transfer.js";
import type { Json, JsonObject } from "./config-file.js";

export type ReasoningLevel = "minimal" | "low" | "medium" | "high" | "max";
export type SettingSource = "env" | "pi" | "default";

export const REASONING_LEVELS: readonly ReasoningLevel[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "max",
];

export const DEFAULT_AI_PEER = "pi";
export const DEFAULT_WORKSPACE = "pi";
export const DEFAULT_REASONING: ReasoningLevel = "medium";
export const TURN_BUDGET_MS = 30_000;
export const TIMEOUT_MS = 30_000;

/** Keys earlier versions wrote to `hosts.pi` that nothing reads any more. */
export const DEAD_HOST_KEYS = [
  "enabled",
  "sessionStrategy",
  "sessions",
  "saveMessages",
  "timeoutMs",
  "injection",
  "tools",
  "oauthClientId",
  "logging",
];

export interface PiSettings {
  baseUrl: string;
  workspace: string;
  peerName: string;
  aiPeer: string;
  /** Where each value came from: `HONCHO_*`, `hosts.pi`, or the default. */
  sources: {
    baseUrl: SettingSource;
    workspace: SettingSource;
    peerName: SettingSource;
    aiPeer: SettingSource;
  };
  warnings: string[];
}

type Env = Record<string, string | undefined>;

/**
 * `HONCHO_URL` is the Honcho SDK's own base-URL name; it stands in for `HONCHO_BASE_URL` when
 * that is unset. pi-honcho 1.0.x's other names are moved into `hosts.pi` once (env-transfer.ts).
 */
const withSdkEnv = (env: Env): Env =>
  !env.HONCHO_BASE_URL?.trim() && env.HONCHO_URL?.trim()
    ? { ...env, HONCHO_BASE_URL: env.HONCHO_URL.trim() }
    : env;

const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Coerces a string into a valid Honcho id (`^[A-Za-z0-9_-]+$`). */
export const toHonchoId = (value: string): string =>
  value
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 512) || "user";

const str = (value: Json | undefined): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

export const normalizeReasoning = (value: string | undefined): ReasoningLevel | undefined =>
  value && (REASONING_LEVELS as readonly string[]).includes(value)
    ? (value as ReasoningLevel)
    : undefined;

/** `checkConfig` problems that touch pi: a newer file, or pi's peer split from another host's. */
export const configWarnings = (file: JsonObject): string[] =>
  checkConfig(file)
    .filter(
      (issue) =>
        issue.path === "schemaVersion" ||
        issue.path === `hosts.${HOST}` ||
        (issue.path === "hosts" && new RegExp(`[(;,] ?${HOST}[,:]`).test(issue.message)),
    )
    .map((issue) => issue.message);

/** Only `hosts.pi` and `HONCHO_*` are read; nothing at the top level. */
export const resolveSettings = (file: JsonObject, rawEnv: Env = process.env): PiSettings => {
  const env = withSdkEnv(rawEnv);
  const pi = hostBlock(file);
  const core = resolveConfig(file, {
    host: HOST,
    env,
    defaults: { workspace: DEFAULT_WORKSPACE, aiPeer: DEFAULT_AI_PEER },
    legacy: piHonchoReader,
  });
  const source = (envVar: string, key: string): SettingSource =>
    env[envVar] ? "env" : str(pi[key]) ? "pi" : "default";
  const warnings = [...configWarnings(file), ...envMismatches(file, rawEnv)];

  const ids = { workspace: core.workspace, peerName: core.peerName, aiPeer: core.aiPeer };
  for (const [key, value] of Object.entries(ids)) {
    if (!ID_PATTERN.test(value)) {
      const fixed = toHonchoId(value);
      warnings.push(`${key} "${value}" is not a valid Honcho id; using "${fixed}"`);
      ids[key as keyof typeof ids] = fixed;
    }
  }

  return {
    baseUrl: normalizeBaseUrl(core.baseUrl),
    ...ids,
    sources: {
      baseUrl: source("HONCHO_BASE_URL", "baseUrl"),
      workspace: source("HONCHO_WORKSPACE", "workspace"),
      peerName: source("HONCHO_PEER_NAME", "peerName"),
      aiPeer: source("HONCHO_AI_PEER", "aiPeer"),
    },
    warnings,
  };
};

/** Host label for display, e.g. `api.honcho.dev`. */
export const endpointLabel = (baseUrl: string): string => {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
};
