import {
  checkConfig,
  normalizeBaseUrl,
  piHonchoReader,
  resolveConfig,
} from "@honcho-ai/harness-plugin-core";
import { HOST, hostBlock } from "./config-file.js";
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
  /** 1.0.x env names that supplied a value this start. */
  legacyEnv: LegacyEnv[];
}

type Env = Record<string, string | undefined>;

/** An env value read under a name pi-honcho 1.0.x used, with its current name. */
export interface LegacyEnv {
  /** The 1.0.x name that is set, e.g. `HONCHO_WORKSPACE_ID`. */
  old: string;
  /** The name to use instead, e.g. `HONCHO_WORKSPACE`. */
  current: string;
  /** The setting it supplies. */
  field: "baseUrl" | "workspace";
  /** The value it supplies, as pi uses it. */
  value: string;
}

/** `HONCHO_ENDPOINT` from 1.0.x: `local` is a local Honcho; a URL is used without its `/v3`. */
const legacyEndpoint = (raw: string): string | undefined =>
  raw === "local"
    ? "http://localhost:8000"
    : /^https?:\/\//.test(raw)
      ? raw.replace(/\/v3\/?$/, "")
      : undefined;

const envValue = (env: Env, name: string): string | undefined => env[name]?.trim() || undefined;

/**
 * Env names, resolved on every start with 1.0.1's precedence; nothing is written to the file, so
 * a value a project's `.envrc` sets stays in that project.
 * - server: `HONCHO_BASE_URL` → `HONCHO_URL` (the Honcho SDK's own name) → `HONCHO_ENDPOINT` (1.0.x)
 * - workspace: `HONCHO_WORKSPACE` → `HONCHO_WORKSPACE_ID` (1.0.x)
 * Returns the env as core reads it, and the 1.0.x names that supplied a value.
 */
export const withLegacyEnv = (env: Env): { env: Env; legacy: LegacyEnv[] } => {
  const out: Env = { ...env };
  const legacy: LegacyEnv[] = [];
  if (!envValue(env, "HONCHO_BASE_URL")) {
    const sdk = envValue(env, "HONCHO_URL");
    const endpoint = envValue(env, "HONCHO_ENDPOINT");
    const fromEndpoint = endpoint ? legacyEndpoint(endpoint) : undefined;
    if (sdk) {
      out.HONCHO_BASE_URL = sdk;
    } else if (fromEndpoint) {
      out.HONCHO_BASE_URL = fromEndpoint;
      legacy.push({
        old: "HONCHO_ENDPOINT",
        current: "HONCHO_BASE_URL",
        field: "baseUrl",
        value: endpoint!,
      });
    }
  }
  const workspace = envValue(env, "HONCHO_WORKSPACE_ID");
  if (!envValue(env, "HONCHO_WORKSPACE") && workspace) {
    out.HONCHO_WORKSPACE = workspace;
    legacy.push({
      old: "HONCHO_WORKSPACE_ID",
      current: "HONCHO_WORKSPACE",
      field: "workspace",
      value: workspace,
    });
  }
  return { env: out, legacy };
};

/** The `config.legacy_env` line for one 1.0.x name in effect. */
export const legacyEnvMessage = (l: LegacyEnv): string =>
  `${l.old}=${l.value} is in effect; rename it to ${l.current}, or unset it and set ${l.field} in hosts.${HOST} to use one ${
    l.field === "workspace" ? "workspace" : "server"
  } everywhere`;

/** Where a 1.0.x name supplied a value, for the status panel. */
export const legacySourceNote = (l: LegacyEnv): string =>
  `from ${l.old} — the new name is ${l.current}`;

/** `HONCHO_ENABLED=false` turned pi-honcho off in 1.0.x; it is no longer read. */
export const ENABLED_ENV_NOTICE =
  "HONCHO_ENABLED=false is no longer read, so Honcho is on. To turn it off, disable the pi-honcho extension with `pi config` (or `pi config --local` for one project).";

/** Shown once when the upgrade drops 1.0.x's `enabled: false`. */
export const ENABLED_FILE_NOTICE =
  "Honcho was turned off with `enabled: false`. That setting is gone in 1.1.0, so Honcho is on again. To keep it off, disable the pi-honcho extension with `pi config` (or `pi config --local` for one project).";

const isFalse = (v: Json | undefined): boolean =>
  v === false ||
  (typeof v === "string" && ["false", "0", "no", "off"].includes(v.trim().toLowerCase()));
const isSet = (v: Json | undefined): boolean => v !== undefined && v !== null && v !== "";

/**
 * 1.0.x was off: `hosts.pi.enabled` false, or, with no block value, a top-level `enabled` false
 * (1.0.1 read both). Only meaningful before the migration marks the block.
 */
export const wasTurnedOff = (file: JsonObject): boolean => {
  const pi = hostBlock(file);
  if (pi.schemaVersion !== undefined) {
    return false;
  }
  return isSet(pi.enabled) ? isFalse(pi.enabled) : isFalse(file.enabled);
};

export const envDisabledSet = (env: Env): boolean =>
  env.HONCHO_ENABLED?.trim().toLowerCase() === "false";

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
  const { env, legacy } = withLegacyEnv(rawEnv);
  const pi = hostBlock(file);
  const core = resolveConfig(file, {
    host: HOST,
    env,
    defaults: { workspace: DEFAULT_WORKSPACE, aiPeer: DEFAULT_AI_PEER },
    legacy: piHonchoReader,
  });
  const source = (envVar: string, key: string): SettingSource =>
    env[envVar] ? "env" : str(pi[key]) ? "pi" : "default";
  const warnings = [
    ...configWarnings(file),
    ...legacy.map(
      (l) => `${l.field === "workspace" ? "Workspace" : "Server"} ${legacySourceNote(l)}`,
    ),
    ...(envDisabledSet(rawEnv) ? [ENABLED_ENV_NOTICE] : []),
  ];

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
    legacyEnv: legacy,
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
