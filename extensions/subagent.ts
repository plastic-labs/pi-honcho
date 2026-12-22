/** `<pid>:<pi session id>`, exported for the `pi` processes a sub-agent tool spawns. */
export const PARENT_SESSION_ENV = "PI_HONCHO_PARENT_SESSION";

/** On globalThis because pi re-imports the extension on /new and reload, after the variable is overwritten. */
const STATE = Symbol.for("pi-honcho.subagent");

interface SubagentState {
  parentSessionId: string;
  /** The parent's hand-off is still to come. */
  awaitingHandoff: boolean;
}

export interface SubagentLabels {
  subagent: true;
  parent_session_id: string;
}

const store = globalThis as { [STATE]?: SubagentState };

/** Records the parent this process inherited, if any, then names this session as its children's parent. */
export const trackSubagent = (sessionId: string, env: NodeJS.ProcessEnv = process.env): void => {
  const [, pid, parent] = /^(\d+):(.+)$/.exec(env[PARENT_SESSION_ENV] ?? "") ?? [];
  if (!pid || !parent) {
    store[STATE] = undefined;
  } else if (Number(pid) !== process.pid) {
    store[STATE] = { parentSessionId: parent, awaitingHandoff: true };
  }
  env[PARENT_SESSION_ENV] = `${process.pid}:${sessionId}`;
};

/** Metadata for every message a sub-agent saves; empty when this process isn't one. */
export const subagentLabels = (): SubagentLabels | Record<string, never> => {
  const state = store[STATE];
  return state ? { subagent: true, parent_session_id: state.parentSessionId } : {};
};

/** True once, for the sub-agent's first run: its prompt is the parent's hand-off. */
export const takeHandoff = (): boolean => {
  const state = store[STATE];
  if (!state?.awaitingHandoff) {
    return false;
  }
  state.awaitingHandoff = false;
  return true;
};
