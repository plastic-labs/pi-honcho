import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import honcho from "../../extensions/index.js";
import { MockHoncho } from "./mock-honcho.js";
import { startPi } from "./pi-harness.js";
import type { PiHarness } from "./pi-harness.js";

const ENV = "PI_HONCHO_PARENT_SESSION";
const OTHER_PID = process.pid + 1;
const LABELS = { subagent: true, parent_session_id: "parent-123" };

const mock = new MockHoncho();
const open: PiHarness[] = [];
let root = "";

beforeAll(async () => {
  await mock.start();
  root = mkdtempSync(join(tmpdir(), "pi-honcho-sub-"));
  mkdirSync(join(root, ".honcho"), { recursive: true });
  const configPath = join(root, ".honcho", "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      hosts: { pi: { apiKey: "hch-test", peerName: "user", workspace: "testws", aiPeer: "ai" } },
    }),
  );
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("HONCHO_") || key.startsWith("PI_")) vi.stubEnv(key, undefined);
  }
  vi.stubEnv("HOME", root);
  vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
  vi.stubEnv("HONCHO_CONFIG_PATH", configPath);
  vi.stubEnv("HONCHO_BASE_URL", mock.baseUrl);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  delete process.env[ENV];
  await mock.stop();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  mock.reset();
  delete process.env[ENV];
});

afterEach(async () => {
  for (const pi of open.splice(0)) await pi.shutdown();
});

/** Each boot runs the extension factory again in this process, as /new and reload do. */
const boot = async (): Promise<PiHarness> => {
  const pi = await startPi({
    cwd: join(root, "proj"),
    agentDir: join(root, "agent"),
    extension: honcho,
  });
  open.push(pi);
  return pi;
};

const saved = () =>
  mock
    .calls("messages")
    .flatMap(
      (r) =>
        (r.body as { messages: { content: string; peer_id: string; metadata: unknown }[] })
          .messages,
    )
    .map((m) => ({ content: m.content, peer: m.peer_id, metadata: m.metadata }));

const run = async (pi: PiHarness, ...prompts: string[]) => {
  pi.script(...prompts.map((prompt) => `re: ${prompt}`));
  for (const prompt of prompts) await pi.session.prompt(prompt);
  await pi.shutdown();
};

const base = (pi: PiHarness) => ({
  source: "pi",
  pi_session: pi.session.sessionManager.getSessionId(),
});

describe("sub-agent labels", () => {
  it("labels every message of a sub-agent, and only its first prompt as the hand-off", async () => {
    process.env[ENV] = `${OTHER_PID}:parent-123`;
    const pi = await boot();
    await run(pi, "Task: compute 17*23", "and double it");
    const meta = { ...base(pi), ...LABELS };
    expect(saved()).toEqual([
      { content: "Task: compute 17*23", peer: "user", metadata: { ...meta, handoff: true } },
      { content: "re: Task: compute 17*23", peer: "ai", metadata: meta },
      { content: "and double it", peer: "user", metadata: meta },
      { content: "re: and double it", peer: "ai", metadata: meta },
    ]);
  });

  it("adds nothing without the variable, and exports this session for child processes", async () => {
    const pi = await boot();
    expect(process.env[ENV]).toBe(`${process.pid}:${base(pi).pi_session}`);
    await run(pi, "hello there");
    expect(saved().map((m) => m.metadata)).toEqual([base(pi), base(pi)]);
  });

  it("adds nothing to a second session in the same process", async () => {
    await run(await boot(), "first session");
    mock.reset();
    const next = await boot();
    await run(next, "second session");
    expect(saved().map((m) => m.metadata)).toEqual([base(next), base(next)]);
    expect(process.env[ENV]).toBe(`${process.pid}:${base(next).pi_session}`);
  });

  it("keeps a sub-agent's labels, without a second hand-off, after the factory re-runs", async () => {
    process.env[ENV] = `${OTHER_PID}:parent-123`;
    await run(await boot(), "Task: one");
    mock.reset();
    const next = await boot();
    await run(next, "after /new");
    const meta = { ...base(next), ...LABELS };
    expect(saved().map((m) => m.metadata)).toEqual([meta, meta]);
  });

  it("labels no later message when the hand-off itself is a slash command and isn't saved", async () => {
    process.env[ENV] = `${OTHER_PID}:parent-123`;
    const pi = await boot();
    await run(pi, "/no-such:command do it", "typed later");
    const meta = { ...base(pi), ...LABELS };
    expect(saved().map((m) => m.metadata)).toEqual([meta, meta, meta]);
  });
});
