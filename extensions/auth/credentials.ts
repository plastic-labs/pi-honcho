import {
  ensureFreshCredential,
  isCloud,
  pickCredential,
  piHonchoReader,
  readGrant,
  saveGrant,
} from "@honcho-ai/harness-plugin-core";
import type { Credential, OAuthTokens } from "@honcho-ai/harness-plugin-core";
import { HOST, getConfigPath, readConfig, updateHost } from "../config-file.js";
import { defaultRevocationEndpoint, revokeToken } from "./oauth.js";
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
  async saveGrant(tokens: OAuthTokens): Promise<void> {
    await saveGrant(this.path, HOST, tokens);
    updateHost({ apiKey: undefined }, this.path);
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
