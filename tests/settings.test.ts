import { describe, expect, it } from "vitest";
import type { JsonObject } from "../extensions/config-file.js";
import { endpointLabel, resolveSettings, toHonchoId } from "../extensions/settings.js";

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
