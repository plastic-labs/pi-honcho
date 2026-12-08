import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateHost, piHonchoReader } from "@honcho-ai/harness-plugin-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CredentialStore } from "../extensions/auth/credentials.js";
import { HOST } from "../extensions/config-file.js";
import { DEAD_HOST_KEYS, resolveSettings } from "../extensions/settings.js";

/**
 * Upgrading from pi-honcho 1.0.1: the startup migration (`HonchoRuntime.migrate`) runs
 * `migrateHost(path, "pi", DEAD_HOST_KEYS, piHonchoReader)` once, before anything reads the file.
 */
const migrate = (path: string) => migrateHost(path, HOST, DEAD_HOST_KEYS, piHonchoReader);

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-honcho-migrate-"));
  path = join(dir, ".honcho", "config.json");
  mkdirSync(join(dir, ".honcho"), { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ENV = { USER: "U" };
const write = (config: unknown) => writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
const read = () => JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
const bytes = () => readFileSync(path, "utf8");
const without = (file: Record<string, any>, host: string) => {
  const copy = structuredClone(file);
  delete copy.hosts?.[host];
  return copy;
};

/** What a 1.0.1 user's file looks like: shared top-level keys, a full `hosts.pi`, another host. */
const keyedUser = {
  apiKey: "top-key",
  peerName: "alice",
  workspace: "shared-ws",
  sessions: { "/Users/alice/proj": "alice-proj" },
  hosts: {
    claude_code: {
      peerName: "alice",
      workspace: "agents",
      injection: { perTurn: ["dialectic"] },
    },
    pi: {
      aiPeer: "pi",
      endpoint: { baseUrl: "http://127.0.0.1:9000" },
      enabled: true,
      sessionStrategy: "per-directory",
      sessions: { "/Users/alice/proj": "pi-proj" },
      saveMessages: true,
      timeoutMs: 20_000,
      injection: {
        sessionStart: ["summary", "peerCard"],
        perTurn: "chat",
        dialecticReasoning: "low",
      },
      tools: { search: true },
      logging: true,
      oauthClientId: "abc",
    },
  },
};

/** A 1.0.1 user signed in through the honcho CLI's grant at the top level. */
const cliGrantUser = {
  environmentUrl: "https://api.honcho.dev",
  apiKey: "top-key",
  oauth: {
    accessToken: "cli-grant",
    refreshToken: "r",
    accessExpiresAt: 4102444800,
    clientId: "honcho-cli",
    scope: "write",
    host: "https://api.honcho.dev",
  },
  hosts: { pi: { peerName: "alice", injection: { perTurn: "chat" } } },
};

describe("M1: upgrading a pi-honcho 1.0.1 config", () => {
  it("keeps the key, server, workspace and peers 1.0.1 used, in hosts.pi only", async () => {
    write(keyedUser);
    const before = read();
    const settingsBefore = resolveSettings(before, ENV);

    const changed = await migrate(path);
    expect(changed.length).toBeGreaterThan(0);

    const after = read();
    expect(after.hosts.pi).toEqual({
      apiKey: "top-key",
      baseUrl: "http://127.0.0.1:9000",
      workspace: "shared-ws",
      peerName: "alice",
      aiPeer: "pi",
      schemaVersion: 2,
    });
    for (const dead of DEAD_HOST_KEYS) {
      expect(after.hosts.pi).not.toHaveProperty(dead);
    }

    // The top level and every other host are untouched
    expect(without(after, "pi")).toEqual(without(before, "pi"));

    // What pi resolves is what 1.0.1 resolved
    const settingsAfter = resolveSettings(after, ENV);
    for (const key of ["baseUrl", "workspace", "peerName", "aiPeer"] as const) {
      expect(settingsAfter[key]).toBe(settingsBefore[key]);
    }
    const store = new CredentialStore({ path, env: ENV });
    expect(store.resolve(settingsAfter.baseUrl)).toMatchObject({ token: "top-key" });
  });

  it("runs once: a second start changes nothing", async () => {
    write(keyedUser);
    await migrate(path);
    const once = bytes();
    expect(await migrate(path)).toEqual([]);
    expect(bytes()).toBe(once);
  });

  it("skips a file written by a newer plugin", async () => {
    write({ ...keyedUser, schemaVersion: 3 });
    const original = bytes();
    expect(await migrate(path)).toEqual([]);
    expect(bytes()).toBe(original);
  });

  it("leaves the honcho CLI's top-level grant with the CLI and asks pi to sign in", async () => {
    write(cliGrantUser);
    const before = read();
    await migrate(path);
    const after = read();

    // The CLI's grant, key and server stay at the top level, byte for byte
    expect(without(after, "pi")).toEqual(without(before, "pi"));
    expect(after.oauth).toEqual(cliGrantUser.oauth);
    // pi takes neither the CLI's grant nor the top-level key it shadowed
    expect(after.hosts.pi).not.toHaveProperty("oauth");
    expect(after.hosts.pi).not.toHaveProperty("apiKey");
    expect(after.hosts.pi).toMatchObject({ peerName: "alice", schemaVersion: 2 });
    expect(new CredentialStore({ path, env: ENV }).resolve("https://api.honcho.dev")).toBeNull();
  });
});

describe("M2: a file other Honcho plugins already share", () => {
  it("migrates pi beside an already-migrated host without touching it", async () => {
    const shared = {
      apiKey: "top-key",
      peerName: "alice",
      sessionStrategy: "per-directory",
      hosts: {
        claude_code: {
          apiKey: "cc-key",
          peerName: "alice",
          workspace: "agents",
          aiPeer: "claude",
          schemaVersion: 2,
        },
        opencode: { workspace: "oc", recallMode: "hybrid" },
        pi: { workspace: "pi-ws" },
      },
    };
    write(shared);

    // Two pi windows starting at once take the config lock in turn
    await Promise.all([migrate(path), migrate(path)]);

    const after = read();
    expect(without(after, "pi")).toEqual(without(shared, "pi"));
    // Defaults (cloud server, aiPeer "pi") are left unwritten
    expect(after.hosts.pi).toEqual({
      apiKey: "top-key",
      workspace: "pi-ws",
      peerName: "alice",
      schemaVersion: 2,
    });
    expect(resolveSettings(after, ENV)).toMatchObject({
      baseUrl: "https://api.honcho.dev",
      workspace: "pi-ws",
      peerName: "alice",
      aiPeer: "pi",
    });
  });
});
