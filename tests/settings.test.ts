import { describe, expect, it } from "vitest";
import type { JsonObject } from "../extensions/config-file.js";
import {
  disabledByEnv,
  endpointLabel,
  resolveSettings,
  toHonchoId,
  withLegacyEnv,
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

describe("legacy env names", () => {
  it("maps 1.0.x names onto the current ones, the current name winning", () => {
    const { env, deprecated } = withLegacyEnv({
      HONCHO_ENDPOINT: "http://127.0.0.1:9000",
      HONCHO_WORKSPACE: "current-ws",
      HONCHO_WORKSPACE_ID: "legacy-ws",
    });
    expect(env.HONCHO_BASE_URL).toBe("http://127.0.0.1:9000");
    expect(env.HONCHO_WORKSPACE).toBe("current-ws");
    expect(deprecated).toEqual([
      "HONCHO_ENDPOINT is deprecated; set HONCHO_BASE_URL instead",
      "HONCHO_WORKSPACE_ID is deprecated; set HONCHO_WORKSPACE instead",
    ]);
    const settings = resolveSettings({}, { HONCHO_URL: "http://127.0.0.1:9001", USER: "u" });
    expect(settings.baseUrl).toBe("http://127.0.0.1:9001");
    expect(settings.sources.baseUrl).toBe("env");
    expect(settings.warnings).toContain("HONCHO_URL is deprecated; set HONCHO_BASE_URL instead");
  });

  it("turns pi-honcho off only for HONCHO_ENABLED=false", () => {
    expect(disabledByEnv({ HONCHO_ENABLED: "false" })).toBe(true);
    expect(disabledByEnv({ HONCHO_ENABLED: " FALSE " })).toBe(true);
    expect(disabledByEnv({ HONCHO_ENABLED: "true" })).toBe(false);
    expect(disabledByEnv({})).toBe(false);
  });
});
