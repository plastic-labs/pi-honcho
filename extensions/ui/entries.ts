import type { SettingSource } from "../settings.js";

export const STATUS_ENTRY_TYPE = "honcho-status";
export const LOGIN_ENTRY_TYPE = "honcho-login";

/** Right-hand column in the status panel and settings overlay. */
export type ScopeTag = "pi only" | "env" | "default";

export const scopeTag = (source: SettingSource): ScopeTag =>
  source === "env" ? "env" : source === "pi" ? "pi only" : "default";

export type AccountMethod = "oauth" | "api key" | "env key";

export interface StatusSnapshot {
  state: "connected" | "connecting" | "signed-out" | "expired" | "unreachable" | "error";
  endpoint: string;
  latencyMs?: number;
  error?: string;
  account?: {
    name: string;
    method: AccountMethod;
    scope: ScopeTag;
    /** Minutes until the OAuth access token is refreshed. */
    renewsInMin?: number;
  };
  /** `note` names a 1.0.x env var that supplied the value. */
  workspace: { value: string; scope: ScopeTag; note?: string };
  peers: { user: string; ai: string; scope: ScopeTag };
  session?: { name: string; scopes: string[] };
  memory?: { conclusions?: number; peerCardFacts?: number; sessions?: number };
  queue?: { pending: number; inProgress: number };
  tools: string[];
  warnings: string[];
}

export interface LoginEntryData {
  user: string;
  method: "oauth" | "api key";
  endpoint: string;
  workspace: string;
  peer: string;
  aiPeer: string;
  session: string;
  savedTo: string;
  /** E.g. which OAuth client the grant was issued to. */
  note?: string;
}
