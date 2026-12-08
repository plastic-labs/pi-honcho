import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  ensureFreshCredential,
  isCloud,
  normalizeBaseUrl,
  pickCredential,
  piHonchoReader,
  readGrant,
  saveGrant,
} from "@honcho-ai/harness-plugin-core";
import type { Credential, OAuthTokens } from "@honcho-ai/harness-plugin-core";
import { HOST, getConfigPath, readConfig, updateHost } from "../config-file.js";
import { CLI_CLIENT_ID, PI_CLIENT_ID, defaultRevocationEndpoint, revokeToken } from "./oauth.js";
import type { Fetch } from "./oauth.js";

export type { Credential, CredentialSource, OAuthTokens } from "@honcho-ai/harness-plugin-core";

/** Thrown when pi's OAuth grant is dead and no API key is saved. */
export class SignInExpiredError extends Error {
  constructor(cause?: unknown) {
    super("sign-in expired", { cause });
    this.name = "SignInExpiredError";
  }
}

type Env = Record<string, string | undefined>;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * True when the file holds the honcho CLI's top-level sign-in. pi 1.0.x shared it; 1.1.0 keeps
 * its own in `hosts.pi`, so a user on it is signed out until they run `/honcho login` once.
 */
export const hasCliSignIn = (file: unknown): boolean => {
  if (!isObj(file)) {
    return false;
  }
  const grant = isObj(file.oauth) ? file.oauth : isObj(file.auth) ? file.auth.oauth : undefined;
  return (
    isObj(grant) && typeof grant.accessToken === "string" && typeof grant.refreshToken === "string"
  );
};

/** Clients pi registered with self-hosted servers, beside the config file, kept across logout. */
export const clientsPath = (configPath: string): string =>
  join(dirname(configPath), "pi-honcho-clients.json");

const readClients = (path: string): Record<string, string> => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isObj(parsed)
      ? Object.fromEntries(
          Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === "string"),
        )
      : {};
  } catch {
    return {};
  }
};

export interface CredentialStoreOptions {
  path?: string;
  env?: Env;
  fetchImpl?: Fetch;
}

/**
 * pi's own sign-in, in `hosts.pi` (`oauth` or `apiKey`), resolved and refreshed by harness core.
 * Precedence: `HONCHO_API_KEY` > a live `hosts.pi.oauth` > `hosts.pi.apiKey`.
 */
export class CredentialStore {
  readonly path: string;
  private readonly env: Env;
  private readonly fetchImpl: Fetch | undefined;

  constructor(opts: CredentialStoreOptions = {}) {
    this.env = opts.env ?? process.env;
    this.path = opts.path ?? getConfigPath(this.env);
    this.fetchImpl = opts.fetchImpl;
  }

  resolve(baseUrl: string): Credential | null {
    return pickCredential(readConfig(this.path), {
      host: HOST,
      baseUrl,
      env: this.env,
      legacy: piHonchoReader,
    });
  }

  /** Refreshes an OAuth access token near expiry, under the config lock. */
  async fresh(baseUrl: string): Promise<Credential | null> {
    const credential = await ensureFreshCredential({
      path: this.path,
      host: HOST,
      baseUrl,
      env: this.env,
      legacy: piHonchoReader,
      ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
    });
    if (credential?.source === "oauth" && credential.reauthRequired) {
      throw new SignInExpiredError(credential.error);
    }
    return credential;
  }

  /** An OAuth sign-in replaces pi's key so the new grant is the one in use. */
  async saveGrant(tokens: OAuthTokens, baseUrl?: string): Promise<void> {
    await saveGrant(this.path, HOST, tokens);
    updateHost({ apiKey: undefined }, this.path);
    if (baseUrl) {
      this.rememberClient(baseUrl, tokens.clientId);
    }
  }

  /** A client pi registered with this server earlier, so sign-in after a logout reuses it. */
  rememberedClient(baseUrl: string): string | undefined {
    return readClients(clientsPath(this.path))[normalizeBaseUrl(baseUrl)];
  }

  /** Keeps a dynamically registered client id; the shared clients need no record. Never throws. */
  rememberClient(baseUrl: string, clientId: string): void {
    if (!clientId || clientId === PI_CLIENT_ID || clientId === CLI_CLIENT_ID) {
      return;
    }
    try {
      const path = clientsPath(this.path);
      const clients = { ...readClients(path), [normalizeBaseUrl(baseUrl)]: clientId };
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(clients, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, path);
    } catch {
      // A lost record only means the next sign-in registers a new client
    }
  }

  /** A key replaces pi's grant, which would otherwise outrank it while live. */
  savePiKey(key: string): void {
    updateHost({ apiKey: key, oauth: undefined }, this.path);
  }

  removePiKey(): void {
    updateHost({ apiKey: undefined }, this.path);
  }

  /** Revokes pi's grant server-side (best effort) and removes it from `hosts.pi`. */
  async removeGrant(baseUrl: string): Promise<void> {
    const grant = readGrant(readConfig(this.path), HOST, piHonchoReader);
    if (grant && isCloud(baseUrl)) {
      await revokeToken(
        defaultRevocationEndpoint(baseUrl),
        grant.clientId,
        grant.refreshToken,
        this.fetchImpl,
      );
    }
    await saveGrant(this.path, HOST, null);
  }
}
