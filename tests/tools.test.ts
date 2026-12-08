import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { TSchema } from "typebox";
import { Compile } from "typebox/compile";
import { Value } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Connection, HonchoRuntime } from "../extensions/runtime.js";
import { resolveSettings } from "../extensions/settings.js";
import { registerTools } from "../extensions/tools.js";
import {
  chatParameters,
  chatResultLines,
  createChatTool,
  renderChatCall,
  renderChatResult,
  runChat,
} from "../extensions/tools/chat.js";
import type { ChatDetails } from "../extensions/tools/chat.js";
import type { ToolRuntime } from "../extensions/tools/common.js";
import {
  DERIVED_ONLY,
  clampLimit,
  createSearchTool,
  renderSearchCall,
  renderSearchResult,
  runSearch,
  searchParameters,
  searchResultLines,
} from "../extensions/tools/search.js";
import type { SearchDetails } from "../extensions/tools/search.js";
import { plainTheme } from "./helpers/theme.js";

const plain = plainTheme();

/** Mirrors pi-ai's validateToolArguments: convert, then check. */
const accepts = (schema: TSchema, args: unknown): boolean => {
  const copy = structuredClone(args);
  Value.Convert(schema, copy);
  return Compile(schema).Check(copy);
};

// Keywords that make Anthropic fall back to a non-strict tool (pi-ai anthropic-messages.js)
const NON_STRICT = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "maxItems",
  "uniqueItems",
]);
const nonStrictKeys = (schema: unknown, path = "$"): string[] => {
  if (typeof schema !== "object" || schema === null) {
    return [];
  }
  const found: string[] = [];
  for (const [key, value] of Object.entries(schema)) {
    if (NON_STRICT.has(key) || (key === "minItems" && value !== 0 && value !== 1)) {
      found.push(`${path}.${key}`);
    }
    found.push(...nonStrictKeys(value, `${path}.${key}`));
  }
  return found;
};

const edge = (left: string, right: string, width: number): string =>
  left + " ".repeat(width - left.length - right.length) + right;

interface FakeOptions {
  active?: boolean;
  chat?: (question: string, opts: { reasoningLevel?: string }) => Promise<string | null>;
  workspaceChat?: (question: string, opts: { reasoningLevel?: string }) => Promise<string | null>;
  sessionSearch?: (query: string, opts: { limit?: number }) => Promise<unknown[]>;
  workspaceSearch?: (query: string, opts: { limit?: number }) => Promise<unknown[]>;
  conclusions?: (query: string, topK?: number) => Promise<unknown[]>;
}

const fakeRuntime = (opts: FakeOptions = {}) => {
  const chat = vi.fn(opts.chat ?? (async () => "an answer"));
  const workspaceChat = vi.fn(opts.workspaceChat ?? (async () => "a workspace answer"));
  const sessionSearch = vi.fn(opts.sessionSearch ?? (async () => []));
  const workspaceSearch = vi.fn(opts.workspaceSearch ?? (async () => []));
  const conclusionsQuery = vi.fn(opts.conclusions ?? (async () => []));
  const connection = {
    dialecticPeer: { chat },
    userPeer: { conclusions: { query: conclusionsQuery } },
    session: { search: sessionSearch },
    clients: { fast: { search: workspaceSearch }, dialectic: { chat: workspaceChat } },
  } as unknown as Connection;
  const settings = resolveSettings({}, {});
  const ready = vi.fn(async (_ms: number) => undefined);
  const runtime = {
    active: opts.active ?? true,
    ready,
    describeUnavailable: () => "Not signed in to Honcho. Run /honcho login.",
    call: <T>(fn: (c: Connection) => Promise<T>) => fn(connection),
    settings,
  };
  return {
    runtime: runtime as unknown as ToolRuntime,
    chat,
    workspaceChat,
    sessionSearch,
    workspaceSearch,
    conclusionsQuery,
    ready,
  };
};

const textOf = (result: AgentToolResult<unknown>): string => {
  const block = result.content[0];
  return block?.type === "text" ? block.text : "";
};

const ctx = {} as ExtensionToolContext;

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("registerTools", () => {
  it("registers both tools, read-only, left to syncTools for activation", () => {
    const registerTool = vi.fn();
    registerTools(
      { registerTool } as unknown as ExtensionAPI,
      fakeRuntime().runtime as unknown as HonchoRuntime,
    );
    const [chat, search] = registerTool.mock.calls.map(
      (call) => call[0] as Record<string, unknown>,
    );
    expect(chat?.name).toBe("honcho_chat");
    expect(search?.name).toBe("honcho_search");
    for (const tool of [chat, search]) {
      expect(tool?.label).toBe("Honcho");
      expect(tool?.annotations).toEqual({ readOnlyHint: true, openWorldHint: true });
      expect(tool?.constrainedSampling).toEqual({ type: "json_schema", strict: "prefer" });
      expect(tool).not.toHaveProperty("defaultActive");
      expect(tool?.promptSnippet).toBeTruthy();
    }
  });
});

describe("honcho_chat schema", () => {
  it("takes a query with optional scope (one or several), workspace and reasoning_level", () => {
    expect(accepts(chatParameters, { query: "What does the user prefer?" })).toBe(true);
    expect(
      accepts(chatParameters, {
        query: "a",
        scope: ["honcho", "box"],
        workspace: true,
        reasoning_level: "max",
      }),
    ).toBe(true);
    expect(accepts(chatParameters, { query: "a", scope: "honcho" })).toBe(true);
    expect(accepts(chatParameters, { query: "a", reasoning_level: "extreme" })).toBe(false);
    expect(accepts(chatParameters, {})).toBe(false);
    expect(nonStrictKeys(chatParameters)).toEqual([]);
  });
});

describe("honcho_search schema", () => {
  it("accepts a query with optional limit and scope", () => {
    expect(accepts(searchParameters, { query: "retry" })).toBe(true);
    expect(accepts(searchParameters, { query: "retry", limit: 100, scope: "workspace" })).toBe(
      true,
    );
    expect(accepts(searchParameters, { query: "retry", limit: "5" })).toBe(true);
  });

  it("rejects unknown scopes, non-numeric limits and a missing query", () => {
    expect(accepts(searchParameters, { query: "retry", scope: "global" })).toBe(false);
    expect(accepts(searchParameters, { query: "retry", limit: "lots" })).toBe(false);
    expect(accepts(searchParameters, { limit: 5 })).toBe(false);
  });

  it("has no min/max keywords", () => {
    expect(nonStrictKeys(searchParameters)).toEqual([]);
  });
});

describe("honcho_chat execute", () => {
  it("asks the user's own view by default, at medium reasoning", async () => {
    const { runtime, chat, workspaceChat, ready } = fakeRuntime({
      chat: async () => "  Neovim, with a minimal config.  ",
    });
    const result = await createChatTool(runtime).execute(
      "call-1",
      { query: "  What editor does the user use?  " },
      undefined,
      undefined,
      ctx,
    );
    expect(ready).toHaveBeenCalledWith(5_000);
    expect(chat.mock.calls).toEqual([
      ["What editor does the user use?", { reasoningLevel: "medium" }],
    ]);
    expect(workspaceChat).not.toHaveBeenCalled();
    expect(textOf(result)).toMatch(
      /^recalled 1 answer\n\n\[medium · user\] "What editor does the user use\?" \(\d+\.\ds\)\nNeovim, with a minimal config\.$/,
    );
    expect(result.isError).toBeUndefined();
  });

  it("passes scope through, and asks the workspace with workspace: true", async () => {
    const { runtime, chat, workspaceChat } = fakeRuntime();
    await runChat(runtime, { query: "q", scope: [" honcho ", ""] }, undefined, undefined);
    expect(chat.mock.calls).toEqual([["q", { scope: "honcho", reasoningLevel: "medium" }]]);
    const result = await runChat(
      runtime,
      { query: "q", workspace: true, scope: ["honcho", "box"], reasoning_level: "low" },
      undefined,
      undefined,
    );
    expect(workspaceChat.mock.calls).toEqual([
      ["q", { scope: ["honcho", "box"], reasoningLevel: "low" }],
    ]);
    expect(textOf(result)).toContain('[low · workspace · scope honcho, box] "q"');
  });

  it("reports a failure as an error result, and an unavailable runtime as a throw", async () => {
    const failing = fakeRuntime({ chat: async () => Promise.reject(new Error("Invalid JWT")) });
    const result = await runChat(failing.runtime, { query: "a" }, undefined, undefined);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("(failed: Invalid JWT)");

    const { runtime, chat } = fakeRuntime({ active: false });
    await expect(runChat(runtime, { query: "a" }, undefined, undefined)).rejects.toThrow(
      "Not signed in to Honcho. Run /honcho login.",
    );
    expect(chat).not.toHaveBeenCalled();
  });
});

describe("honcho_search execute", () => {
  const message = (peerId: string, createdAt: string, content: string) => ({
    peerId,
    createdAt,
    content,
    id: "m",
    sessionId: "s",
  });
  const conclusion = (content: string, createdAt: string) => ({
    content,
    createdAt,
    id: "c",
    level: "explicit",
  });

  it("searches this session's messages and conclusions in parallel", async () => {
    const { runtime, sessionSearch, workspaceSearch, conclusionsQuery } = fakeRuntime({
      sessionSearch: async () => [
        message("aakash", "2026-09-28T10:00:00Z", "Add a retry\nto the token refresh"),
        message("pi", "2026-09-27T09:00:00Z", "Wrapping refreshAccessToken in a retry."),
      ],
      conclusions: async () => [
        conclusion("Retries use exponential backoff, capped at 3", "2026-09-20T00:00:00Z"),
      ],
    });
    const result = await createSearchTool(runtime).execute(
      "call-2",
      { query: " retry " },
      undefined,
      undefined,
      ctx,
    );
    expect(sessionSearch).toHaveBeenCalledWith("retry", { limit: 10 });
    expect(workspaceSearch).not.toHaveBeenCalled();
    expect(conclusionsQuery).toHaveBeenCalledWith("retry", 10, undefined, DERIVED_ONLY);
    expect(textOf(result)).toBe(
      [
        "Messages (2):",
        "[2026-09-28 aakash] Add a retry to the token refresh",
        "[2026-09-27 pi] Wrapping refreshAccessToken in a retry.",
        "",
        "Conclusions (1):",
        "- Retries use exponential backoff, capped at 3",
      ].join("\n"),
    );
    expect(result.details).toEqual({
      query: "retry",
      scope: "session",
      messages: [
        {
          peerId: "aakash",
          createdAt: "2026-09-28T10:00:00Z",
          content: "Add a retry\nto the token refresh",
        },
        {
          peerId: "pi",
          createdAt: "2026-09-27T09:00:00Z",
          content: "Wrapping refreshAccessToken in a retry.",
        },
      ],
      conclusions: [
        {
          content: "Retries use exponential backoff, capped at 3",
          createdAt: "2026-09-20T00:00:00Z",
        },
      ],
    });
  });

  it("searches every session with scope workspace and clamps the limit", async () => {
    const { runtime, sessionSearch, workspaceSearch, conclusionsQuery } = fakeRuntime();
    await runSearch(runtime, { query: "retry", scope: "workspace", limit: 100 }, undefined);
    expect(workspaceSearch).toHaveBeenCalledWith("retry", { limit: 50 });
    expect(conclusionsQuery).toHaveBeenCalledWith("retry", 50, undefined, DERIVED_ONLY);
    expect(sessionSearch).not.toHaveBeenCalled();
    expect([
      clampLimit(undefined),
      clampLimit(0),
      clampLimit(-3),
      clampLimit(7),
      clampLimit(51),
    ]).toEqual([10, 1, 1, 7, 50]);
  });

  it("says when nothing matched, and survives a conclusions failure", async () => {
    const { runtime } = fakeRuntime({ conclusions: async () => Promise.reject(new Error("401")) });
    const result = await runSearch(runtime, { query: "nothing here" }, undefined);
    expect(textOf(result)).toBe("No matching messages or conclusions.");
    expect(result.details.conclusions).toEqual([]);
  });

  it("points at workspace scope when the session has no messages", async () => {
    const { runtime } = fakeRuntime({
      conclusions: async () => [conclusion("Uses pnpm", "2026-09-20T00:00:00Z")],
    });
    const result = await runSearch(runtime, { query: "pnpm" }, undefined);
    expect(textOf(result)).toBe(
      [
        "Messages (0): none in this session. Use scope 'workspace' to search every session.",
        "",
        "Conclusions (1):",
        "- Uses pnpm",
      ].join("\n"),
    );
  });

  it("truncates long content in the text and the details", async () => {
    const long = "x".repeat(800);
    const { runtime } = fakeRuntime({
      sessionSearch: async () => [message("aakash", "2026-09-28T10:00:00Z", long)],
    });
    const result = await runSearch(runtime, { query: "x" }, undefined);
    expect(result.details.messages[0]?.content).toHaveLength(500);
    expect(result.details.messages[0]?.content.endsWith("…")).toBe(true);
    expect(textOf(result).split("\n")[1]).toBe(`[2026-09-28 aakash] ${"x".repeat(499)}…`);
  });

  it("rejects an empty query and an unavailable runtime", async () => {
    await expect(runSearch(fakeRuntime().runtime, { query: "  " }, undefined)).rejects.toThrow(
      "query is empty",
    );
    await expect(
      runSearch(fakeRuntime({ active: false }).runtime, { query: "a" }, undefined),
    ).rejects.toThrow("Not signed in to Honcho");
  });
});

const CHAT_DETAILS: ChatDetails = {
  ms: 3_100,
  words: 10,
  questions: [
    {
      question: "What did the user decide about session naming?",
      level: "medium",
      scope: ["honcho"],
      ms: 3_100,
      words: 10,
      answer: "One session per pi session, **named** by its id.",
    },
  ],
};

const Q1 = '"What did the user decide about session naming?"';
const HEADER = "honcho_chat  user · scope honcho · 3.1s · 10 words";

describe("honcho_chat renderers", () => {
  it("collapsed and expanded at 100: header, the question row, the answer under a gutter", () => {
    expect(
      chatResultLines(CHAT_DETAILS, { expanded: false, isPartial: false }, 100, plain),
    ).toEqual([
      edge(HEADER, "ctrl+o expand", 100),
      "",
      edge(` ▸ medium  ${Q1}`, "3.1s · 10 words", 100),
    ]);
    expect(chatResultLines(CHAT_DETAILS, { expanded: true, isPartial: false }, 100, plain)).toEqual(
      [
        edge(HEADER, "ctrl+o collapse", 100),
        "",
        edge(` ▾ medium  ${Q1}`, "3.1s · 10 words", 100),
        "   │ One session per pi session, named by its id.",
      ],
    );
  });

  it("partial: the call line names the tool, the row shows it is asking", () => {
    const state: { progress?: { done: number; total: number } } = {};
    const call = renderChatCall({ query: "a" }, plain, { isPartial: true, state });
    expect(call.render(100)).toEqual(["honcho_chat"]);
    const partial: ChatDetails = { ms: 0, words: 0, questions: [{ question: "a", level: "low" }] };
    const result = renderChatResult(
      { content: [], details: partial },
      { expanded: false, isPartial: true },
      plain,
      { state },
    );
    expect(result.render(60)).toEqual([edge(' ▸ low     "a"', "asking…", 60)]);
    expect(renderChatCall({ query: "a" }, plain, { isPartial: false, state }).render(100)).toEqual(
      [],
    );
  });

  it("shows a thrown error in place of the header", () => {
    const failed = {
      content: [{ type: "text" as const, text: "Not signed in to Honcho. Run /honcho login." }],
      details: {},
    };
    expect(
      renderChatResult(failed, { expanded: false, isPartial: false }, plain, { state: {} }).render(
        100,
      ),
    ).toEqual(["honcho_chat  Not signed in to Honcho. Run /honcho login."]);
  });
});

const SEARCH_DETAILS: SearchDetails = {
  query: "retry",
  scope: "session",
  messages: [
    {
      peerId: "aakash",
      createdAt: "2026-09-28T10:00:00Z",
      content: "Add a retry to the token refresh in config.ts",
    },
    {
      peerId: "pi",
      createdAt: "2026-09-27T09:00:00Z",
      content: "I'll wrap refreshAccessToken in a retry with backoff. ".repeat(6),
    },
  ],
  conclusions: [
    { content: "Runs tests with pnpm test, never npm", createdAt: "2026-09-20T00:00:00Z" },
  ],
};

describe("honcho_search renderers", () => {
  it("call line shows the query and a non-default scope", () => {
    expect(renderSearchCall({ query: "retry  backoff" }, plain).render(100)).toEqual([
      'honcho_search "retry backoff"',
    ]);
    expect(renderSearchCall({ query: "retry", scope: "workspace" }, plain).render(100)).toEqual([
      'honcho_search "retry" · workspace',
    ]);
    const long = renderSearchCall({ query: "x".repeat(200) }, plain).render(60);
    expect(visibleWidth(long[0] ?? "")).toBeLessThanOrEqual(60);
  });

  it("collapsed: counts with the ctrl+o hint", () => {
    expect(searchResultLines(SEARCH_DETAILS, false, 100, plain)).toEqual([
      edge(" 2 messages · 1 conclusion", "ctrl+o expand", 100),
    ]);
    expect(searchResultLines(SEARCH_DETAILS, false, 60, plain)).toEqual([
      edge(" 2 messages · 1 conclusion", "ctrl+o expand", 60),
    ]);
  });

  it("expanded at 100: both groups under a gutter, long messages capped at 3 lines", () => {
    expect(searchResultLines(SEARCH_DETAILS, true, 100, plain)).toEqual([
      edge(" 2 messages · 1 conclusion", "ctrl+o collapse", 100),
      "   │ Messages",
      "   │ 2026-09-28  aakash  Add a retry to the token refresh in config.ts",
      "   │ 2026-09-27  pi  I'll wrap refreshAccessToken in a retry with backoff. I'll wrap",
      "   │   refreshAccessToken in a retry with backoff. I'll wrap refreshAccessToken in a",
      "   │   retry with backoff. I'll wrap refreshAccessToken in a retry with backoff. I'll …",
      "   │",
      "   │ Conclusions",
      "   │ 2026-09-20  Runs tests with pnpm test, never npm",
    ]);
  });

  it("expanded at 60 stays within width", () => {
    const lines = searchResultLines(SEARCH_DETAILS, true, 60, plain);
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(60);
    }
    expect(lines).toContain("   │ Conclusions");
  });

  it("empty results and errors", () => {
    const empty = { ...SEARCH_DETAILS, messages: [], conclusions: [] };
    expect(searchResultLines(empty, true, 100, plain)).toEqual([
      " no matching messages or conclusions",
    ]);
    const failed = { content: [{ type: "text" as const, text: "query is empty" }], details: {} };
    expect(
      renderSearchResult(failed, { expanded: false, isPartial: false }, plain).render(60),
    ).toEqual([" query is empty"]);
    expect(
      renderSearchResult(
        { content: [], details: {} },
        { expanded: false, isPartial: true },
        plain,
      ).render(60),
    ).toEqual([]);
  });
});
