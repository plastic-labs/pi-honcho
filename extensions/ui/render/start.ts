import type { Theme } from "@earendil-works/pi-coding-agent";
import type { StartEntryData } from "../../memory.js";
import { cardHeader, count, gutter, gutterWidth, hanging, words } from "./layout.js";
import type { RenderOptions } from "./layout.js";

/** Collapsed detail, e.g. `session start · directives · peer card 14 facts · in system prompt`. */
export const startDetail = (data: StartEntryData): string => {
  const facts = (data.peerCard ?? []).length;
  const card =
    data.peerCard === null
      ? "peer card unavailable"
      : facts
        ? `peer card ${count(facts, "fact")}`
        : "no peer card yet";
  return ["session start", "directives", card, "in system prompt"].join(" · ");
};

const peerCardLines = (data: StartEntryData, width: number, theme: Theme): string[] => {
  const facts = data.peerCard ?? [];
  const lines = [`${theme.bold("Peer card")}${theme.fg("dim", ` · ${data.peer}`)}`];
  if (!facts.length) {
    return [...lines, theme.fg("dim", data.peerCard === null ? "unavailable" : "no facts yet")];
  }
  for (const fact of facts) {
    lines.push(...hanging(`${theme.fg("dim", "-")} `, words(fact), width));
  }
  return lines;
};

/** The `honcho-start` entry: one line collapsed, session, scopes and peer card when expanded. */
export const formatStartEntry = (
  data: StartEntryData,
  expanded: boolean,
  width: number,
  theme: Theme,
  opts: RenderOptions = {},
): string[] => {
  const pad = opts.pad ?? 1;
  const header = cardHeader(startDetail(data), expanded, width, theme, opts);
  if (!expanded) {
    return [header];
  }
  const inner = gutterWidth(width, pad);
  const scopes = data.scopes?.length ? ` · scopes ${data.scopes.join(", ")}` : "";
  const body = [
    `${theme.bold("Session")}${theme.fg("dim", ` · ${data.session}${scopes}`)}`,
    "",
    ...peerCardLines(data, inner, theme),
  ];
  return [header, ...gutter(body, theme, pad)];
};
