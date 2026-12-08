import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  envMismatches,
  hasEnvrc,
  isUpgradeStart,
  transferEnv,
  transferNotice,
} from "../extensions/env-transfer.js";
import { resolveSettings } from "../extensions/settings.js";

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-honcho-env-"));
  path = join(dir, ".honcho", "config.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const write = (config: unknown) => {
  mkdirSync(join(dir, ".honcho"), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
};
const read = () => JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
const without = (file: Record<string, any>, host: string) => {
  const copy = structuredClone(file);
  delete copy.hosts?.[host];
  return copy;
};

const OLD = { HONCHO_ENDPOINT: "https://honcho.example.com/v3", HONCHO_WORKSPACE_ID: "legacy-ws" };

describe("one-time env transfer", () => {
  it("moves HONCHO_ENDPOINT and HONCHO_WORKSPACE_ID into hosts.pi once, untouched elsewhere", async () => {
    const file = {
      apiKey: "root-key",
      peerName: "root",
      hosts: {
        pi: { apiKey: "pi-key", schemaVersion: 2 },
        claude_code: { peerName: "c", schemaVersion: 2 },
      },
    };
    write(file);
    const before = without(read(), "pi");

    const moved = await transferEnv(path, OLD);
    expect(moved).toEqual([
      { old: "HONCHO_ENDPOINT", value: "https://honcho.example.com", field: "baseUrl" },
      { old: "HONCHO_WORKSPACE_ID", value: "legacy-ws", field: "workspace" },
    ]);
    const after = read();
    expect(after.hosts.pi).toMatchObject({
      apiKey: "pi-key",
      baseUrl: "https://honcho.example.com",
      workspace: "legacy-ws",
    });
    expect(without(after, "pi")).toEqual(before);

    const bytes = readFileSync(path, "utf8");
    expect(await transferEnv(path, OLD)).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(bytes);
  });

  it("on the upgrade start, overwrites the file's value, as 1.0.x let the env win", async () => {
    write({ hosts: { pi: { workspace: "from-file", apiKey: "pi-key" } } });
    expect(isUpgradeStart(path)).toBe(true);
    const moved = await transferEnv(path, { HONCHO_WORKSPACE_ID: "env-ws" }, { upgrade: true });
    expect(moved).toEqual([{ old: "HONCHO_WORKSPACE_ID", value: "env-ws", field: "workspace" }]);
    expect(read().hosts.pi).toMatchObject({ workspace: "env-ws", apiKey: "pi-key" });
    expect(isUpgradeStart(path)).toBe(false);
    // Later starts only fill an empty field
    expect(await transferEnv(path, { HONCHO_WORKSPACE_ID: "other-ws" })).toEqual([]);
    expect(read().hosts.pi.workspace).toBe("env-ws");
  });

  it("on the upgrade start, still skips an old var whose new name is set", async () => {
    write({ hosts: { pi: { workspace: "from-file" } } });
    expect(
      await transferEnv(
        path,
        { HONCHO_WORKSPACE_ID: "env-ws", HONCHO_WORKSPACE: "new" },
        { upgrade: true },
      ),
    ).toEqual([]);
    expect(read().hosts.pi.workspace).toBe("from-file");
  });

  it("maps HONCHO_ENDPOINT=local to a local Honcho", async () => {
    write({ hosts: { pi: { schemaVersion: 2 } } });
    await transferEnv(path, { HONCHO_ENDPOINT: "local" });
    expect(read().hosts.pi.baseUrl).toBe("http://localhost:8000");
  });

  it("never overwrites a value hosts.pi already has", async () => {
    write({ hosts: { pi: { workspace: "mine", schemaVersion: 2 } } });
    expect(await transferEnv(path, { HONCHO_WORKSPACE_ID: "legacy-ws" })).toEqual([]);
    expect(read().hosts.pi.workspace).toBe("mine");
  });

  it("moves nothing while the current name is set", async () => {
    write({ hosts: { pi: { schemaVersion: 2 } } });
    expect(
      await transferEnv(path, {
        ...OLD,
        HONCHO_BASE_URL: "https://x.example",
        HONCHO_WORKSPACE: "ws",
      }),
    ).toEqual([]);
    expect(read().hosts.pi).toEqual({ schemaVersion: 2 });
  });

  it("creates the file when there is none", async () => {
    expect(existsSync(path)).toBe(false);
    await transferEnv(path, { HONCHO_WORKSPACE_ID: "legacy-ws" });
    const file = read();
    expect(Object.keys(file)).toEqual(["hosts"]);
    expect(file.hosts.pi.workspace).toBe("legacy-ws");
  });

  it("does nothing, and writes no file, when no old name is set", async () => {
    expect(await transferEnv(path, { HONCHO_URL: "http://localhost:8000" })).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });

  it("names what moved, and warns when a .envrc may make it per project", () => {
    const moves = [{ old: "HONCHO_WORKSPACE_ID", value: "legacy-ws", field: "workspace" as const }];
    expect(transferNotice(moves, false)).toBe(
      "Moved HONCHO_WORKSPACE_ID=legacy-ws → hosts.pi.workspace. HONCHO_WORKSPACE_ID is no longer read; you can delete it.",
    );
    expect(transferNotice(moves, true)).toContain("A .envrc is in effect here");
    const project = join(dir, "repo", "src");
    mkdirSync(project, { recursive: true });
    expect(hasEnvrc(project)).toBe(false);
    writeFileSync(join(dir, "repo", ".envrc"), "export HONCHO_WORKSPACE_ID=x\n");
    expect(hasEnvrc(project)).toBe(true);
  });
});

describe("after the transfer", () => {
  it("never reads the old names again: the file decides", () => {
    const file = { hosts: { pi: { workspace: "moved", baseUrl: "https://honcho.example.com" } } };
    const settings = resolveSettings(file, {
      USER: "u",
      HONCHO_WORKSPACE_ID: "moved",
      HONCHO_ENDPOINT: "https://honcho.example.com",
    });
    expect(settings.workspace).toBe("moved");
    expect(settings.sources.workspace).toBe("pi");
    expect(settings.warnings).toEqual([]);

    const other = resolveSettings(
      {},
      { USER: "u", HONCHO_WORKSPACE_ID: "legacy-ws", HONCHO_ENDPOINT: "http://localhost:9" },
    );
    expect(other.workspace).toBe("pi");
    expect(other.baseUrl).toBe("https://api.honcho.dev");
  });

  it("says once per start when an old name differs from the file, e.g. a project's .envrc", () => {
    const file = { hosts: { pi: { workspace: "moved" } } };
    const env = { USER: "u", HONCHO_WORKSPACE_ID: "project-ws" };
    expect(envMismatches(file, env)).toEqual([
      "HONCHO_WORKSPACE_ID=project-ws is no longer read (hosts.pi.workspace is moved); rename it to HONCHO_WORKSPACE in this shell or .envrc to use it here",
    ]);
    expect(resolveSettings(file, env).warnings).toEqual(envMismatches(file, env));
    expect(envMismatches(file, { ...env, HONCHO_WORKSPACE: "x" })).toEqual([]);
    expect(envMismatches(file, { USER: "u", HONCHO_WORKSPACE_ID: "moved" })).toEqual([]);
  });

  it("keeps HONCHO_URL, the SDK's own name, as the base URL with no warning", () => {
    const settings = resolveSettings({}, { HONCHO_URL: "http://127.0.0.1:9001", USER: "u" });
    expect(settings.baseUrl).toBe("http://127.0.0.1:9001");
    expect(settings.sources.baseUrl).toBe("env");
    expect(settings.warnings).toEqual([]);
    const both = resolveSettings(
      {},
      { HONCHO_URL: "http://a:1", HONCHO_BASE_URL: "http://b:2", USER: "u" },
    );
    expect(both.baseUrl).toBe("http://b:2");
  });
});
