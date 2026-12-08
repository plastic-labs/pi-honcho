import type {
  CustomEntry,
  EntryRenderer,
  ExtensionAPI,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { StartEntryData } from "../extensions/memory.js";
import type { LoginEntryData, StatusSnapshot } from "../extensions/ui/entries.js";
import {
  FormattedLines,
  clip,
  relativeTime,
  spread,
  wrapWords,
} from "../extensions/ui/render/layout.js";
import { formatPendingLine } from "../extensions/ui/pending.js";
import { formatLoginEntry } from "../extensions/ui/render/login.js";
import { formatStatusPanel } from "../extensions/ui/render/panel.js";
import { formatStartEntry } from "../extensions/ui/render/start.js";
import { registerRenderers } from "../extensions/ui/renderers.js";
import { plainTheme, taggedTheme } from "./helpers/theme.js";

const NOW = Date.parse("2026-10-01T12:00:00Z");
const DAY = 86_400_000;
const WIDTHS = [100, 60];

/** Emits real SGR codes so width math is exercised with escapes in the strings. */
const ansiTheme = (): Theme => {
  const wrap = (open: string, close: string) => (s: string) =>
    `\u001b[${open}m${s}\u001b[${close}m`;
  const theme = {
    fg: (_color: string, s: string) => wrap("38;5;141", "39")(s),
    bg: (_color: string, s: string) => wrap("48;5;236", "49")(s),
    style: (s: string) => s,
    bold: wrap("1", "22"),
    italic: wrap("3", "23"),
    underline: wrap("4", "24"),
    inverse: wrap("7", "27"),
    strikethrough: wrap("9", "29"),
    getFgAnsi: () => "",
    getBgAnsi: () => "",
  };
  return theme as unknown as Theme;
};

const plain = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line));

const expectFits = (lines: readonly string[], width: number) => {
  for (const line of lines) {
    expect(visibleWidth(line), JSON.stringify(stripTerminalSequences(line))).toBeLessThanOrEqual(
      width,
    );
  }
};

const FACTS = [
  "Senior full-stack engineer, NYC",
  "TypeScript with pnpm, never npm",
  "Prefers terse, durable code comments",
];

const start = (over: Partial<StartEntryData> = {}): StartEntryData => ({
  peer: "user",
  session: "019a2b3c",
  scopes: ["honcho", "box"],
  peerCard: FACTS,
  ...over,
});

const snapshot = (over: Partial<StatusSnapshot> = {}): StatusSnapshot => ({
  state: "connected",
  endpoint: "api.honcho.dev",
  latencyMs: 142,
  account: { name: "user", method: "oauth", scope: "pi only", renewsInMin: 23 },
  workspace: { value: "claude_code", scope: "pi only" },
  peers: { user: "user", ai: "pi", scope: "pi only" },
  session: { name: "019a2b3c", scopes: ["honcho", "box"] },
  memory: { conclusions: 1284, peerCardFacts: 14, sessions: 37 },
  queue: { pending: 0, inProgress: 0 },
  tools: ["honcho_chat", "honcho_search"],
  warnings: [],
  ...over,
});

const login = (over: Partial<LoginEntryData> = {}): LoginEntryData => ({
  user: "user",
  method: "oauth",
  endpoint: "api.honcho.dev",
  workspace: "claude_code",
  peer: "user",
  aiPeer: "pi",
  session: "019a2b3c",
  savedTo: "~/.honcho/config.json",
  ...over,
});

describe("session start entry", () => {
  const t = plainTheme();

  it("collapses to one line and expands into the session, scopes and peer card", () => {
    expect(formatStartEntry(start(), false, 100, t)[0]).toMatch(
      /^ ◆ honcho {2}session start · directives · peer card 3 facts · in system prompt +ctrl\+o expand$/,
    );
    expect(plain(formatStartEntry(start(), true, 100, t)).slice(1)).toEqual([
      " │ Session · 019a2b3c · scopes honcho, box",
      " │",
      " │ Peer card · user",
      " │ - Senior full-stack engineer, NYC",
      " │ - TypeScript with pnpm, never npm",
      " │ - Prefers terse, durable code comments",
    ]);
  });

  it("says when the card is empty or could not be read", () => {
    expect(formatStartEntry(start({ peerCard: [] }), false, 100, t)[0]).toContain(
      "no peer card yet",
    );
    const unavailable = formatStartEntry(start({ peerCard: null }), true, 100, t);
    expect(unavailable[0]).toContain("peer card unavailable");
    expect(unavailable.at(-1)).toBe(" │ unavailable");
  });
});

describe("status panel", () => {
  const t = plainTheme();

  it("matches the artboard at width 100", () => {
    expect(formatStatusPanel(snapshot(), 100, t)).toEqual([
      " Honcho  ● connected · api.honcho.dev · 142 ms",
      "",
      ` account    user · oauth, renews in 23m${" ".repeat(26)}pi only`,
      ` workspace  claude_code${" ".repeat(42)}pi only`,
      ` peers      user (you) · pi (agent)${" ".repeat(30)}pi only`,
      ` session    019a2b3c${" ".repeat(34)}one per pi session`,
      " scopes     honcho · box",
      "",
      " memory     1,284 conclusions · peer card 14 facts · 37 sessions",
      " queue      idle",
      "",
      " injection  session start: directives, peer card",
      " tools      honcho_chat · honcho_search",
      "",
      " /honcho login · /honcho logout · /honcho config",
    ]);
  });

  it("fits every width and explains a signed-out state", () => {
    for (const width of WIDTHS) {
      expectFits(plain(formatStatusPanel(snapshot(), width, t)), width);
      const lines = plain(
        formatStatusPanel(
          snapshot({
            state: "signed-out",
            error: "Not signed in to Honcho. Run /honcho login.",
            account: undefined,
            latencyMs: undefined,
            memory: undefined,
            queue: undefined,
            session: undefined,
          }),
          width,
          t,
        ),
      );
      expectFits(lines, width);
      expect(lines.slice(0, 4)).toEqual([
        " Honcho  ○ not signed in · api.honcho.dev",
        " Not signed in to Honcho. Run /honcho login.",
        "",
        " account    not signed in",
      ]);
      expect(lines.join("\n")).not.toContain("memory");
    }
  });

  it("shows warnings in the warning color", () => {
    const lines = formatStatusPanel(
      snapshot({ warnings: ["run honcho doctor"] }),
      400,
      taggedTheme(),
    );
    expect(lines.find((line) => line.includes("▲"))).toBe(
      " <warning>▲</warning> <warning>run</warning> <warning>honcho</warning> <warning>doctor</warning>",
    );
  });
});

describe("login entry", () => {
  it("matches the artboard at width 100 and fits width 60", () => {
    expect(formatLoginEntry(login({ note: "A note." }), 100, plainTheme())).toEqual([
      " ✓ Signed in to Honcho as user",
      "   endpoint    api.honcho.dev",
      "   workspace   claude_code",
      "   peers       user (you) · pi (agent)",
      "   session     019a2b3c · one per pi session",
      "   saved to    ~/.honcho/config.json · hosts.pi",
      "   A note.",
      "",
      " Change any of this with /honcho config.",
    ]);
    expectFits(plain(formatLoginEntry(login(), 60, plainTheme())), 60);
  });
});

describe("layout helpers", () => {
  it("formats relative times", () => {
    const ago = (ms: number) => relativeTime(new Date(NOW - ms).toISOString(), NOW);
    expect(ago(10_000)).toBe("just now");
    expect(ago(5 * 60_000)).toBe("5 minutes ago");
    expect(ago(3 * DAY)).toBe("3 days ago");
    expect(relativeTime(undefined, NOW)).toBeUndefined();
  });

  it("right-aligns, clips and wraps within the width", () => {
    expect(spread("left", "right", 20)).toBe("left           right");
    expect(clip("hello world", 6)).toBe("hello…");
    expectFits(wrapWords(["short", "averyveryverylongword"], 7), 7);
  });

  it("never throws from render and cuts every line", () => {
    const component = new FormattedLines((width) => ["x".repeat(width + 5)]);
    expectFits(component.render(10), 10);
    const broken = new FormattedLines(() => {
      throw new Error("boom");
    });
    expect(broken.render(80)).toEqual([" honcho: could not render this entry"]);
  });
});

describe("registerRenderers", () => {
  const capture = () => {
    const entries = new Map<string, EntryRenderer>();
    const pi = {
      registerEntryRenderer: (type: string, renderer: EntryRenderer) => entries.set(type, renderer),
      registerMessageRenderer: () => undefined,
    };
    registerRenderers(pi as unknown as ExtensionAPI);
    return entries;
  };

  const entry = (customType: string, data: unknown) =>
    ({
      type: "custom",
      customType,
      data,
      id: "e1",
      parentId: null,
      timestamp: new Date(NOW).toISOString(),
    }) as unknown as CustomEntry;

  it("renders every honcho entry within any width, with escape codes and without", () => {
    const entries = capture();
    expect([...entries.keys()].sort()).toEqual(["honcho-login", "honcho-start", "honcho-status"]);
    const data: Record<string, unknown> = {
      "honcho-start": start(),
      "honcho-status": snapshot({ warnings: ["a warning that is long enough to wrap somewhere"] }),
      "honcho-login": login({ note: "note" }),
    };
    for (const theme of [plainTheme(), ansiTheme()]) {
      for (const expanded of [false, true]) {
        for (const [type, value] of Object.entries(data)) {
          const component = entries.get(type)?.(entry(type, value), { expanded }, theme);
          expect(component).toBeDefined();
          for (const width of [120, 100, 60, 30, 12, 3, 1]) {
            expectFits(component?.render(width) ?? [], width);
          }
        }
      }
    }
  });

  it("hides entries without data and start entries from earlier versions", () => {
    const entries = capture();
    expect(
      entries.get("honcho-status")?.(
        entry("honcho-status", undefined),
        { expanded: false },
        plainTheme(),
      ),
    ).toBeUndefined();
    const legacy = { peer: "a", session: "s", peerCardSelected: true, summarySelected: true };
    expect(
      entries.get("honcho-start")?.(
        entry("honcho-start", legacy),
        { expanded: true },
        plainTheme(),
      ),
    ).toBeUndefined();
  });
});

describe("pending turn line", () => {
  it("matches the footer's working copy and fits narrow widths", () => {
    const t = plainTheme();
    expect(formatPendingLine("loading memory", 1_234, 0, 100, t)).toBe(
      " ◐ honcho  loading memory · 1.2s",
    );
    expectFits([formatPendingLine("loading memory", 12_345, 0, 20, t)], 20);
  });
});
