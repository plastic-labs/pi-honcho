import { describe, expect, it } from "vitest";
import type { JsonObject } from "../extensions/config-file.js";
import {
  ENABLED_ENV_NOTICE,
  endpointLabel,
  legacyEnvMessage,
  legacySourceNote,
  resolveSettings,
  toHonchoId,
  wasTurnedOff,
} from "../extensions/settings.js";

const ENV = { USER: "localuser" };

describe("resolveSettings", () => {
  it("reads only hosts.pi, never the top level or another host", () => {
    const file: JsonObject = {
      apiKey: "hch-v3-root",
      peerName: "root-user",
      environmentUrl: "http://localhost:8000",
      workspace: "root-ws",
      hosts: {
        claude_code: { peerName: "claude-user", workspace: "claude_code" },
        pi: { peerName: "user", aiPeer: "agent", schemaVersion: 2 },
      },
    };
    const s = resolveSettings(file, ENV);
    expect(s).toMatchObject({
      baseUrl: "https://api.honcho.dev",
      workspace: "pi",
      peerName: "user",
      aiPeer: "agent",
      sources: { baseUrl: "default", workspace: "default", peerName: "pi", aiPeer: "pi" },
    });
  });

  it("lets HONCHO_* env win and coerces invalid ids with a warning", () => {
    const s = resolveSettings(
      { hosts: { pi: { workspace: "w", baseUrl: "http://localhost:8000" } } },
      { ...ENV, HONCHO_PEER_NAME: "a b", HONCHO_BASE_URL: "https://staging.example" },
    );
    expect(s).toMatchObject({
      baseUrl: "https://staging.example",
      workspace: "w",
      peerName: "a-b",
      sources: { baseUrl: "env", workspace: "pi", peerName: "env" },
    });
    expect(s.warnings).toContain('peerName "a b" is not a valid Honcho id; using "a-b"');
  });

  it("toHonchoId and endpointLabel", () => {
    expect(toHonchoId("--a b--")).toBe("a-b");
    expect(toHonchoId("!!!")).toBe("user");
    expect(endpointLabel("https://api.honcho.dev")).toBe("api.honcho.dev");
  });
});

describe("1.0.x env names, read at runtime", () => {
  const pi = (block: JsonObject = {}): JsonObject => ({
    hosts: { pi: { schemaVersion: 2, ...block } },
  });

  it.each([
    [
      "HONCHO_WORKSPACE beats HONCHO_WORKSPACE_ID",
      { HONCHO_WORKSPACE: "new", HONCHO_WORKSPACE_ID: "old" },
      "new",
      false,
    ],
    ["HONCHO_WORKSPACE_ID beats hosts.pi", { HONCHO_WORKSPACE_ID: "old" }, "old", true],
    ["hosts.pi when neither is set", {}, "from-file", false],
  ])("workspace: %s", (_name, env, expected, legacy) => {
    const s = resolveSettings(pi({ workspace: "from-file" }), { ...ENV, ...env });
    expect(s.workspace).toBe(expected);
    expect(s.legacyEnv.some((l) => l.old === "HONCHO_WORKSPACE_ID")).toBe(legacy);
    expect(s.warnings.some((w) => w.startsWith("Workspace from HONCHO_WORKSPACE_ID"))).toBe(legacy);
  });

  it.each([
    [
      "HONCHO_BASE_URL first",
      {
        HONCHO_BASE_URL: "https://a.example",
        HONCHO_URL: "https://b.example",
        HONCHO_ENDPOINT: "local",
      },
      "https://a.example",
      false,
    ],
    [
      "then HONCHO_URL, with no warning",
      { HONCHO_URL: "https://b.example", HONCHO_ENDPOINT: "local" },
      "https://b.example",
      false,
    ],
    ["then HONCHO_ENDPOINT: local", { HONCHO_ENDPOINT: "local" }, "http://localhost:8000", true],
    [
      "then HONCHO_ENDPOINT: a URL without /v3",
      { HONCHO_ENDPOINT: "https://c.example/v3" },
      "https://c.example",
      true,
    ],
    ["then hosts.pi.baseUrl", {}, "https://file.example", false],
  ])("server: %s", (_name, env, expected, legacy) => {
    const s = resolveSettings(pi({ baseUrl: "https://file.example" }), { ...ENV, ...env });
    expect(s.baseUrl).toBe(expected);
    expect(s.legacyEnv.some((l) => l.old === "HONCHO_ENDPOINT")).toBe(legacy);
    expect(s.warnings.some((w) => w.includes("HONCHO_ENDPOINT"))).toBe(legacy);
  });

  it("names the old variable and its new name for the log and the status panel", () => {
    const [legacy] = resolveSettings(pi(), {
      ...ENV,
      HONCHO_WORKSPACE_ID: "client-acme",
    }).legacyEnv;
    expect(legacyEnvMessage(legacy!)).toBe(
      "HONCHO_WORKSPACE_ID=client-acme is in effect; rename it to HONCHO_WORKSPACE, or unset it and set workspace in hosts.pi to use one workspace everywhere",
    );
    expect(legacySourceNote(legacy!)).toBe(
      "from HONCHO_WORKSPACE_ID — the new name is HONCHO_WORKSPACE",
    );
  });

  it("HONCHO_ENABLED=false only adds a notice", () => {
    const s = resolveSettings(pi(), { ...ENV, HONCHO_ENABLED: "false" });
    expect(s.warnings).toContain(ENABLED_ENV_NOTICE);
    expect(resolveSettings(pi(), ENV).warnings).not.toContain(ENABLED_ENV_NOTICE);
  });
});

describe("wasTurnedOff", () => {
  it.each([
    ["hosts.pi.enabled false", { hosts: { pi: { enabled: false } } }, true],
    ['hosts.pi.enabled "false"', { hosts: { pi: { enabled: "false" } } }, true],
    ["top-level enabled false with no block value", { enabled: false, hosts: { pi: {} } }, true],
    [
      "block true wins over top-level false",
      { enabled: false, hosts: { pi: { enabled: true } } },
      false,
    ],
    ["enabled true", { hosts: { pi: { enabled: true } } }, false],
    ["no enabled key", { hosts: { pi: {} } }, false],
    [
      "already migrated (shown only once)",
      { hosts: { pi: { enabled: false, schemaVersion: 2 } } },
      false,
    ],
  ])("%s", (_name, file, expected) => {
    expect(wasTurnedOff(file as JsonObject)).toBe(expected);
  });
});
