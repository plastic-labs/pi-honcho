import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonObject } from "../extensions/config-file.js";
import type { HonchoRuntime } from "../extensions/runtime.js";
import { openConfig } from "../extensions/ui/config.js";
import { ConfigModel, buildRows, stepValue } from "../extensions/ui/config/model.js";
import { ConfigOverlay } from "../extensions/ui/config/overlay.js";
import type { OverlayResult, ViewState } from "../extensions/ui/config/overlay.js";
import { runLogin, runLogout } from "../extensions/ui/login.js";
import { plainTheme } from "./helpers/theme.js";

vi.mock("../extensions/ui/login.js", () => ({
  runLogin: vi.fn(async () => {}),
  runLogout: vi.fn(async () => {}),
}));

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";
const ESC = "\x1b";
const CLEAR = "\x15";
const WIDTH = 100;
const INNER = WIDTH - 2;

const GRANT = {
  accessToken: "at-1",
  refreshToken: "rt-1",
  accessExpiresAt: 4_102_444_800,
  clientId: "pi-honcho",
  scope: "write",
};

/** pi's own block beside the honcho CLI's root grant and another harness. */
const fixture = (): JsonObject => ({
  oauth: { ...GRANT, clientId: "honcho-cli" },
  hosts: {
    claude_code: { workspace: "claude_code", peerName: "someone" },
    pi: { workspace: "claude_code", peerName: "user", oauth: { ...GRANT }, custom: { keep: true } },
  },
});

const ROW_IDS = buildRows(new ConfigModel({ path: "/nonexistent/config.json", env: {} })).map(
  (row) => row.id,
);

/** One overlay line at WIDTH: one column of padding, `left`, and the scope flush right. */
const line = (left: string, scope = "") =>
  ` ${scope ? `${left.padEnd(INNER - scope.length)}${scope}` : left.padEnd(INNER)} `;

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-honcho-config-"));
  path = join(dir, ".honcho", "config.json");
  mkdirSync(join(dir, ".honcho"));
  vi.stubEnv("HOME", dir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

interface SetupOptions {
  file?: JsonObject;
  env?: Record<string, string>;
  rows?: number;
  theme?: Theme;
}

const setup = (opts: SetupOptions = {}) => {
  writeFileSync(path, JSON.stringify(opts.file ?? fixture(), null, 2));
  const model = new ConfigModel({ path, env: opts.env ?? {} });
  const view: ViewState = { selected: 0, scroll: 0, box: 0 };
  const done = vi.fn<(result: OverlayResult) => void>();
  const overlay = new ConfigOverlay(model, buildRows(model), opts.theme ?? plainTheme(), view, {
    maxLines: () => Math.floor((opts.rows ?? 60) * 0.9),
    requestRender: () => {},
    done,
  });
  const press = (...keys: string[]) => {
    for (const key of keys) {
      overlay.handleInput(key);
    }
  };
  const type = (text: string) => press(...text.split(""));
  const goto = (id: string) => {
    press(...Array.from({ length: ROW_IDS.length }, () => UP));
    press(...Array.from({ length: ROW_IDS.indexOf(id) }, () => DOWN));
  };
  const render = (width = WIDTH) => overlay.render(width);
  const find = (label: string) =>
    render().find((l) => l.startsWith(` >  ${label} `) || l.startsWith(`    ${label} `)) ?? "";
  // The inline editor draws its cursor with raw inverse-video codes
  const plain = (label: string) => stripTerminalSequences(find(label));
  const saved = () => JSON.parse(readFileSync(path, "utf8")) as JsonObject;
  return { model, overlay, view, done, press, type, goto, render, find, plain, saved };
};

describe("config overlay render", () => {
  it("shows only the connection settings pi keeps", () => {
    expect(ROW_IDS).toEqual(["account", "endpoint", "workspace", "peerName", "aiPeer"]);
    const lines = setup().render();
    expect(lines).toEqual([
      "─".repeat(WIDTH),
      line(`${"Honcho settings".padEnd(INNER - 44)}↑↓ move · ←→ change · enter edit · esc close`),
      line(
        "Saved to hosts.pi in ~/.honcho/config.json. Other Honcho tools keep their own settings.",
      ),
      line(""),
      line(" Connection"),
      line(">  account          user · oauth  enter to sign out", "pi only"),
      line("   endpoint         api.honcho.dev", "default"),
      line("   workspace        claude_code", "pi only"),
      line("   your peer        user", "pi only"),
      line("   agent peer       pi", "default"),
      "─".repeat(WIDTH),
    ]);
    for (const width of [WIDTH, 60]) {
      for (const l of setup().render(width)) {
        expect(visibleWidth(l)).toBe(width);
      }
    }
  });

  it("offers sign-in when signed out; the CLI's root grant doesn't count", () => {
    const file = fixture();
    delete (file.hosts as { pi: JsonObject }).pi.oauth;
    expect(setup({ file }).find("account")).toBe(
      line(">  account          not signed in  enter to sign in"),
    );
  });
});

describe("config overlay navigation", () => {
  it("moves the marker with the arrows and closes on escape", () => {
    const { press, find, done } = setup();
    press(DOWN, DOWN);
    expect(find("workspace").startsWith(" >  workspace")).toBe(true);
    press(UP, UP, UP);
    expect(find("account").startsWith(" >  account")).toBe(true);
    press(ESC);
    expect(done).toHaveBeenCalledWith({ action: "close" });
  });
});

describe("config overlay writes", () => {
  it("writes every field into hosts.pi and nothing else", () => {
    const { press, type, goto, saved } = setup();
    goto("endpoint");
    press(ENTER, CLEAR);
    type("localhost:8000");
    press(ENTER);
    goto("workspace");
    press(ENTER, CLEAR);
    type("dev3258");
    press(ENTER);
    goto("peerName");
    press(ENTER, CLEAR);
    type("someone-else");
    press(ENTER);
    goto("aiPeer");
    press(ENTER, CLEAR);
    type("agent");
    press(ENTER);
    const expected = fixture();
    (expected.hosts as { pi: JsonObject }).pi = {
      workspace: "dev3258",
      peerName: "someone-else",
      oauth: { ...GRANT },
      custom: { keep: true },
      baseUrl: "http://localhost:8000",
      schemaVersion: 2,
      aiPeer: "agent",
    };
    expect(saved()).toEqual(expected);

    // Cloud is the default, so choosing it removes the key
    goto("endpoint");
    press(ENTER, CLEAR);
    type("https://api.honcho.dev");
    press(ENTER);
    expect((saved().hosts as { pi: JsonObject }).pi).not.toHaveProperty("baseUrl");
  });

  it("rejects an endpoint that is not an http(s) URL and an invalid id", () => {
    const { press, type, goto, find, saved } = setup();
    goto("endpoint");
    press(ENTER, CLEAR);
    type("ftp://x");
    press(ENTER);
    expect(stripTerminalSequences(find("endpoint"))).toContain("enter an http(s) URL");
    press(ESC);
    goto("workspace");
    press(ENTER, CLEAR);
    type("a b");
    press(ENTER);
    expect(stripTerminalSequences(find("workspace"))).toContain("use letters, numbers, _ or -");
    expect(saved()).toEqual(fixture());
  });

  it("asks the caller to sign out, or in", () => {
    const { press, done } = setup();
    press(ENTER);
    expect(done).toHaveBeenCalledWith({ action: "logout" });
  });
});

describe("environment-pinned rows", () => {
  it("shows env values with the env scope and refuses edits", () => {
    const env = {
      HONCHO_API_KEY: "hch-env",
      HONCHO_BASE_URL: "http://env.example:9000",
      HONCHO_WORKSPACE: "envws",
      HONCHO_PEER_NAME: "envpeer",
      HONCHO_AI_PEER: "envai",
    };
    const { render, press, goto, find, overlay, saved } = setup({ env });
    const lines = render();
    expect(lines).toContain(
      line(">  account          envpeer · env key  from HONCHO_API_KEY", "env"),
    );
    expect(lines).toContain(line("   endpoint         env.example:9000  self-hosted", "env"));
    for (const [id, label, variable] of [
      ["endpoint", "endpoint", "HONCHO_BASE_URL"],
      ["workspace", "workspace", "HONCHO_WORKSPACE"],
      ["peerName", "your peer", "HONCHO_PEER_NAME"],
      ["aiPeer", "agent peer", "HONCHO_AI_PEER"],
    ] as const) {
      goto(id);
      press(ENTER);
      expect(overlay.isEditing).toBe(false);
      expect(find(label)).toContain(`set by ${variable}; unset it to edit here`);
    }
    expect(saved()).toEqual(fixture());
  });
});

describe("stepValue", () => {
  it("snaps to multiples of the step and clamps", () => {
    expect(stepValue(15, 1, 5, 1, 100)).toBe(20);
    expect(stepValue(12, -1, 5, 1, 100)).toBe(10);
    expect(stepValue(100, 1, 5, 1, 100)).toBe(100);
  });
});

describe("openConfig", () => {
  const harness = (script: (overlay: ConfigOverlay) => void, opts: { mode?: string } = {}) => {
    for (const name of [
      "HONCHO_API_KEY",
      "HONCHO_BASE_URL",
      "HONCHO_WORKSPACE",
      "HONCHO_PEER_NAME",
      "HONCHO_AI_PEER",
    ]) {
      vi.stubEnv(name, "");
    }
    const tui = { terminal: { rows: 50, columns: 120 }, requestRender: vi.fn() };
    const custom = vi.fn(
      (
        factory: (
          tui: unknown,
          theme: Theme,
          kb: unknown,
          done: (r: OverlayResult) => void,
        ) => ConfigOverlay,
      ) =>
        new Promise<OverlayResult>((resolve) => {
          script(factory(tui, plainTheme(), {}, resolve));
        }),
    );
    const ctx = { mode: opts.mode ?? "tui", ui: { custom, notify: vi.fn() } };
    const runtime = { store: { path }, phase: "connected", refreshSettings: vi.fn(async () => {}) };
    const run = () =>
      openConfig(ctx as unknown as ExtensionCommandContext, runtime as unknown as HonchoRuntime);
    return { ctx, runtime, custom, run };
  };

  it("refuses to open over a config file that does not parse", async () => {
    writeFileSync(path, "{ not json");
    const h = harness(() => undefined);
    await h.run();
    expect(h.ctx.ui.notify).toHaveBeenCalledWith(
      "honcho: ~/.honcho/config.json is not valid JSON. Fix it, then run /honcho config again.",
      "error",
    );
    expect(h.custom).not.toHaveBeenCalled();
  });

  it("closes, refreshes, then signs out from the account row", async () => {
    writeFileSync(path, JSON.stringify(fixture()));
    const h = harness((overlay) => overlay.handleInput(ENTER));
    await h.run();
    expect(runLogout).toHaveBeenCalledWith(h.ctx, h.runtime);
    expect(h.runtime.refreshSettings.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(runLogout).mock.invocationCallOrder[0] ?? 0,
    );
    expect(runLogin).not.toHaveBeenCalled();
  });

  it("explains itself outside the interactive terminal", async () => {
    writeFileSync(path, JSON.stringify(fixture()));
    const h = harness(() => undefined, { mode: "rpc" });
    await h.run();
    expect(h.ctx.ui.notify).toHaveBeenCalledWith(
      "honcho: /honcho config needs the interactive terminal. Settings live in hosts.pi in ~/.honcho/config.json.",
      "warning",
    );
  });
});
