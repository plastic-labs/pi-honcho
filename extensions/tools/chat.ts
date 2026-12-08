import { defineTool } from "@earendil-works/pi-coding-agent";
import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { Static } from "typebox";
import { abortable, errorMessage, withTimeout } from "../honcho.js";
import { countWords } from "../memory.js";
import { TOOL_NAMES } from "../runtime.js";
import { DEFAULT_REASONING, REASONING_LEVELS, normalizeReasoning } from "../settings.js";
import type { ReasoningLevel } from "../settings.js";
import { formatSeconds } from "../ui/status.js";
import { ensureActive } from "./common.js";
import type { ToolRuntime } from "./common.js";
import {
  GUTTER_WIDTH,
  Lines,
  answerLines,
  cutPlain,
  errorLines,
  hanging,
  plural,
  rightAlign,
  toolTitle,
  withExpandHint,
  withGutter,
  wrap,
} from "./render.js";

export const CHAT_TIMEOUT_MS = 120_000;
const LEVEL_WIDTH = 8;
const NOTHING = "(Honcho has nothing on this)";

// Unsafe keeps the schema a bare string enum, which every provider accepts
const levelSchema = Type.Unsafe<ReasoningLevel>({
  type: "string",
  enum: [...REASONING_LEVELS],
  description:
    "Reasoning budget for this query: 'low' for simple lookups, 'medium' for general questions, 'high'/'max' for complex reasoning. Defaults to 'medium'.",
});

export const chatParameters = Type.Object({
  query: Type.String({ description: "Natural language question" }),
  scope: Type.Optional(
    Type.Union([Type.String(), Type.Array(Type.String())], {
      description:
        "Scope name, or several, to limit the answer to (e.g. a repository or machine name).",
    }),
  ),
  workspace: Type.Optional(
    Type.Boolean({
      description:
        "Ask across the whole workspace instead of about the user. Combine with scope to limit it.",
    }),
  ),
  reasoning_level: Type.Optional(levelSchema),
});

export type ChatParams = Static<typeof chatParameters>;

export interface ChatQuestion {
  question: string;
  level: ReasoningLevel;
  /** Scopes the answer was limited to. */
  scope?: string[];
  /** Asked across the workspace instead of about the user. */
  workspace?: boolean;
  /** Set once the question settles. */
  ms?: number;
  words?: number;
  answer?: string;
  error?: string;
}

export interface ChatDetails {
  questions: ChatQuestion[];
  ms: number;
  words: number;
}

export const CHAT_DESCRIPTION = [
  "Ask Honcho a question and get a reasoned answer from memory. By default it answers about the user from everything Honcho knows about them.",
  "Pass `scope` to answer only from the sessions in one or more scopes (each pi session is in a scope for its git repository and one for its machine).",
  "Pass `workspace: true` to ask about the whole workspace: every peer, not just the user.",
].join(" ");

/** One scope name or several, blanks dropped. */
export const parseScope = (value: unknown): string[] | undefined => {
  const names = (Array.isArray(value) ? value : [value])
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .map((v) => v.trim());
  return names.length ? names : undefined;
};

const settled = (q: ChatQuestion): boolean => q.ms !== undefined;

const totalWords = (questions: ChatQuestion[]): number =>
  questions.reduce((sum, q) => sum + (q.words ?? 0), 0);

const target = (q: ChatQuestion): string => {
  const parts = [
    q.workspace ? "workspace" : "user",
    ...(q.scope ? [`scope ${q.scope.join(", ")}`] : []),
  ];
  return parts.join(" · ");
};

/** Model-facing text: a header line, then the answer. */
export const formatChatResult = (details: ChatDetails): string => {
  const answered = details.questions.filter((q) => q.answer).length;
  const lines = [`recalled ${plural(answered, "answer")}`];
  for (const q of details.questions) {
    const time = q.ms === undefined ? "" : ` (${formatSeconds(q.ms)})`;
    const body = q.error !== undefined ? `(failed: ${q.error})` : q.answer || NOTHING;
    lines.push("", `[${q.level} · ${target(q)}] "${q.question}"${time}`, body);
  }
  return lines.join("\n");
};

/** What the model hears when the key's level refuses `scope` or `workspace`. */
export const KEY_LEVEL_NOTICE =
  "`scope` and `workspace` need a workspace-level Honcho key, and this one is limited to a peer or session. Ask again without `scope` or `workspace` to search the user's own memory.";

/**
 * Honcho refused a scoped or workspace-wide question because of the key's level
 * ("`scope` requires a workspace- or admin-level key", "JWT not permissioned for this
 * resource"), not because the sign-in failed, so the runtime must not treat it as one.
 */
export const isKeyLevelDenied = (error: unknown): boolean => {
  const status = (error as { status?: number } | null)?.status;
  const message = error instanceof Error ? error.message : "";
  return (
    (status === 401 || status === 403) &&
    /workspace- or admin-level|not permissioned/i.test(message)
  );
};

const KEY_LEVEL_DENIED = Symbol("key-level-denied");

/** Asks Honcho once: the user's own view by default, the workspace with `workspace: true`. */
export const runChat = async (
  runtime: ToolRuntime,
  params: ChatParams,
  signal: AbortSignal | undefined,
  onUpdate: AgentToolUpdateCallback<ChatDetails> | undefined,
): Promise<AgentToolResult<ChatDetails>> => {
  await ensureActive(runtime);
  const started = Date.now();
  const scope = parseScope(params.scope);
  const q: ChatQuestion = {
    question: params.query.trim(),
    level: normalizeReasoning(params.reasoning_level) ?? DEFAULT_REASONING,
    ...(scope ? { scope } : {}),
    ...(params.workspace === true ? { workspace: true } : {}),
  };
  const snapshot = (): ChatDetails => ({
    questions: [{ ...q }],
    ms: Date.now() - started,
    words: totalWords([q]),
  });
  onUpdate?.({ content: [{ type: "text", text: "asking" }], details: snapshot() });

  try {
    if (!q.question) {
      throw new Error("empty query");
    }
    const options = {
      ...(scope ? { scope: scope.length === 1 ? scope[0] : scope } : {}),
      reasoningLevel: q.level,
    };
    const answer = await abortable(
      withTimeout(
        runtime.call(
          async (c): Promise<string | null | typeof KEY_LEVEL_DENIED> => {
            const ask = q.workspace
              ? c.clients.dialectic.chat(q.question, options)
              : c.dialecticPeer.chat(q.question, options);
            if (!scope && !q.workspace) {
              return ask;
            }
            // Caught here so the runtime doesn't read the key's level as a failed sign-in
            try {
              return await ask;
            } catch (error) {
              if (isKeyLevelDenied(error)) {
                return KEY_LEVEL_DENIED;
              }
              throw error;
            }
          },
          { quiet: true },
        ),
        CHAT_TIMEOUT_MS,
      ),
      signal,
    );
    if (answer === KEY_LEVEL_DENIED) {
      throw new Error(KEY_LEVEL_NOTICE);
    }
    const text = answer?.trim();
    q.words = text ? countWords(text) : 0;
    if (text) {
      q.answer = text;
    }
  } catch (error) {
    if (signal?.aborted) {
      throw new Error("Aborted");
    }
    q.error = errorMessage(error);
  } finally {
    q.ms = Date.now() - started;
  }

  const details = snapshot();
  return {
    content: [{ type: "text", text: formatChatResult(details) }],
    details,
    ...(q.error !== undefined ? { isError: true } : {}),
  };
};

interface CallState {
  /** Latest partial details, written by renderResult and read lazily by the call line. */
  progress?: { done: number; total: number };
}

/** The call line; once the final result lands, the result header replaces it. */
export const renderChatCall = (
  _args: Partial<ChatParams> | undefined,
  theme: Theme,
  context: { isPartial: boolean; state: CallState },
): Component => {
  if (!context.isPartial) {
    return new Text("", 0, 0);
  }
  return new Lines(
    (width) => [truncateToWidth(toolTitle(TOOL_NAMES.chat, theme), width, "…")],
    false,
  );
};

const rowMeta = (q: ChatQuestion, theme: Theme): string => {
  if (q.ms === undefined) {
    return theme.fg("dim", "asking…");
  }
  if (q.error !== undefined) {
    return theme.fg("error", "failed");
  }
  const what = q.answer ? plural(q.words ?? 0, "word") : "nothing found";
  return theme.fg("dim", `${formatSeconds(q.ms)} · ${what}`);
};

/** ` ▸ medium  "question…"` with the timing flush right; returns whether the question was cut. */
const questionRow = (
  q: ChatQuestion,
  expanded: boolean,
  width: number,
  theme: Theme,
): { line: string; cut: boolean } => {
  const prefix = ` ${theme.fg("accent", expanded ? "▾" : "▸")} ${theme.fg("accent", q.level.padEnd(LEVEL_WIDTH))}`;
  let meta = rowMeta(q, theme);
  let budget = width - visibleWidth(prefix) - 2 - visibleWidth(meta) - 2;
  if (budget < 8) {
    meta = "";
    budget = width - visibleWidth(prefix) - 2;
  }
  const text = q.question.replace(/\s+/g, " ");
  const cut = visibleWidth(text) > budget;
  const shown = cut ? cutPlain(text, Math.max(1, budget)) : text;
  return { line: rightAlign(`${prefix}"${shown}"`, meta, width), cut };
};

const answerBody = (q: ChatQuestion, cut: boolean, width: number, theme: Theme): string[] => {
  if (!settled(q)) {
    return [];
  }
  const inner = Math.max(1, width - GUTTER_WIDTH);
  const lines: string[] = [];
  if (cut) {
    lines.push(
      ...hanging(theme.fg("dim", "asked  "), "       ", theme.fg("dim", q.question), inner),
      "",
    );
  }
  if (q.error !== undefined) {
    lines.push(...wrap(theme.fg("error", `failed: ${q.error}`), inner));
  } else if (q.answer) {
    lines.push(...answerLines(q.answer, inner, theme));
  } else {
    lines.push(theme.fg("dim", "Honcho has nothing on this."));
  }
  return withGutter(lines, theme);
};

const headerSummary = (details: ChatDetails): string => {
  const parts = [...details.questions.map(target), formatSeconds(details.ms)];
  if (details.words > 0) {
    parts.push(plural(details.words, "word"));
  }
  return parts.join(" · ");
};

/** Pure layout of the result block, shared by the renderer and tests. */
export const chatResultLines = (
  details: ChatDetails,
  opts: { expanded: boolean; isPartial: boolean },
  width: number,
  theme: Theme,
): string[] => {
  const lines: string[] = [];
  if (!opts.isPartial) {
    const header = `${toolTitle(TOOL_NAMES.chat, theme)}${theme.fg("dim", `  ${headerSummary(details)}`)}`;
    lines.push(withExpandHint(header, opts.expanded, width, theme), "");
  }
  details.questions.forEach((q, i) => {
    const row = questionRow(q, opts.expanded, width, theme);
    lines.push(row.line);
    if (!opts.expanded) {
      return;
    }
    const body = answerBody(q, row.cut, width, theme);
    if (!body.length) {
      return;
    }
    lines.push(...body);
    if (i < details.questions.length - 1) {
      lines.push("");
    }
  });
  return lines;
};

const isChatDetails = (details: unknown): details is ChatDetails =>
  typeof details === "object" &&
  details !== null &&
  "questions" in details &&
  Array.isArray(details.questions);

export const renderChatResult = (
  result: AgentToolResult<unknown>,
  opts: { expanded: boolean; isPartial: boolean },
  theme: Theme,
  context: { state: CallState },
): Component => {
  const { details } = result;
  if (!isChatDetails(details)) {
    const prefix = `${toolTitle(TOOL_NAMES.chat, theme)}  `;
    return new Lines((width) =>
      errorLines(
        result,
        { expanded: opts.expanded, prefix, fallback: "honcho_chat failed" },
        width,
        theme,
      ),
    );
  }
  if (opts.isPartial) {
    context.state.progress = {
      done: details.questions.filter(settled).length,
      total: details.questions.length,
    };
  }
  return new Lines((width) => chatResultLines(details, opts, width, theme));
};

export const createChatTool = (runtime: ToolRuntime) =>
  defineTool<typeof chatParameters, ChatDetails, CallState>({
    name: TOOL_NAMES.chat,
    label: "Honcho",
    description: CHAT_DESCRIPTION,
    promptSnippet:
      "Ask Honcho, the user's persistent memory, about their preferences, history and past decisions",
    parameters: chatParameters,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    annotations: { readOnlyHint: true, openWorldHint: true },
    execute: (_id, params, signal, onUpdate) => runChat(runtime, params, signal, onUpdate),
    renderCall: (args, theme, context) => renderChatCall(args, theme, context),
    renderResult: (result, opts, theme, context) => renderChatResult(result, opts, theme, context),
  });
