import {
  DEFAULT_BASE_URL,
  normalizeBaseUrl,
  pickCredential,
  piHonchoReader,
} from "@honcho-ai/harness-plugin-core";
import type { Credential } from "../../auth/credentials.js";
import { HOST, readConfigStrict, updateHost } from "../../config-file.js";
import type { Json, JsonObject } from "../../config-file.js";
import { endpointLabel, resolveSettings } from "../../settings.js";
import type { PiSettings } from "../../settings.js";
import { scopeTag } from "../entries.js";
import type { AccountMethod, ScopeTag } from "../entries.js";

type Env = Record<string, string | undefined>;

export type Section = "Connection";
export const SECTIONS: readonly Section[] = ["Connection"];

/** Row actions that need the overlay closed first. */
export type ConfigAction = "login" | "logout";

const ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const ID_ERROR = "use letters, numbers, _ or -";
const URL_ERROR = "enter an http(s) URL";

/** A dim line under a row; `value` renders in the normal text color. */
export interface HelperLine {
  text: string;
  value?: string;
  note?: string;
}

interface RowBase {
  id: string;
  section: Section;
  label: string;
  scope(): ScopeTag | undefined;
  /** The environment variable pinning this value; edits are refused while it is set. */
  envVar?(): string | undefined;
  hint?(): string | undefined;
  helpers?(): HelperLine[];
}

export interface ChoiceRow extends RowBase {
  kind: "choice";
  options: readonly string[];
  get(): string;
  set(value: string): void;
}

export type Parsed = { value: string | undefined } | { error: string };

export interface TextRow extends RowBase {
  kind: "text";
  display(): string;
  /** Prefill for the inline editor. */
  get(): string;
  /** `value: undefined` resets the key to its default. */
  parse(input: string): Parsed;
  set(value: string | undefined): void;
}

export interface NumberRow extends RowBase {
  kind: "number";
  min: number;
  max: number;
  step: number;
  get(): number;
  set(value: number): void;
}

export interface ChecksRow extends RowBase {
  kind: "checks";
  boxes: readonly { key: string; label: string }[];
  /** Checked keys. */
  get(): readonly string[];
  set(keys: string[]): void;
}

export interface ToggleRow extends RowBase {
  kind: "toggle";
  get(): boolean;
  set(value: boolean): void;
}

export interface ActionRow extends RowBase {
  kind: "action";
  display(): string;
  action(): ConfigAction;
}

export type Row = ChoiceRow | TextRow | NumberRow | ChecksRow | ToggleRow | ActionRow;

export interface ConfigModelOptions {
  path: string;
  env?: Env;
  /** The runtime's sign-in expired, so the account row offers sign-in instead of sign-out. */
  expired?: boolean;
}

const firstSet = (env: Env, names: string[]): string | undefined => names.find((name) => env[name]);

/** Reads the shared config file and writes each change back immediately. */
export class ConfigModel {
  readonly path: string;
  readonly env: Env;
  readonly expired: boolean;
  file: JsonObject = {};
  settings: PiSettings;
  credential: Credential | null = null;

  /** Throws `ConfigParseError` when the file does not parse. */
  constructor(opts: ConfigModelOptions) {
    this.path = opts.path;
    this.env = opts.env ?? process.env;
    this.expired = opts.expired ?? false;
    this.settings = resolveSettings({}, this.env);
    this.reload();
  }

  reload(): void {
    this.file = readConfigStrict(this.path);
    this.settings = resolveSettings(this.file, this.env);
    this.credential = pickCredential(this.file, {
      host: HOST,
      baseUrl: this.settings.baseUrl,
      env: this.env,
      legacy: piHonchoReader,
    });
  }

  /** Sets `hosts.pi.<key>` against the file on disk; `undefined` deletes it. */
  setPi(key: string, value: Json | undefined): void {
    updateHost({ [key]: value }, this.path);
    this.reload();
  }

  envVar(field: "baseUrl" | "workspace" | "peerName" | "aiPeer" | "apiKey"): string | undefined {
    const names = {
      baseUrl: "HONCHO_BASE_URL",
      workspace: "HONCHO_WORKSPACE",
      peerName: "HONCHO_PEER_NAME",
      aiPeer: "HONCHO_AI_PEER",
      apiKey: "HONCHO_API_KEY",
    };
    return firstSet(this.env, [names[field]]);
  }
}

export const accountMethod = (credential: Credential): AccountMethod =>
  credential.source === "oauth" ? "oauth" : credential.source === "env" ? "env key" : "api key";

export const credentialScope = (credential: Credential): ScopeTag =>
  credential.source === "env" ? "env" : "pi only";

export const envNotice = (row: Row, variable: string): string =>
  `set by ${variable}; unset it to ${row.id === "account" ? "sign out" : "edit here"}`;

export const parseId = (input: string, opts: { allowEmpty: boolean }): Parsed => {
  const value = input.trim();
  if (!value) {
    return opts.allowEmpty ? { value: undefined } : { error: "can't be empty" };
  }
  return ID_PATTERN.test(value) ? { value } : { error: ID_ERROR };
};

export const parseBaseUrl = (input: string): Parsed => {
  const raw = input.trim();
  if (!raw || /\s/.test(raw)) {
    return { error: URL_ERROR };
  }
  // NormalizeBaseUrl would turn "ftp://x" into "https://ftp://x"
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && !/^https?:\/\//i.test(raw)) {
    return { error: URL_ERROR };
  }
  const url = normalizeBaseUrl(raw);
  try {
    const parsed = new URL(url);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
      return { error: URL_ERROR };
    }
  } catch {
    return { error: URL_ERROR };
  }
  return { value: url };
};

/** Snaps to the next multiple of `step` in the given direction, clamped to the range. */
export const stepValue = (
  value: number,
  dir: 1 | -1,
  step: number,
  min: number,
  max: number,
): number => {
  const next =
    dir > 0 ? Math.floor(value / step) * step + step : Math.ceil(value / step) * step - step;
  return Math.min(max, Math.max(min, next));
};

export const cycleChoice = (row: ChoiceRow, dir: 1 | -1): void => {
  const count = row.options.length;
  const index = row.options.indexOf(row.get());
  const next = row.options[(((index + dir) % count) + count) % count];
  if (next !== undefined && next !== row.get()) {
    row.set(next);
  }
};

export const stepNumber = (row: NumberRow, dir: 1 | -1): void => {
  const next = stepValue(row.get(), dir, row.step, row.min, row.max);
  if (next !== row.get()) {
    row.set(next);
  }
};

export const toggleBox = (row: ChecksRow, key: string): void => {
  const on = new Set(row.get());
  if (on.has(key)) {
    on.delete(key);
  } else {
    on.add(key);
  }
  row.set(row.boxes.map((box) => box.key).filter((k) => on.has(k)));
};

/** Every row of the overlay in display order; values are read live from the model. */
export const buildRows = (model: ConfigModel): Row[] => {
  const s = () => model.settings;
  return [
    {
      id: "account",
      section: "Connection",
      label: "account",
      kind: "action",
      display: () =>
        model.credential ? `${s().peerName} · ${accountMethod(model.credential)}` : "not signed in",
      hint: () => {
        const { credential } = model;
        if (!credential) {
          return "enter to sign in";
        }
        if (credential.source === "env") {
          return "from HONCHO_API_KEY";
        }
        return model.expired && credential.source === "oauth"
          ? "expired, enter to sign in"
          : "enter to sign out";
      },
      action: () =>
        !model.credential || (model.expired && model.credential.source === "oauth")
          ? "login"
          : "logout",
      scope: () => (model.credential ? credentialScope(model.credential) : undefined),
      envVar: () => (model.credential?.source === "env" ? model.envVar("apiKey") : undefined),
    },
    {
      id: "endpoint",
      section: "Connection",
      label: "endpoint",
      kind: "text",
      display: () => endpointLabel(s().baseUrl),
      get: () => s().baseUrl,
      parse: parseBaseUrl,
      // Honcho cloud is the default, so it is never spelled out
      set: (url) => model.setPi("baseUrl", url === DEFAULT_BASE_URL ? undefined : url),
      hint: () => (s().baseUrl === DEFAULT_BASE_URL ? undefined : "self-hosted"),
      scope: () => scopeTag(s().sources.baseUrl),
      envVar: () => model.envVar("baseUrl"),
    },
    {
      id: "workspace",
      section: "Connection",
      label: "workspace",
      kind: "text",
      display: () => s().workspace,
      get: () => s().workspace,
      parse: (input) => parseId(input, { allowEmpty: true }),
      set: (value) => model.setPi("workspace", value),
      scope: () => scopeTag(s().sources.workspace),
      envVar: () => model.envVar("workspace"),
    },
    {
      id: "peerName",
      section: "Connection",
      label: "your peer",
      kind: "text",
      display: () => s().peerName,
      get: () => s().peerName,
      parse: (input) => parseId(input, { allowEmpty: true }),
      set: (value) => model.setPi("peerName", value),
      scope: () => scopeTag(s().sources.peerName),
      envVar: () => model.envVar("peerName"),
    },
    {
      id: "aiPeer",
      section: "Connection",
      label: "agent peer",
      kind: "text",
      display: () => s().aiPeer,
      get: () => s().aiPeer,
      parse: (input) => parseId(input, { allowEmpty: true }),
      set: (value) => model.setPi("aiPeer", value),
      scope: () => scopeTag(s().sources.aiPeer),
      envVar: () => model.envVar("aiPeer"),
    },
  ];
};
