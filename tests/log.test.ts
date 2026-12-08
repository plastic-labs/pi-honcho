import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_LOG_BYTES, log, logPath } from "../extensions/log.js";

describe("log", () => {
  it("appends JSON lines beside the config file and rotates once past the cap", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-honcho-log-"));
    const path = logPath(join(dir, "config.json"));
    expect(path).toBe(join(dir, "pi-honcho.log"));
    log("connected", { session: "s1" }, path);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      event: "connected",
      session: "s1",
    });

    writeFileSync(path, "x".repeat(MAX_LOG_BYTES + 1));
    log("messages.saved", {}, path);
    expect(statSync(`${path}.1`).size).toBe(MAX_LOG_BYTES + 1);
    expect(readFileSync(path, "utf8")).toContain('"event":"messages.saved"');
    rmSync(dir, { recursive: true, force: true });
  });
});
