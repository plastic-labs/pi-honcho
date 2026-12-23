import type {
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { UploadQueue, extractMessages, toInputs, uploadBatches } from "./capture.js";
import { registerCommands } from "./commands.js";
import { errorMessage, outOfCredits, withTimeout } from "./honcho.js";
import {
  SECTION_NAME,
  TURN_MESSAGE_TYPE,
  formatSection,
  recallForTurn,
  shouldSkipPrompt,
} from "./memory.js";
import { HonchoRuntime } from "./runtime.js";
import { TURN_BUDGET_MS } from "./settings.js";
import { subagentLabels, takeHandoff, trackSubagent } from "./subagent.js";
import { registerTools } from "./tools.js";
import { PendingTurn } from "./ui/pending.js";
import { registerRenderers } from "./ui/renderers.js";

/** A session pi just created, or forked into a new id; resumed and reloaded ones already exist. */
const isNewSession = (reason: string, ctx: ExtensionContext): boolean => {
  if (reason === "fork") {
    return true;
  }
  try {
    return !ctx.sessionManager.getEntries().some((entry) => entry.type === "message");
  } catch {
    return false;
  }
};

export default function honcho(pi: ExtensionAPI): void {
  const runtime = new HonchoRuntime(pi);
  const uploads = new UploadQueue((error) => {
    runtime.lastError = `saving messages failed: ${errorMessage(error)}`;
    runtime.log("messages.failed", { error: errorMessage(error) });
  });
  const pending = new PendingTurn();

  registerRenderers(pi);
  registerTools(pi, runtime);
  registerCommands(pi, runtime);

  // The text as typed, before pi expands skills and prompt templates
  let typed: { text: string; source: string } | undefined;
  // This run's prompt as pi expanded it, paired with what the user typed
  let turn: { expanded: string; typed: string; fromExtension: boolean } | undefined;
  // Steers and follow-ups other extensions sent while a run was streaming
  let extensionTexts: string[] = [];

  pi.on("input", (event) => {
    pending.clear();
    if (!event.streamingBehavior) {
      typed = { text: event.text, source: event.source };
    } else if (event.source === "extension") {
      extensionTexts.push(event.text.trim());
    }
  });

  pi.on("session_start", (event, ctx) => {
    trackSubagent(ctx.sessionManager.getSessionId());
    runtime.start(ctx, { newSession: isNewSession(event.reason, ctx) });
  });

  pi.on("model_select", (event) => {
    runtime.setModel(event.model.id);
  });

  // Directives and the peer card from session start, then a dialectic recall for the prompt
  pi.on("before_agent_start", async (event) => {
    const raw = typed;
    typed = undefined;
    turn = {
      expanded: event.prompt,
      typed: raw?.text ?? event.prompt,
      fromExtension: raw?.source === "extension",
    };
    if (runtime.phase === "signed-out" || runtime.phase === "error") {
      return;
    }
    const query = turn.typed;
    const recall = !turn.fromExtension && !shouldSkipPrompt(query);
    if (recall || !runtime.connection || !runtime.startup) {
      pending.show(runtime.ctx, event.prompt, recall ? "checking memory" : "loading memory");
    }
    try {
      const deadline = Date.now() + TURN_BUDGET_MS;
      const remaining = () => Math.max(0, deadline - Date.now());
      const connection = await runtime.ready(TURN_BUDGET_MS);
      if (!connection) {
        return;
      }
      const startup = await runtime.startupReady(Math.min(remaining(), 10_000));
      // Set on every turn: skipping it once makes pi emit a patch that removes the section
      event.systemPromptOptions.sections[SECTION_NAME] = formatSection(
        startup ?? { peerCard: null },
        { peer: runtime.settings.peerName, scopes: runtime.scopes },
      );
      return recall ? await recallTurn(query, remaining()) : undefined;
    } finally {
      pending.settle();
    }
  });

  /** The per-turn dialectic recall as a custom message; a failure or timeout only warns. */
  const recallTurn = async (
    query: string,
    budgetMs: number,
  ): Promise<BeforeAgentStartEventResult | undefined> => {
    try {
      const result = await runtime.footer.working("checking memory", () =>
        withTimeout(
          runtime.call((c) => recallForTurn(c.dialecticPeer, runtime.settings.peerName, query), {
            quiet: true,
            paid: true,
          }),
          budgetMs,
        ),
      );
      runtime.log("recall.done", { words: result?.details.words ?? 0 });
      if (!result) {
        return undefined;
      }
      return {
        message: {
          customType: TURN_MESSAGE_TYPE,
          content: result.content,
          display: true,
          details: result.details,
        },
      };
    } catch (error) {
      const timedOut = (error as Error)?.name === "TurnTimeoutError";
      runtime.log("recall.failed", { error: errorMessage(error), timedOut });
      // The runtime has said so, once
      if (outOfCredits(error)) {
        return undefined;
      }
      runtime.safe(() =>
        runtime.ctx?.ui.notify(
          timedOut
            ? `honcho: memory check timed out after ${TURN_BUDGET_MS / 1000}s; continuing without it`
            : `honcho: memory check failed (${errorMessage(error)}); continuing without it`,
          "warning",
        ),
      );
      return undefined;
    }
  };

  pi.on("message_start", (event) => {
    if (event.message.role === "user") {
      pending.clear();
    }
  });

  pi.on("agent_end", (event) => {
    pending.clear();
    const prompt = turn ? { ...turn, extensionTexts } : undefined;
    turn = undefined;
    extensionTexts = [];
    const { phase } = runtime;
    // A run another extension started is a system run, not the user's conversation
    if (prompt?.fromExtension) {
      return;
    }
    const firstRun = takeHandoff();
    if (phase === "signed-out" || phase === "error") {
      return;
    }
    const messages = extractMessages(event.messages, prompt);
    if (!messages.length) {
      return;
    }
    // A dropped prompt (a slash command) leaves a reply first; no later message is the hand-off
    if (firstRun && messages[0]?.role === "user") {
      messages[0].handoff = true;
    }
    const meta = {
      source: "pi",
      pi_session: runtime.ctx?.sessionManager.getSessionId() ?? "",
      ...subagentLabels(),
    };
    uploads.enqueue(() =>
      runtime.call(
        async (c) => {
          const inputs = toInputs(c, messages, meta);
          await uploadBatches(c.session, inputs);
          runtime.log("messages.saved", {
            session: c.sessionName,
            messages: messages.length,
            chunks: inputs.length,
          });
        },
        { paid: true },
      ),
    );
  });

  pi.on("session_before_compact", async () => {
    await uploads.flush();
  });

  pi.on("session_shutdown", async () => {
    pending.clear();
    await uploads.flush();
    runtime.dispose();
  });
}
