import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { normalizeBaseUrl, piHonchoReader, saveHost } from "@honcho-ai/harness-plugin-core";
import { HOST, hostBlock, readConfig } from "./config-file.js";
import type { JsonObject } from "./config-file.js";

type Env = Record<string, string | undefined>;

/**
 * Env names pi-honcho 1.0.x read, each moved once into `hosts.pi` and never read again.
 * `HONCHO_URL` is not here: it is the Honcho SDK's own name and stays an env setting.
 */
interface LegacyVar {
  old: string;
  current: string;
  field: "baseUrl" | "workspace";
  /** The value as `hosts.pi` stores it, or undefined when it can't be carried over. */
  value(raw: string): string | undefined;
}

const LEGACY_VARS: readonly LegacyVar[] = [
  {
    old: "HONCHO_ENDPOINT",
    current: "HONCHO_BASE_URL",
    field: "baseUrl",
    value: (raw) =>
      raw === "local"
        ? "http://localhost:8000"
        : /^https?:\/\//.test(raw)
          ? normalizeBaseUrl(raw.replace(/\/v3\/?$/, ""))
          : undefined,
  },
  {
    old: "HONCHO_WORKSPACE_ID",
    current: "HONCHO_WORKSPACE",
    field: "workspace",
    value: (raw) => raw,
  },
];

export interface EnvTransfer {
  old: string;
  value: string;
  field: LegacyVar["field"];
}

const raw = (env: Env, name: string): string | undefined => env[name]?.trim() || undefined;

const blockValue = (file: JsonObject, field: string): string | undefined => {
  const v = hostBlock(file)[field];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
};

/**
 * Old vars that are set, whose current name is unset. On the upgrade start (`overwrite`) they replace
 * `hosts.pi`'s value, since 1.0.x let them win over the file; later they only fill an empty field.
 */
export const pendingTransfers = (file: JsonObject, env: Env, overwrite = false): EnvTransfer[] => {
  const out: EnvTransfer[] = [];
  for (const v of LEGACY_VARS) {
    const value = raw(env, v.old) && v.value(raw(env, v.old) as string);
    const stored = blockValue(file, v.field);
    if (!value || raw(env, v.current) || stored === value || (stored && !overwrite)) {
      continue;
    }
    out.push({ old: v.old, value, field: v.field });
  }
  return out;
};

/**
 * Moves 1.0.x env names into `hosts.pi` once: only when the current name is unset and the
 * block has no value for that field. Creates the file or block if needed; the top level and
 * other hosts are untouched (core's `saveHost`). Returns what moved.
 */
export const transferEnv = async (
  path: string,
  env: Env = process.env,
  { upgrade = false }: { upgrade?: boolean } = {},
): Promise<EnvTransfer[]> => {
  const file = readConfig(path);
  const moves = pendingTransfers(file, env, upgrade);
  if (!moves.length) {
    return [];
  }
  const patch: Record<string, string> = {};
  for (const m of moves) {
    patch[m.field] = m.value;
  }
  // 1.0.x already sent this key to the HONCHO_ENDPOINT server; saveHost drops a key on a server move unless re-set
  const key = blockValue(file, "apiKey");
  if (patch.baseUrl && key) {
    patch.apiKey = key;
  }
  await saveHost(path, HOST, patch, piHonchoReader);
  return moves;
};

/** The start that upgrades from 1.0.x: `hosts.pi` isn't marked with `schemaVersion` yet. */
export const isUpgradeStart = (path: string): boolean => !hostBlock(readConfig(path)).schemaVersion;

/** True when a `.envrc` (direnv) sits in `dir` or a parent, so an env value may be per project. */
export const hasEnvrc = (dir: string = process.cwd()): boolean => {
  let current = dir;
  for (;;) {
    if (existsSync(join(current, ".envrc"))) {
      return true;
    }
    const parent = dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
};

/** The one notice shown when something moved. */
export const transferNotice = (moves: EnvTransfer[], envrc: boolean): string => {
  const list = moves.map((m) => `${m.old}=${m.value} → hosts.${HOST}.${m.field}`).join(", ");
  const names = moves.map((m) => m.old).join(" and ");
  return (
    `Moved ${list}. ${names} ${moves.length > 1 ? "are" : "is"} no longer read; you can delete ${moves.length > 1 ? "them" : "it"}.` +
    (envrc ? " A .envrc is in effect here, so the value may be specific to this project." : "")
  );
};

/**
 * Later starts: an old var that is still set, with its current name unset, whose value differs
 * from `hosts.pi` (e.g. a per-project `.envrc`). It is not read; say how to make it count.
 */
export const envMismatches = (file: JsonObject, env: Env): string[] => {
  const out: string[] = [];
  for (const v of LEGACY_VARS) {
    const set = raw(env, v.old);
    if (!set || raw(env, v.current)) {
      continue;
    }
    const value = v.value(set) ?? set;
    const stored = blockValue(file, v.field);
    if (stored !== undefined && stored !== value) {
      out.push(
        `${v.old}=${set} is no longer read (hosts.${HOST}.${v.field} is ${stored}); rename it to ${v.current} in this shell or .envrc to use it here`,
      );
    }
  }
  return out;
};
