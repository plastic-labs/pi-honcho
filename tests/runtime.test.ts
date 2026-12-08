import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ServerError } from "@honcho-ai/sdk";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonObject } from "../extensions/config-file.js";
import {
  CLI_SIGN_IN_NOTICE,
  HonchoRuntime,
  SCOPES_DENIED_NOTICE,
  isNewToHoncho,
} from "../extensions/runtime.js";
import { MockHoncho } from "./integration/mock-honcho.js";

const TIMEOUT = 5_000;
const API_KEY = "hch-pi-key";
const SIGNED_OUT = "Not signed in to Honcho. Run /honcho login.";

const mock = new MockHoncho();
const savedEnv = { ...process.env };
// Captured before any test fakes timers, so waits can still let sockets make progress
const realSetTimeout = globalThis.setTimeout;
let root = "";
let configPath = "";
const runtimes: HonchoRuntime[] = [];

beforeAll(async () => {
  await mock.start();
  root = mkdtempSync(join(tmpdir(), "pi-honcho-runtime-"));
  configPath = join(root, ".honcho", "config.json");
  mkdirSync(join(root, ".honcho"), { recursive: true });
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("HONCHO_") || key.startsWith("PI_")) {
      delete process.env[key];
    }
  }
  process.env.HOME = root;
  process.env.HONCHO_CONFIG_PATH = configPath;
  process.env.HONCHO_BASE_URL = mock.baseUrl;
});

afterAll(async () => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, savedEnv);
  await mock.stop();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  mock.reset();
});

const nap = (ms: number) =>
  new Promise<void>((resolve) => {
    realSetTimeout(resolve, ms);
  });

/** Waits until the mock has answered everything and no new requests arrive. */
const quiesce = async (): Promise<void> => {
  let seen = -1;
  for (let i = 0; i < 80; i += 1) {
    const count = mock.requests.length;
    if (count === seen && mock.requests.every((r) => r.status !== 0)) {
      return;
    }
    seen = count;
    await nap(25);
  }
};

afterEach(async () => {
  vi.useRealTimers();
  for (const runtime of runtimes.splice(0)) {
    runtime.dispose();
  }
  // Startup memory and counts load in the background; keep them out of the next test's log
  await quiesce();
});

const writeConfig = (config: JsonObject) => {
  writeFileSync(configPath, JSON.stringify(config, null, 2));
};

/** A pi-scoped API key; `pi` merges into `hosts.pi`. */
const keyConfig = (pi: JsonObject = {}): JsonObject => ({
  hosts: { pi: { apiKey: API_KEY, peerName: "user", workspace: "ws1", aiPeer: "ai", ...pi } },
});

const signedOutConfig = (): JsonObject => ({
  hosts: { pi: { peerName: "user", workspace: "ws1", aiPeer: "ai" } },
});

const fakePi = () => {
  let active = ["read", "honcho_chat", "honcho_search"];
  const api = {
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => {
      active = [...names];
    },
    exec: async () => ({ code: 1, stdout: "", stderr: "", killed: false }),
    appendEntry: () => {},
  };
  return {
    api: api as unknown as ExtensionAPI,
    honchoTools: () => active.filter((name) => name.startsWith("honcho_")),
  };
};

const fakeCtx = () =>
  ({
    cwd: join(root, "proj"),
    mode: "print",
    hasUI: false,
    model: { id: "faux-1" },
    sessionManager: { getSessionId: () => "s1" },
    ui: { setStatus: () => {}, notify: () => {}, theme: {} },
  }) as unknown as ExtensionContext;

/** A runtime on a fake pi. */
const makeRuntime = () => {
  const pi = fakePi();
  const runtime = new HonchoRuntime(pi.api);
  runtimes.push(runtime);
  return { runtime, pi };
};

/** Starts the runtime as session_start does and returns its connect attempt. */
const start = (runtime: HonchoRuntime, opts: { newSession?: boolean } = {}) => {
  runtime.start(fakeCtx(), opts);
  return runtime.connect();
};

const reconnectTimer = (runtime: HonchoRuntime): unknown =>
  (runtime as unknown as { reconnectTimer?: unknown }).reconnectTimer;

/** Steps fake time forward while real sockets make progress, until `check` passes. */
const advanceUntil = async (check: () => void, maxFakeMs = 5_000): Promise<void> => {
  for (let elapsed = 0; ; elapsed += 50) {
    try {
      check();
      return;
    } catch (error) {
      if (elapsed >= maxFakeMs) {
        throw error;
      }
    }
    await vi.advanceTimersByTimeAsync(50);
    await nap(3);
  }
};

describe("session scopes", () => {
  it(
    "attaches the repo and host scopes when pi's session is new, and never again",
    { timeout: TIMEOUT },
    async () => {
      writeConfig(keyConfig());
      const { runtime } = makeRuntime();
      await start(runtime, { newSession: true });
      await runtime.restart();
      const resumed = makeRuntime().runtime;
      await start(resumed, { newSession: false });

      const bodies = mock.calls("session").map((r) => r.body as Record<string, unknown>);
      expect(bodies).toHaveLength(3);
      expect(bodies[0]).toMatchObject({ id: "s1", scopes: ["proj", expect.any(String)] });
      expect(bodies.slice(1).every((body) => !("scopes" in body))).toBe(true);
      // The directives still name the scopes after a reconnect
      expect(runtime.scopes).toEqual(bodies[0]?.scopes);
    },
  );

  it(
    "a key that can't add scopes still saves the session, warns once, and stops sending scopes",
    { timeout: TIMEOUT },
    async () => {
      writeConfig(keyConfig());
      mock.fail("session", {
        status: 401,
        detail: "Scope membership requires a workspace-level key",
        times: 1,
      });
      const notify = vi.fn();
      const ctx = {
        ...fakeCtx(),
        ui: { setStatus: () => {}, notify, theme: {} },
      } as unknown as ExtensionContext;
      const { runtime } = makeRuntime();
      runtime.start(ctx, { newSession: true });
      const connection = await runtime.connect();
      expect(connection).toBeDefined();
      expect(runtime.phase).toBe("connected");

      // A later new pi session in the same process doesn't try scopes again
      runtime.start(ctx, { newSession: true });
      await runtime.connect();

      const bodies = mock.calls("session").map((r) => r.body as Record<string, unknown>);
      expect(bodies).toHaveLength(3);
      expect(bodies[0]).toHaveProperty("scopes");
      expect(bodies.slice(1).every((body) => !("scopes" in body))).toBe(true);
      const warned = notify.mock.calls.filter(([text]) =>
        String(text).includes(SCOPES_DENIED_NOTICE),
      );
      expect(warned).toHaveLength(1);
      expect(runtime.settings.warnings).toContain(SCOPES_DENIED_NOTICE);
    },
  );
});

describe("resumed sessions new to Honcho", () => {
  const honcho = (sessions: Record<string, number>, fail = false) => ({
    sessions: vi.fn(async ({ filters }: { filters: { id: string } }) => {
      if (fail) {
        throw Object.assign(new Error("JWT not permissioned for this resource"), { status: 401 });
      }
      const count = sessions[filters.id];
      return {
        items:
          count === undefined
            ? []
            : [{ messages: async () => ({ items: Array.from({ length: Math.min(count, 1) }) }) }],
      };
    }),
  });

  it("a session Honcho doesn't have, or one with no messages, gets scopes; one with messages doesn't", async () => {
    const h = honcho({ empty: 0, used: 3 }) as never;
    expect(await isNewToHoncho(h, "missing")).toBe(true);
    expect(await isNewToHoncho(h, "empty")).toBe(true);
    expect(await isNewToHoncho(h, "used")).toBe(false);
  });

  it("a key that can't list sessions means don't attach", async () => {
    expect(await isNewToHoncho(honcho({}, true) as never, "missing")).toBe(false);
  });
});

describe("signed out on the honcho CLI's sign-in", () => {
  it(
    "says pi keeps its own sign-in now and to run /honcho login once",
    { timeout: TIMEOUT },
    async () => {
      writeConfig({
        oauth: {
          accessToken: "cli-access",
          refreshToken: "cli-refresh",
          accessExpiresAt: Math.floor(Date.now() / 1000) + 3600,
          clientId: "honcho-cli",
          scope: "write",
        },
        ...signedOutConfig(),
      });
      const notify = vi.fn();
      const ctx = {
        ...fakeCtx(),
        ui: { setStatus: () => {}, notify, theme: {} },
      } as unknown as ExtensionContext;
      const { runtime } = makeRuntime();
      runtime.start(ctx, { newSession: true });
      await runtime.connect();
      await runtime.restart();
      expect(runtime.phase).toBe("signed-out");
      expect(runtime.describeUnavailable()).toBe(CLI_SIGN_IN_NOTICE);
      expect(runtime.settings.warnings).toContain(CLI_SIGN_IN_NOTICE);
      const told = notify.mock.calls.filter(([text]) => String(text).includes(CLI_SIGN_IN_NOTICE));
      expect(told).toHaveLength(1);
    },
  );

  it("a plain signed-out user still gets the usual message", { timeout: TIMEOUT }, async () => {
    writeConfig(signedOutConfig());
    const { runtime } = makeRuntime();
    await start(runtime, { newSession: true });
    expect(runtime.phase).toBe("signed-out");
    expect(runtime.describeUnavailable()).toBe("Not signed in to Honcho. Run /honcho login.");
  });
});

describe("restart while work is in flight", () => {
  it(
    "signing out during a slow connect leaves the runtime signed out",
    { timeout: TIMEOUT },
    async () => {
      writeConfig(keyConfig());
      mock.fail("workspace", { delayMs: 300, times: 1 });
      const { runtime, pi } = makeRuntime();
      const first = start(runtime);
      await mock.waitFor((log) => log.some((r) => r.route === "workspace"));

      writeConfig(signedOutConfig());
      await runtime.restart();
      expect(runtime.phase).toBe("signed-out");

      // The stale attempt finishes on the network but installs nothing
      expect(await first).toBeUndefined();
      expect(mock.calls("session")).toHaveLength(1);
      expect(runtime.phase).toBe("signed-out");
      expect(runtime.connection).toBeUndefined();
      expect(runtime.footer.current).toEqual({ kind: "signed-out" });
      expect(pi.honchoTools()).toEqual([]);
    },
  );

  it(
    "a workspace change during a slow connect ends on the new workspace",
    { timeout: TIMEOUT },
    async () => {
      writeConfig(keyConfig());
      mock.fail("workspace", { delayMs: 300, times: 1 });
      const { runtime } = makeRuntime();
      const first = start(runtime);
      await mock.waitFor((log) => log.some((r) => r.route === "workspace"));

      writeConfig(keyConfig({ workspace: "ws2" }));
      await runtime.refreshSettings();
      expect(runtime.phase).toBe("connected");
      expect(runtime.connection?.session.workspaceId).toBe("ws2");

      expect(await first).toBeUndefined();
      expect(mock.calls("workspace").map((r) => (r.body as { id?: string }).id)).toEqual([
        "ws1",
        "ws2",
      ]);
      expect(runtime.connection?.session.workspaceId).toBe("ws2");
      expect(runtime.footer.current).toMatchObject({ kind: "connected", workspace: "ws2" });
    },
  );

  it("a stale connect failure leaves the runtime signed out", { timeout: TIMEOUT }, async () => {
    writeConfig(keyConfig());
    mock.fail("workspace", { status: 500, delayMs: 150, times: 2 });
    const { runtime } = makeRuntime();
    const first = start(runtime);
    await mock.waitFor((log) => log.some((r) => r.route === "workspace"));

    writeConfig(signedOutConfig());
    await runtime.restart();

    expect(await first).toBeUndefined();
    expect(mock.calls("workspace")).toHaveLength(2);
    expect(runtime.phase).toBe("signed-out");
    expect(runtime.lastError).toBeUndefined();
    expect(reconnectTimer(runtime)).toBeUndefined();
  });

  it(
    "a stale call() failure cannot turn signed-out into unreachable",
    { timeout: TIMEOUT },
    async () => {
      writeConfig(keyConfig());
      const { runtime, pi } = makeRuntime();
      await start(runtime);
      await runtime.startupReady(2_000);
      const cards = mock.calls("card").length;
      mock.fail("card", { status: 503, delayMs: 100, times: 2 });
      const call = runtime.call((c) => c.userPeer.getCard()).catch((error: unknown) => error);
      await mock.waitFor((log) => log.filter((r) => r.route === "card").length > cards);

      writeConfig(signedOutConfig());
      await runtime.restart();

      expect(await call).toBeInstanceOf(ServerError);
      expect(runtime.phase).toBe("signed-out");
      expect(reconnectTimer(runtime)).toBeUndefined();
      expect(pi.honchoTools()).toEqual([]);
    },
  );

  it(
    "a stale call() success cannot turn signed-out back into connected",
    { timeout: TIMEOUT },
    async () => {
      writeConfig(keyConfig());
      mock.data.peerCard = ["Name: Ada"];
      const { runtime } = makeRuntime();
      await start(runtime);
      await runtime.startupReady(2_000);
      const cards = mock.calls("card").length;
      mock.fail("card", { delayMs: 150, times: 1 });
      const call = runtime.call((c) => c.userPeer.getCard());
      await mock.waitFor((log) => log.filter((r) => r.route === "card").length > cards);

      writeConfig(signedOutConfig());
      await runtime.restart();

      expect(await call).toEqual(["Name: Ada"]);
      expect(runtime.phase).toBe("signed-out");
      expect(runtime.connection).toBeUndefined();
    },
  );

  it(
    "connect() and call() stay off the network when signed out",
    { timeout: TIMEOUT },
    async () => {
      writeConfig(signedOutConfig());
      const signedOut = makeRuntime().runtime;
      expect(await start(signedOut)).toBeUndefined();
      expect(signedOut.phase).toBe("signed-out");
      expect(await signedOut.connect()).toBeUndefined();
      await expect(signedOut.call((c) => c.userPeer.getCard())).rejects.toThrow(SIGNED_OUT);

      expect(mock.requests).toEqual([]);
    },
  );

  it(
    "reconnects when a sign-in lands while the phase is still signed-out",
    { timeout: TIMEOUT },
    async () => {
      writeConfig(signedOutConfig());
      const { runtime } = makeRuntime();
      expect(await start(runtime)).toBeUndefined();
      expect(runtime.phase).toBe("signed-out");

      writeConfig(keyConfig());
      const connection = await runtime.restart();

      expect(connection?.sessionName).toBe("s1");
      expect(runtime.phase).toBe("connected");
      expect(runtime.credential?.source).toBe("apiKey");
    },
  );
});

describe("transient connect failures", () => {
  it(
    "a 500 at connect is unreachable with a reconnect scheduled, not an error",
    { timeout: TIMEOUT },
    async () => {
      writeConfig(keyConfig());
      mock.fail("workspace", { status: 500, detail: "database is restarting", times: 2 });
      const { runtime, pi } = makeRuntime();

      expect(await start(runtime)).toBeUndefined();

      expect(mock.calls("workspace")).toHaveLength(2);
      expect(runtime.phase).toBe("unreachable");
      expect(runtime.lastError).toBe("database is restarting");
      expect(reconnectTimer(runtime)).toBeDefined();
      expect(runtime.describeUnavailable()).toBe(
        `${runtime.host} is unreachable; Honcho memory is paused.`,
      );
      expect(pi.honchoTools().sort()).toEqual(["honcho_chat", "honcho_search"]);
    },
  );

  it(
    "a 429 at connect is unreachable with a reconnect scheduled",
    { timeout: TIMEOUT },
    async () => {
      writeConfig(keyConfig());
      mock.fail("workspace", { status: 429, detail: "slow down", times: 2 });
      const { runtime } = makeRuntime();

      expect(await start(runtime)).toBeUndefined();

      expect(runtime.phase).toBe("unreachable");
      expect(runtime.lastError).toBe("slow down");
      expect(reconnectTimer(runtime)).toBeDefined();

      // The next turn's ready() reconnects once the server answers again
      expect(await runtime.ready(2_000)).toBeDefined();
      expect(runtime.phase).toBe("connected");
    },
  );

  it("the reconnect probe re-arms after another failed connect", { timeout: TIMEOUT }, async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    writeConfig(keyConfig());
    // Two attempts (one SDK retry) for the startup connect, two for the first probe
    mock.fail("workspace", { status: 500, times: 4 });
    const { runtime } = makeRuntime();

    const first = start(runtime);
    await advanceUntil(() => expect(runtime.phase).toBe("unreachable"));
    expect(await first).toBeUndefined();
    expect(mock.calls("workspace")).toHaveLength(2);
    expect(reconnectTimer(runtime)).toBeDefined();

    await vi.advanceTimersByTimeAsync(30_000);
    await advanceUntil(() => {
      expect(mock.calls("workspace")).toHaveLength(4);
      expect(runtime.phase).toBe("unreachable");
    });
    expect(reconnectTimer(runtime)).toBeDefined();

    // The server is back; the next probe connects and probing stops
    await vi.advanceTimersByTimeAsync(30_000);
    await advanceUntil(() => expect(runtime.phase).toBe("connected"));
    expect(mock.calls("workspace")).toHaveLength(5);
    expect(reconnectTimer(runtime)).toBeUndefined();
  });

  it(
    "the reconnect probe re-arms when its card call fails with a plain 500",
    { timeout: TIMEOUT },
    async () => {
      writeConfig(keyConfig());
      const { runtime } = makeRuntime();
      await start(runtime);
      await runtime.startupReady(2_000);
      const cards = mock.calls("card").length;

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      mock.fail("card", { status: 503, times: 2 });
      const failing = runtime.call((c) => c.userPeer.getCard()).catch((error: unknown) => error);
      await advanceUntil(() => expect(runtime.phase).toBe("unreachable"));
      expect(await failing).toBeInstanceOf(ServerError);
      expect(reconnectTimer(runtime)).toBeDefined();

      // A 500 is not "unreachable", so call() arms nothing; the probe itself must re-arm
      mock.fail("card", { status: 500, times: 2 });
      await vi.advanceTimersByTimeAsync(30_000);
      await advanceUntil(() => {
        expect(mock.calls("card")).toHaveLength(cards + 4);
        expect(reconnectTimer(runtime)).toBeDefined();
      });
      expect(runtime.phase).toBe("unreachable");

      await vi.advanceTimersByTimeAsync(30_000);
      await advanceUntil(() => expect(runtime.phase).toBe("connected"));
      expect(reconnectTimer(runtime)).toBeUndefined();
    },
  );
});

describe("call() against credential changes", () => {
  it("goes signed-out when another terminal removed the key", { timeout: TIMEOUT }, async () => {
    writeConfig(keyConfig());
    const { runtime, pi } = makeRuntime();
    await start(runtime);
    await runtime.startupReady(2_000);
    await mock.waitFor((log) => log.some((r) => r.route === "conclusions.list"));
    const sent = mock.requests.length;

    writeConfig(signedOutConfig());

    await expect(runtime.call((c) => c.userPeer.getCard())).rejects.toThrow(SIGNED_OUT);
    expect(runtime.phase).toBe("signed-out");
    expect(runtime.connection).toBeUndefined();
    expect(runtime.startup).toBeUndefined();
    expect(runtime.credential).toBeNull();
    expect(pi.honchoTools()).toEqual([]);
    expect(await runtime.connect()).toBeUndefined();
    await expect(runtime.call((c) => c.userPeer.getCard())).rejects.toThrow(SIGNED_OUT);
    expect(mock.requests).toHaveLength(sent);
  });
});
