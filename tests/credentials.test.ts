import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CredentialStore,
  SignInExpiredError,
  clientsPath,
  hasCliSignIn,
} from "../extensions/auth/credentials.js";
import type { OAuthTokens } from "../extensions/auth/credentials.js";
import type { Fetch } from "../extensions/auth/oauth.js";
import type { JsonObject } from "../extensions/config-file.js";
import { resolveSettings } from "../extensions/settings.js";

const CLOUD = "https://api.honcho.dev";

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-honcho-cred-"));
  path = join(dir, ".honcho", "config.json");
  mkdirSync(join(dir, ".honcho"), { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const grant = (over: Partial<OAuthTokens> = {}): OAuthTokens => ({
  accessToken: "pi-access",
  refreshToken: "pi-refresh",
  accessExpiresAt: Math.floor(Date.now() / 1000) + 3600,
  clientId: "pi-honcho",
  scope: "write",
  ...over,
});

const writeFile = (config: JsonObject) => writeFileSync(path, JSON.stringify(config, null, 2));
const readFile = (): JsonObject => JSON.parse(readFileSync(path, "utf8")) as JsonObject;

describe("CredentialStore", () => {
  it("reads only pi's own block: env, then a live grant, then the key; never the root", () => {
    const rootOnly = { apiKey: "root-key", oauth: { ...grant({ accessToken: "cli-access" }) } };
    writeFile(rootOnly);
    expect(new CredentialStore({ path, env: {} }).resolve(CLOUD)).toBeNull();

    writeFile({ ...rootOnly, hosts: { pi: { apiKey: "pi-key", oauth: { ...grant() } } } });
    expect(new CredentialStore({ path, env: {} }).resolve(CLOUD)).toMatchObject({
      source: "oauth",
      token: "pi-access",
    });
    // OAuth is cloud only; a self-hosted endpoint uses the key
    expect(new CredentialStore({ path, env: {} }).resolve("http://localhost:8000")).toMatchObject({
      source: "apiKey",
      token: "pi-key",
    });
    expect(
      new CredentialStore({ path, env: { HONCHO_API_KEY: "env-key" } }).resolve(CLOUD),
    ).toMatchObject({ source: "env", token: "env-key" });
  });

  it("throws SignInExpiredError when the refresh is refused and no key is saved", async () => {
    writeFile({ hosts: { pi: { oauth: { ...grant({ accessExpiresAt: 1 }) } } } });
    const fetchImpl: Fetch = async () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    const store = new CredentialStore({ path, env: {}, fetchImpl });
    await expect(store.fresh(CLOUD)).rejects.toBeInstanceOf(SignInExpiredError);
  });

  it("swaps a grant for a key and back, and logout revokes and removes the grant", async () => {
    const revoked: string[] = [];
    const fetchImpl: Fetch = async (input, init) => {
      revoked.push(
        `${input instanceof Request ? input.url : input.toString()} ${init?.body instanceof URLSearchParams ? init.body.toString() : ""}`,
      );
      return new Response("{}", { status: 200 });
    };
    writeFile({ apiKey: "root-key", hosts: { pi: { workspace: "w" } } });
    const store = new CredentialStore({ path, env: {}, fetchImpl });

    store.savePiKey("pi-key");
    await store.saveGrant(grant());
    expect(readFile()).toEqual({
      apiKey: "root-key",
      hosts: { pi: { workspace: "w", oauth: grant(), schemaVersion: 2 } },
    });
    store.savePiKey("pi-key");
    expect(readFile().hosts).toEqual({
      pi: { workspace: "w", apiKey: "pi-key", schemaVersion: 2 },
    });

    await store.saveGrant(grant());
    await store.removeGrant(CLOUD);
    expect(revoked).toEqual([
      expect.stringMatching(/^https:\/\/api\.honcho\.dev\/oauth\/revoke .*token=pi-refresh/),
    ]);
    expect(readFile()).toEqual({
      apiKey: "root-key",
      hosts: { pi: { workspace: "w", schemaVersion: 2 } },
    });
  });

  it("reads a file not migrated yet as 1.0.1 did, without writing it", () => {
    const old = {
      schemaVersion: 1,
      auth: { apiKey: "v1-key" },
      apiKey: "cli-key",
      baseUrl: "http://127.0.0.1:18012",
      environmentUrl: "http://127.0.0.1:18011",
      peerName: "top-peer",
      workspace: "top ws",
    };
    writeFile(old);
    const settings = resolveSettings(readFile(), { USER: "dev" });
    expect(settings).toMatchObject({
      baseUrl: "http://127.0.0.1:18012",
      workspace: "top-ws",
      peerName: "top-peer",
      aiPeer: "pi",
    });
    expect(new CredentialStore({ path, env: {} }).resolve(settings.baseUrl)).toMatchObject({
      source: "apiKey",
      token: "cli-key",
    });
    expect(readFile()).toEqual(old);
  });
});

describe("hasCliSignIn", () => {
  it("spots the honcho CLI's top-level grant that pi no longer shares", () => {
    expect(hasCliSignIn({ oauth: grant({ clientId: "honcho-cli" }) })).toBe(true);
    expect(hasCliSignIn({ auth: { oauth: grant({ clientId: "honcho-cli" }) } })).toBe(true);
    expect(hasCliSignIn({ apiKey: "root-key" })).toBe(false);
    expect(hasCliSignIn({ oauth: { accessToken: "a" } })).toBe(false);
    expect(hasCliSignIn({ hosts: { pi: { oauth: grant() } } })).toBe(false);
    expect(hasCliSignIn(null)).toBe(false);
  });

  it("a file with only the CLI's grant resolves to no credential for pi", () => {
    writeFile({ oauth: { ...grant({ clientId: "honcho-cli" }) } } as unknown as JsonObject);
    expect(new CredentialStore({ path, env: {} }).resolve(CLOUD)).toBeNull();
  });
});

describe("remembered OAuth clients", () => {
  const SELF = "https://honcho.example.test";

  it("a registered client survives logout, so the next sign-in reuses it", async () => {
    writeFile({});
    const store = new CredentialStore({
      path,
      env: {},
      fetchImpl: (async () => new Response("{}")) as Fetch,
    });
    await store.saveGrant(grant({ clientId: "dyn-123" }), SELF);
    expect(store.rememberedClient(SELF)).toBe("dyn-123");
    await store.removeGrant(SELF);
    expect((readFile().hosts as JsonObject | undefined)?.pi).not.toHaveProperty("oauth");
    expect(store.rememberedClient(SELF)).toBe("dyn-123");
    expect(store.rememberedClient(`${SELF}/`)).toBe("dyn-123");
    expect(store.rememberedClient(CLOUD)).toBeUndefined();
  });

  it("the shared clients aren't recorded, and the record sits beside the config, not in it", async () => {
    writeFile({});
    const store = new CredentialStore({ path, env: {} });
    await store.saveGrant(grant({ clientId: "pi-honcho" }), CLOUD);
    await store.saveGrant(grant({ clientId: "honcho-cli" }), CLOUD);
    expect(store.rememberedClient(CLOUD)).toBeUndefined();
    store.rememberClient(SELF, "dyn-9");
    expect(JSON.parse(readFileSync(clientsPath(path), "utf8"))).toEqual({ [SELF]: "dyn-9" });
    expect(JSON.stringify(readFile())).not.toContain("dyn-9");
  });
});
