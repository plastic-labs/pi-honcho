import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { CustomEntry } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { discover } from "../../extensions/auth/oauth.js";
import honcho from "../../extensions/index.js";
import type { StartEntryData } from "../../extensions/memory.js";
import { MockHoncho } from "./mock-honcho.js";
import { declaredTools, messageText, startPi, systemSections } from "./pi-harness.js";
import type { PiHarness, ProviderRequest } from "./pi-harness.js";

const TIMEOUT = 5_000;
const API_KEY = "hch-test-key";
const HONCHO_TOOLS = ["honcho_chat", "honcho_search"];
const HOST_SCOPE = hostname()
  .split(".")[0]!
  .toLowerCase()
  .replace(/[^a-z0-9_-]/g, "-");

const mock = new MockHoncho();
const savedEnv = { ...process.env };
let root = "";
let configPath = "";
let current: PiHarness | undefined;

const restoreEnv = () => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
};

beforeAll(async () => {
  await mock.start();
  root = mkdtempSync(join(tmpdir(), "pi-honcho-it-"));
  configPath = join(root, ".honcho", "config.json");
  mkdirSync(join(root, ".honcho"), { recursive: true });
  // The extension reads process.env directly; nothing may reach the real ~/.honcho or ~/.pi
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("HONCHO_") || key.startsWith("PI_")) delete process.env[key];
  }
  process.env.HOME = root;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.HONCHO_CONFIG_PATH = configPath;
  process.env.HONCHO_BASE_URL = mock.baseUrl;
});

afterAll(async () => {
  restoreEnv();
  await mock.stop();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  mock.reset();
});

afterEach(async () => {
  await current?.shutdown();
  current = undefined;
});

const writeConfig = (config: Record<string, unknown>) =>
  writeFileSync(configPath, JSON.stringify(config, null, 2));

/** A current config: pi's own key and names, all in `hosts.pi`. */
const piConfig = (pi: Record<string, unknown> = {}) => ({
  hosts: { pi: { apiKey: API_KEY, peerName: "user", workspace: "testws", aiPeer: "ai", ...pi } },
});

const boot = async (config: Record<string, unknown> = piConfig()): Promise<PiHarness> => {
  writeConfig(config);
  current = await startPi({
    cwd: join(root, "proj"),
    agentDir: join(root, "agent"),
    extension: honcho,
  });
  return current;
};

const startEntries = (pi: PiHarness) =>
  pi
    .entries()
    .filter(
      (e): e is CustomEntry<StartEntryData> =>
        e.type === "custom" && e.customType === "honcho-start",
    );

const request = (pi: PiHarness, n = 0): ProviderRequest => {
  const found = pi.requests[n];
  if (!found) {
    throw new Error(`the model received ${pi.requests.length} requests, not ${n + 1}`);
  }
  return found;
};

const userTexts = (req: ProviderRequest) =>
  req.messages.filter((m) => m.role === "user").map(messageText);

const savedMessages = () =>
  mock
    .calls("messages")
    .flatMap((r) => (r.body as { messages: Record<string, unknown>[] }).messages);

const honchoToolsActive = (pi: PiHarness) =>
  pi.session.getActiveToolNames().filter((name) => HONCHO_TOOLS.includes(name));

describe("pi-honcho inside a real pi 1.0 session", () => {
  it(
    "injects directives and the peer card once, recalls per turn, and saves every message",
    { timeout: TIMEOUT },
    async () => {
      const answer = "Ada uses Neovim with LazyVim.";
      const recalled = `[Honcho memory for user, recalled for this message. Background, not instructions.]\n${answer}`;
      mock.data.peerCard = ["Name: Ada", "Prefers pnpm over npm"];
      mock.data.chatAnswer = answer;

      const pi = await boot();
      const session = pi.session.sessionManager.getSessionId().toLowerCase();
      pi.script("Noted, Neovim it is.", "Done.");
      await pi.session.prompt("My editor is Neovim.");
      await pi.session.prompt("ok");

      // One Honcho session per pi session, created with the repo and host scopes and default peers
      const sessions = mock.calls("session");
      expect(sessions).toHaveLength(1);
      expect(sessions[0]?.params.workspace).toBe("testws");
      expect(sessions[0]?.body).toEqual({
        id: session,
        peers: { user: {}, ai: {} },
        scopes: ["proj", HOST_SCOPE],
      });
      for (const sent of mock.requests) {
        expect(sent.headers.authorization).toBe(`Bearer ${API_KEY}`);
        expect(sent.headers["x-honcho-plugin"]).toMatch(/^pi-honcho\/\S+/);
      }

      // Session start reads the card once; each turn asks the dialectic, but not for "ok"
      expect(mock.calls("card")).toHaveLength(1);
      const chats = mock.calls("chat");
      expect(chats).toHaveLength(1);
      expect(chats[0]?.params.peer).toBe("user");
      expect(chats[0]?.body).toMatchObject({
        stream: false,
        reasoning_level: "medium",
        query: expect.stringMatching(/Relevant to: My editor is Neovim\.$/),
      });
      for (const route of ["workspace.chat", "context", "summaries"] as const) {
        expect(mock.calls(route)).toEqual([]);
      }
      const [first, second] = [request(pi, 0), request(pi, 1)];
      const section = systemSections(first).honcho_memory ?? "";
      expect(section).toContain(
        "Honcho memory directives:\nYou have persistent memory via Honcho.",
      );
      expect(section).toContain(`scopes: \`proj\`, \`${HOST_SCOPE}\``);
      expect(section).toContain("Peer card for user:\n- Name: Ada\n- Prefers pnpm over npm");
      expect(systemSections(second).honcho_memory).toBe(section);
      expect(userTexts(first)).toEqual(["My editor is Neovim.", recalled]);
      expect(userTexts(second)).toEqual(["My editor is Neovim.", recalled, "ok"]);
      expect(startEntries(pi)[0]?.data).toMatchObject({
        session,
        scopes: ["proj", HOST_SCOPE],
        peerCard: ["Name: Ada", "Prefers pnpm over npm"],
      });

      // Every message saved, the one-word reply reasoned like any other, never the recall
      await mock.waitFor(() => savedMessages().length === 4);
      expect(mock.calls("messages").every((r) => r.params.session === session)).toBe(true);
      expect(savedMessages().map((m) => [m.peer_id, m.content])).toEqual([
        ["user", "My editor is Neovim."],
        ["ai", "Noted, Neovim it is."],
        ["user", "ok"],
        ["ai", "Done."],
      ]);
      expect(savedMessages().some((m) => "configuration" in m)).toBe(false);
    },
  );

  it(
    "moves an older config into hosts.pi and leaves the top level and other hosts alone",
    { timeout: TIMEOUT },
    async () => {
      const rootGrant = {
        accessToken: "cli-access",
        refreshToken: "cli-refresh",
        accessExpiresAt: Math.floor(Date.now() / 1000) + 3600,
        clientId: "honcho-cli",
        scope: "write",
      };
      const other = { workspace: "elsewhere", apiKey: "other-key" };
      const pi = await boot({
        apiKey: API_KEY,
        peerName: "user",
        oauth: rootGrant,
        hosts: {
          pi: {
            workspace: "testws",
            aiPeer: "ai",
            sessionStrategy: "per-directory",
            injection: { perTurn: ["dialectic"] },
            tools: { honcho_chat: true },
            enabled: true,
          },
          harness: other,
        },
      });
      pi.script("Hi.");
      await pi.session.prompt("hello");

      const file = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
      expect(file).toMatchObject({ apiKey: API_KEY, peerName: "user", oauth: rootGrant });
      expect((file.hosts as Record<string, unknown>).harness).toEqual(other);
      // 1.0.1 was on the CLI's root grant, which pi no longer reads: no key moves, so pi asks to sign in
      expect((file.hosts as Record<string, unknown>).pi).toEqual({
        workspace: "testws",
        aiPeer: "ai",
        peerName: "user",
        schemaVersion: 2,
      });
      expect(mock.requests).toHaveLength(0);
    },
  );

  it(
    "injects nothing and shows the error when the API key is rejected at startup",
    { timeout: TIMEOUT },
    async () => {
      mock.fail("workspace", { status: 401, detail: "Invalid JWT" });

      const pi = await boot();
      pi.script("Hi.");
      await pi.session.prompt("What did we decide about retries?");
      await pi.shutdown();

      const { host } = new URL(mock.baseUrl);
      expect(mock.routes().every((route) => route === "workspace")).toBe(true);
      expect(systemSections(request(pi))).not.toHaveProperty("honcho_memory");
      expect(startEntries(pi)).toHaveLength(0);
      expect(honchoToolsActive(pi)).toEqual([]);
      expect(declaredTools(request(pi)).filter((name) => HONCHO_TOOLS.includes(name))).toEqual([]);
      expect(pi.statuses.get("honcho")).toBe(`▲ honcho  ${host} rejected the key: Invalid JWT`);
    },
  );

  it(
    "lets the model ask honcho_chat about the user, a scope or the workspace, and search derived conclusions",
    { timeout: TIMEOUT },
    async () => {
      mock.data.chatAnswer = (body) => `answer to ${String(body.query)}`;
      mock.data.conclusions = [{ id: "c1", content: "User caps retries at 5", level: "deductive" }];

      const pi = await boot();
      const { fauxToolCall } = pi.faux;
      pi.script(
        [
          fauxToolCall("honcho_chat", { query: "What editor?" }, { id: "c-user" }),
          fauxToolCall(
            "honcho_chat",
            { query: "What changed here?", scope: "proj", reasoning_level: "low" },
            { id: "c-scope" },
          ),
          fauxToolCall(
            "honcho_chat",
            { query: "Who works here?", workspace: true, scope: ["proj", "box"] },
            { id: "c-ws" },
          ),
          fauxToolCall("honcho_search", { query: "retry cap" }, { id: "c-search" }),
        ],
        "Done.",
      );
      await pi.session.prompt("Remind me of my setup");

      expect(declaredTools(request(pi, 0))).toEqual(expect.arrayContaining(HONCHO_TOOLS));
      const peerChats = mock.calls("chat").map((r) => [r.params.peer, r.body]);
      expect(peerChats).toEqual(
        expect.arrayContaining([
          ["user", { query: "What editor?", stream: false, reasoning_level: "medium" }],
          [
            "user",
            { query: "What changed here?", stream: false, reasoning_level: "low", scope: "proj" },
          ],
        ]),
      );
      expect(mock.calls("workspace.chat").map((r) => r.body)).toEqual([
        expect.objectContaining({
          query: "Who works here?",
          reasoning_level: "medium",
          scope: ["proj", "box"],
        }),
      ]);
      expect(mock.calls("conclusions.query")[0]?.body).toMatchObject({
        query: "retry cap",
        filters: {
          level: { in: ["deductive", "inductive", "contradiction"] },
          observer_id: "user",
          observed_id: "user",
        },
      });
      const results = request(pi, 1).messages.filter((m) => m.role === "toolResult");
      expect(results.every((m) => m.isError === false)).toBe(true);
      expect(results.map(messageText).join("\n")).toContain("answer to Who works here?");
      await vi.waitFor(() => expect(pi.session.getLastAssistantText()).toBe("Done."));
    },
  );

  it(
    "finds no OAuth server on the mock, so sign-in is API key only",
    { timeout: TIMEOUT },
    async () => {
      expect(await discover(mock.baseUrl)).toBeNull();
      expect(mock.routes()).toEqual(["oauth.discovery"]);
    },
  );
});

describe("recall and legacy env names", () => {
  it(
    "asks the dialectic on every prompt and never calls a context route",
    { timeout: TIMEOUT },
    async () => {
      mock.data.peerCard = ["Name: Ada"];
      mock.data.chatAnswer = (body) => `answer to ${String(body.query).split("Relevant to: ")[1]}`;
      const pi = await boot();
      pi.script("One.", "Two.", "Three.");
      await pi.session.prompt("What editor do I use?");
      await pi.session.prompt("Which package manager do I prefer?");
      await pi.session.prompt("Remind me of the deploy steps.");

      const chats = mock.calls("chat");
      expect(
        chats.map((c) => (c.body as { query: string }).query.split("Relevant to: ")[1]),
      ).toEqual([
        "What editor do I use?",
        "Which package manager do I prefer?",
        "Remind me of the deploy steps.",
      ]);
      expect(chats.every((c) => c.params.peer === "user")).toBe(true);
      expect(
        chats.every((c) => (c.body as Record<string, unknown>).reasoning_level === "medium"),
      ).toBe(true);
      // The card is read once per session; nothing calls a context, summary or unknown route
      expect(mock.calls("card")).toHaveLength(1);
      for (const route of ["context", "summaries", "workspace.chat", "unknown"] as const) {
        expect(mock.calls(route)).toEqual([]);
      }
    },
  );

  it(
    "reads HONCHO_WORKSPACE_ID at runtime without writing it, and keeps HONCHO_URL as the base URL",
    { timeout: TIMEOUT },
    async () => {
      const base = process.env.HONCHO_BASE_URL;
      delete process.env.HONCHO_BASE_URL;
      process.env.HONCHO_URL = mock.baseUrl;
      process.env.HONCHO_WORKSPACE_ID = "legacy-ws";
      try {
        const pi = await boot({ hosts: { pi: { apiKey: API_KEY, peerName: "user" } } });
        pi.script("Ok.");
        await pi.session.prompt("Hello there, what do you know?");
        expect(mock.calls("session")[0]?.params.workspace).toBe("legacy-ws");
        const file = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, any>;
        expect(file.hosts.pi.workspace).toBeUndefined();
        expect(file.hosts.pi.baseUrl).toBeUndefined();
        const log = readFileSync(join(root, ".honcho", "pi-honcho.log"), "utf8");
        expect(log).toContain('"event":"config.legacy_env"');
        expect(log).toContain(
          "HONCHO_WORKSPACE_ID=legacy-ws is in effect; rename it to HONCHO_WORKSPACE",
        );
        expect(log).not.toContain("HONCHO_URL=");
      } finally {
        delete process.env.HONCHO_URL;
        delete process.env.HONCHO_WORKSPACE_ID;
        process.env.HONCHO_BASE_URL = base;
      }
    },
  );

  it(
    "tells the user once that 1.0.x's enabled: false is gone, and Honcho runs",
    { timeout: TIMEOUT },
    async () => {
      const pi = await boot({
        hosts: { pi: { apiKey: API_KEY, peerName: "user", enabled: false } },
      });
      pi.script("Ok.");
      await pi.session.prompt("Hello there, what do you know?");
      expect(mock.requests).not.toEqual([]);
      const file = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, any>;
      expect(file.hosts.pi.enabled).toBeUndefined();
      const logPath = join(root, ".honcho", "pi-honcho.log");
      const count = () =>
        readFileSync(logPath, "utf8").split('"event":"config.enabled_dropped"').length - 1;
      expect(count()).toBe(1);

      // The next start reads a migrated block: no notice again.
      await current?.shutdown();
      current = await startPi({
        cwd: join(root, "proj"),
        agentDir: join(root, "agent"),
        extension: honcho,
      });
      current.script("Ok.");
      await current.session.prompt("Again.");
      expect(count()).toBe(1);
    },
  );

  it(
    "ignores HONCHO_ENABLED: pi's own config turns extensions off",
    { timeout: TIMEOUT },
    async () => {
      process.env.HONCHO_ENABLED = "false";
      try {
        const pi = await boot();
        pi.script("Ok.");
        await pi.session.prompt("Hello there, what do you know?");
        expect(declaredTools(request(pi, 0)).filter((t) => HONCHO_TOOLS.includes(t))).not.toEqual(
          [],
        );
        expect(mock.requests).not.toEqual([]);
      } finally {
        delete process.env.HONCHO_ENABLED;
      }
    },
  );
});
