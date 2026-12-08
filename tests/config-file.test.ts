import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ConfigParseError,
  HOST,
  displayPath,
  getConfigPath,
  hostBlock,
  readConfig,
  readConfigStrict,
  updateHost,
  writeConfigAtomic,
} from "../extensions/config-file.js";
import type { JsonObject } from "../extensions/config-file.js";

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-honcho-config-"));
  path = join(dir, ".honcho", "config.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const write = (content: string) => {
  mkdirSync(join(dir, ".honcho"), { recursive: true });
  writeFileSync(path, content);
};

describe("getConfigPath", () => {
  it("honors HONCHO_CONFIG_PATH verbatim", () => {
    expect(getConfigPath({ HONCHO_CONFIG_PATH: "/x/y.json", HOME: "/home/u" })).toBe("/x/y.json");
  });

  it("falls back to ~/.honcho/config.json under HOME", () => {
    expect(getConfigPath({ HOME: "/home/u" })).toBe("/home/u/.honcho/config.json");
  });
});

describe("displayPath", () => {
  it("abbreviates paths under HOME", () => {
    const home = process.env.HOME ?? "/nonexistent";
    expect(displayPath(`${home}/.honcho/config.json`)).toBe("~/.honcho/config.json");
    expect(displayPath("/etc/honcho.json")).toBe("/etc/honcho.json");
  });
});

describe("readConfigStrict", () => {
  it("returns {} when the file is missing", () => {
    expect(readConfigStrict(path)).toEqual({});
  });

  it("returns {} for an empty or whitespace-only file", () => {
    write("");
    expect(readConfigStrict(path)).toEqual({});
    write("  \n\t");
    expect(readConfigStrict(path)).toEqual({});
  });

  it("throws ConfigParseError on invalid JSON, keeping the cause", () => {
    write('{"apiKey": "k",');
    const error = (() => {
      try {
        readConfigStrict(path);
      } catch (e) {
        return e;
      }
      return undefined;
    })();
    expect(error).toBeInstanceOf(ConfigParseError);
    expect((error as ConfigParseError).path).toBe(path);
    expect((error as ConfigParseError).message).toBe(
      `${path} is not valid JSON; pi will not overwrite it`,
    );
    expect((error as ConfigParseError).cause).toBeInstanceOf(SyntaxError);
  });

  it("parses an object", () => {
    write('{"apiKey":"k","hosts":{"pi":{"workspace":"w"}}}');
    expect(readConfigStrict(path)).toEqual({ apiKey: "k", hosts: { pi: { workspace: "w" } } });
  });

  it("rethrows read errors other than ENOENT", () => {
    mkdirSync(path, { recursive: true });
    expect(() => readConfigStrict(path)).toThrow(/EISDIR/);
    expect(readConfig(path)).toEqual({});
  });
});

describe("readConfig", () => {
  it("never throws", () => {
    write("not json");
    expect(readConfig(path)).toEqual({});
  });
});

describe("writeConfigAtomic", () => {
  it("creates the directory, writes mode 0600 JSON with a trailing newline", () => {
    writeConfigAtomic({ apiKey: "k", nested: { a: [1, 2] } }, path);
    const raw = readFileSync(path, "utf8");
    expect(raw).toBe(`${JSON.stringify({ apiKey: "k", nested: { a: [1, 2] } }, null, 2)}\n`);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, ".honcho")).mode & 0o777).toBe(0o700);
  });

  it("tightens an existing world-readable file to 0600", () => {
    write("{}");
    chmodSync(path, 0o644);
    writeConfigAtomic({ a: 1 }, path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("leaves no temp files behind", () => {
    writeConfigAtomic({ a: 1 }, path);
    writeConfigAtomic({ a: 2 }, path);
    expect(readdirSync(join(dir, ".honcho"))).toEqual(["config.json"]);
  });
});

describe("updateHost", () => {
  it("changes only hosts.pi, marks it schema 2 and keeps everything else", () => {
    const original = {
      apiKey: "root-key",
      oauth: { accessToken: "at", refreshToken: "rt", accessExpiresAt: 1, clientId: "honcho-cli" },
      hosts: {
        claude_code: { injection: { perTurn: ["dialectic"] } },
        pi: { workspace: "claude_code", aiPeer: "pi", futureKey: { x: 1 } },
      },
    };
    write(JSON.stringify(original));
    updateHost({ peerName: "user", aiPeer: undefined }, path);
    const expected = structuredClone(original) as JsonObject;
    (expected.hosts as { pi: JsonObject }).pi = {
      workspace: "claude_code",
      futureKey: { x: 1 },
      peerName: "user",
      schemaVersion: 2,
    };
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(expected);
  });

  it("starts a block not migrated yet from what 1.0.1 read, and drops its key on a server move", () => {
    write(
      JSON.stringify({ apiKey: "top-key", baseUrl: "http://127.0.0.1:18012", hosts: { pi: {} } }),
    );
    const pi = () => JSON.parse(readFileSync(path, "utf8")).hosts.pi;
    updateHost({ peerName: "user" }, path);
    expect(pi()).toEqual({
      apiKey: "top-key",
      baseUrl: "http://127.0.0.1:18012",
      peerName: "user",
      schemaVersion: 2,
    });
    updateHost({ baseUrl: "http://127.0.0.1:9000" }, path);
    expect(pi()).toEqual({ baseUrl: "http://127.0.0.1:9000", peerName: "user", schemaVersion: 2 });
  });

  it("refuses to write over a file that does not parse or is newer than it understands", () => {
    write("{oops");
    expect(() => updateHost({ peerName: "user" }, path)).toThrow(ConfigParseError);
    expect(readFileSync(path, "utf8")).toBe("{oops");
    write('{"schemaVersion":3}');
    expect(() => updateHost({ peerName: "user" }, path)).toThrow(/newer Honcho plugin/);
    expect(readFileSync(path, "utf8")).toBe('{"schemaVersion":3}');
  });
});

describe("hostBlock", () => {
  it("returns hosts.pi by reference when present", () => {
    const config: JsonObject = { hosts: { pi: { workspace: "w" } } };
    const block = hostBlock(config);
    block.aiPeer = "pi";
    expect(config).toEqual({ hosts: { pi: { workspace: "w", aiPeer: "pi" } } });
    expect(HOST).toBe("pi");
  });

  it("returns a detached {} when absent or malformed", () => {
    for (const config of [
      {},
      { hosts: [] },
      { hosts: { pi: "x" } },
      { hosts: null },
    ] as JsonObject[]) {
      const before = JSON.stringify(config);
      hostBlock(config).x = 1;
      expect(JSON.stringify(config)).toBe(before);
    }
  });
});
