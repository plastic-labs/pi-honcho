import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  CONFIG_SCHEMA_VERSION,
  DEFAULT_BASE_URL,
  configPath,
  effectiveBlock,
  normalizeBaseUrl,
  piHonchoReader,
} from "@honcho-ai/harness-plugin-core";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export interface JsonObject {
  [key: string]: Json;
}

export const HOST = "pi";

export class ConfigParseError extends Error {
  constructor(
    readonly path: string,
    cause: unknown,
  ) {
    super(`${path} is not valid JSON; pi will not overwrite it`);
    this.cause = cause;
  }
}

export const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** `HONCHO_CONFIG_PATH`, else `~/.honcho/config.json`. */
export const getConfigPath = (env: NodeJS.ProcessEnv = process.env): string => configPath(env);

export const displayPath = (path: string): string => {
  const home = process.env.HOME;
  return home && path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
};

/** Reads the file; `{}` when missing, throws `ConfigParseError` when unreadable JSON. */
export const readConfigStrict = (path = getConfigPath()): JsonObject => {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw error;
  }
  if (!raw.trim()) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isObject(parsed)) {
      throw new TypeError("top-level value is not an object");
    }
    return parsed;
  } catch (error) {
    throw new ConfigParseError(path, error);
  }
};

/** Never throws; `{}` on any read or parse failure. */
export const readConfig = (path = getConfigPath()): JsonObject => {
  try {
    return readConfigStrict(path);
  } catch {
    return {};
  }
};

/** Atomic write (temp file + rename) with mode 0600. */
export const writeConfigAtomic = (data: JsonObject, configFile = getConfigPath()): void => {
  // Write through a symlinked config (dotfile managers) instead of replacing the link
  let path = configFile;
  try {
    path = realpathSync(configFile);
  } catch {
    // Not created yet
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    // Best effort on filesystems without POSIX modes
  }
};

/** Newer than the schema this plugin understands; such a file is read but never written. */
const isNewer = (config: JsonObject): boolean =>
  typeof config.schemaVersion === "number" && config.schemaVersion > CONFIG_SCHEMA_VERSION;

/**
 * Merges `patch` into `hosts.pi` against a fresh read, like core's `saveHost` but synchronous
 * for the settings view; `undefined` removes a key. Touches nothing outside pi's block. A block
 * not migrated yet starts from what 1.0.1 read, and a patch that moves the block to another
 * server drops its key unless it sets one.
 */
export const updateHost = (
  patch: Record<string, Json | undefined>,
  path = getConfigPath(),
): JsonObject => {
  const config = readConfigStrict(path);
  if (isNewer(config)) {
    throw new Error(`${displayPath(path)} was written by a newer Honcho plugin; update pi-honcho.`);
  }
  if (!isObject(config.hosts)) {
    config.hosts = {};
  }
  const hosts = config.hosts as JsonObject;
  const block = effectiveBlock(config, HOST, piHonchoReader) as JsonObject;
  hosts[HOST] = block;
  const server = (url: Json | undefined) =>
    normalizeBaseUrl(typeof url === "string" ? url : DEFAULT_BASE_URL);
  if (
    "baseUrl" in patch &&
    !("apiKey" in patch) &&
    server(patch.baseUrl) !== server(block.baseUrl)
  ) {
    delete block.apiKey;
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      delete block[key];
    } else {
      block[key] = value;
    }
  }
  block.schemaVersion = CONFIG_SCHEMA_VERSION;
  writeConfigAtomic(config, path);
  return config;
};

export const hostBlock = (config: JsonObject): JsonObject => {
  const { hosts } = config;
  if (!isObject(hosts)) {
    return {};
  }
  const block = hosts[HOST];
  return isObject(block) ? block : {};
};
