import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { migrateHost, piHonchoReader } from "@honcho-ai/harness-plugin-core";
import type { Session } from "@honcho-ai/sdk";
import { AuthenticationError, Peer, ServerError, TimeoutError } from "@honcho-ai/sdk";
import { CredentialStore, SignInExpiredError, hasCliSignIn } from "./auth/credentials.js";
import type { Credential } from "./auth/credentials.js";
import {
  ConfigParseError,
  HOST,
  displayPath,
  getConfigPath,
  readConfig,
  readConfigStrict,
} from "./config-file.js";
import type { JsonObject } from "./config-file.js";
import {
  classify,
  createClients,
  errorMessage,
  outOfCredits,
  setModel,
  setToken,
  tokenOf,
  withTimeout,
} from "./honcho.js";
import type { Clients } from "./honcho.js";
import { log, logPath } from "./log.js";
import { START_ENTRY_TYPE, fetchStartupMemory } from "./memory.js";
import type { StartEntryData, StartupMemory } from "./memory.js";
import { sessionNameFor, sessionScopes } from "./session-name.js";
import {
  DEAD_HOST_KEYS,
  ENABLED_FILE_NOTICE,
  TIMEOUT_MS,
  endpointLabel,
  legacyEnvMessage,
  resolveSettings,
  wasTurnedOff,
} from "./settings.js";
import type { PiSettings } from "./settings.js";
import { FooterStatus } from "./ui/status.js";

/** Shown once when the key can't add sessions to scopes. */
/**
 * True when Honcho has no session by this name, or one with no messages: adding scopes then
 * queues no backfill. Any failure (a key that can't list sessions, say) means "don't attach".
 */
export const isNewToHoncho = async (
  honcho: Pick<Clients["fast"], "sessions">,
  sessionName: string,
): Promise<boolean> => {
  try {
    const page = await honcho.sessions({ filters: { id: sessionName }, size: 1 });
    const found = page.items[0];
    if (!found) {
      return true;
    }
    const messages = await found.messages({ size: 1 });
    return messages.items.length === 0;
  } catch {
    return false;
  }
};

/** Signed out while the file still holds the honcho CLI's sign-in, which 1.0.x shared. */
export const CLI_SIGN_IN_NOTICE =
  "pi now keeps its own Honcho sign-in instead of sharing the honcho CLI's, so it isn't signed in yet. Run /honcho login once.";

export const SCOPES_DENIED_NOTICE =
  "This Honcho key can't add sessions to scopes (that needs a workspace-level key), so sessions are saved without their repo and host scopes.";

/** Honcho refuses `scopes` from a key that isn't workspace-level (401 "Scope membership requires a workspace-level key"). */
export const isScopeDenied = (error: unknown): boolean => {
  const status = (error as { status?: unknown } | null)?.status;
  const message = error instanceof Error ? error.message : String(error);
  return (status === 401 || status === 403) && /scope membership/i.test(message);
};

export const TOOL_NAMES = { chat: "honcho_chat", search: "honcho_search" } as const;
const RECONNECT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 20_000;

export interface Connection {
  clients: Clients;
  credential: Credential;
  sessionName: string;
  userPeer: Peer;
  aiPeer: Peer;
  /** The user peer bound to the long-timeout dialectic client. */
  dialecticPeer: Peer;
  session: Session;
}

export type RuntimePhase =
  | "idle"
  | "signed-out"
  | "connecting"
  | "connected"
  | "expired"
  | "unreachable"
  | "error";

/** Per-session state; pi re-runs the extension factory for every session. */
export class HonchoRuntime {
  readonly footer = new FooterStatus();
  readonly store: CredentialStore;
  settings: PiSettings;
  file: JsonObject = {};
  credential: Credential | null = null;
  sessionName: string | undefined;
  /** This session's repo and host scopes, named in the directives. */
  scopes: string[] = [];
  /** Settings `migrateHost` moved into `hosts.pi` at startup. */
  migrated: string[] = [];
  connection: Connection | undefined;
  startup: StartupMemory | undefined;
  conclusions: number | undefined;
  phase: RuntimePhase = "idle";
  lastError: string | undefined;
  /** Why Honcho refuses to save and answer, when the account is out of credits. */
  paused: string | undefined;
  ctx: ExtensionContext | undefined;
  private connecting: Promise<Connection | undefined> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  /** Bumped by restart and dispose; work started under an older generation is discarded. */
  private generation = 0;
  /** The token that last failed auth, so a sign-in elsewhere can be noticed. */
  private failedToken: string | undefined;
  private model: string | undefined;
  /** pi started a new session, so its Honcho session is new and joins the repo and host scopes. */
  private newSession = false;
  private migrationStarted = false;
  /** Shown once, on the start that migrated a 1.0.x config that had `enabled: false`. */
  private enabledNotice: string | undefined;
  /** The key can't add sessions to scopes (it isn't workspace-level): later sessions skip them. */
  private scopesDenied = false;
  private scopesNotice: string | undefined;
  /** `config.legacy_env` is logged once per process. */
  private legacyEnvLogged = false;
  /** Signed out, but the honcho CLI's shared sign-in is in the file: say why. */
  private onCliSignIn = false;
  private cliNoticeShown = false;
  /** The startup config move; connect() and ready() wait for it so they never read the old shape. */
  private migrating: Promise<void> | undefined;

  constructor(readonly pi: ExtensionAPI) {
    this.store = new CredentialStore();
    this.settings = resolveSettings({});
  }

  get configPath(): string {
    return getConfigPath();
  }

  get active(): boolean {
    return this.phase === "connected";
  }

  get host(): string {
    return endpointLabel(this.settings.baseUrl);
  }

  /** Attach to the session and connect in the background; never awaits the network. */
  start(ctx: ExtensionContext, opts: { newSession?: boolean } = {}): void {
    this.ctx = ctx;
    this.model = ctx.model?.id;
    this.newSession = opts.newSession ?? false;
    this.footer.attach(ctx);
    void this.restart();
  }

  /** Moves an older config's settings into `hosts.pi` on the first start; never throws. */
  private migrate(): Promise<void> | undefined {
    if (this.migrationStarted) {
      return undefined;
    }
    this.migrationStarted = true;
    const wasOff = wasTurnedOff(readConfig(this.store.path));
    this.migrating = migrateHost(this.store.path, HOST, DEAD_HOST_KEYS, piHonchoReader)
      .then(
        (changed) => {
          this.migrated = changed;
          if (changed.length) {
            this.log("config.migrated", { changed });
          }
          // Only the start that migrates sees the unmarked block, so this shows once.
          if (wasOff) {
            this.enabledNotice = ENABLED_FILE_NOTICE;
            this.log("config.enabled_dropped", {});
            this.safe(() => this.ctx?.ui.notify(`honcho: ${ENABLED_FILE_NOTICE}`, "warning"));
          }
        },
        (error: unknown) => this.log("config.migrate_failed", { error: errorMessage(error) }),
      )
      .finally(() => {
        this.migrating = undefined;
      });
    return this.migrating;
  }

  /** Re-reads config and credentials, then reconnects if signed in. */
  async restart(): Promise<Connection | undefined> {
    if (this.disposed) {
      return undefined;
    }
    this.generation += 1;
    this.connection = undefined;
    this.startup = undefined;
    this.connecting = undefined;
    this.failedToken = undefined;
    // The new account may have credits
    this.paused = undefined;
    this.clearReconnect();
    const { generation } = this;
    const migration = this.migrate();
    if (migration) {
      await migration;
      if (this.stale(generation)) {
        return undefined;
      }
    }
    if (!this.load()) {
      return undefined;
    }
    return this.connect();
  }

  /** Returns false when there is nothing to connect (signed out, unreadable config). */
  load(): boolean {
    try {
      this.file = readConfigStrict(this.store.path);
    } catch (error) {
      this.file = {};
      this.settings = resolveSettings({});
      this.setPhase(
        "error",
        error instanceof ConfigParseError
          ? `${displayPath(error.path)} is not valid JSON`
          : errorMessage(error),
      );
      return false;
    }
    this.settings = resolveSettings(this.file);
    if (this.enabledNotice) {
      this.settings.warnings.unshift(this.enabledNotice);
    }
    if (this.scopesNotice) {
      this.settings.warnings.unshift(this.scopesNotice);
    }
    if (!this.legacyEnvLogged) {
      this.legacyEnvLogged = true;
      for (const legacy of this.settings.legacyEnv) {
        this.log("config.legacy_env", { message: legacyEnvMessage(legacy) });
      }
    }
    this.credential = this.store.resolve(this.settings.baseUrl);
    this.onCliSignIn = !this.credential && hasCliSignIn(this.file);
    if (this.onCliSignIn) {
      this.settings.warnings.unshift(CLI_SIGN_IN_NOTICE);
      if (!this.cliNoticeShown) {
        this.cliNoticeShown = true;
        this.log("auth.cli_sign_in_not_shared", {});
        this.safe(() => this.ctx?.ui.notify(`honcho: ${CLI_SIGN_IN_NOTICE}`, "warning"));
      }
    }
    this.syncTools();
    if (!this.credential) {
      this.setPhase("signed-out");
      return false;
    }
    // connect() no-ops while signed out, including after this load found a credential
    if (this.phase === "signed-out") {
      this.setPhase("idle");
    }
    return true;
  }

  /** Reconnects when a connection field or the credential changed. */
  async refreshSettings(): Promise<void> {
    const before = this.settings;
    const credentialBefore = this.credential?.token;
    let file: JsonObject;
    try {
      file = readConfigStrict(this.store.path);
    } catch {
      await this.restart();
      return;
    }
    const next = resolveSettings(file);
    const reconnect =
      next.baseUrl !== before.baseUrl ||
      next.workspace !== before.workspace ||
      next.peerName !== before.peerName ||
      next.aiPeer !== before.aiPeer ||
      this.store.resolve(next.baseUrl)?.token !== credentialBefore;
    if (reconnect) {
      await this.restart();
      return;
    }
    this.file = file;
    this.settings = next;
    this.syncTools();
  }

  /** Connects once; concurrent callers share the attempt. */
  connect(): Promise<Connection | undefined> {
    if (this.connection) {
      return Promise.resolve(this.connection);
    }
    if (this.migrating) {
      return this.migrating.then(() => this.connect());
    }
    if (this.phase === "signed-out") {
      return Promise.resolve(undefined);
    }
    if (!this.connecting) {
      const attempt: Promise<Connection | undefined> = this.doConnect(this.generation).finally(
        () => {
          if (this.connecting === attempt) {
            this.connecting = undefined;
          }
        },
      );
      this.connecting = attempt;
    }
    return this.connecting;
  }

  private stale(generation: number): boolean {
    return this.disposed || generation !== this.generation;
  }

  /** Waits for an in-flight connect, bounded by `ms`. */
  async ready(ms: number): Promise<Connection | undefined> {
    if (this.migrating) {
      const started = Date.now();
      await withTimeout(this.migrating, ms).catch(() => undefined);
      ms = Math.max(0, ms - (Date.now() - started));
    }
    if (this.connection) {
      return this.connection;
    }
    if (!this.connecting) {
      // An expired sign-in may have been replaced by another pi or the honcho CLI
      const signedInElsewhere =
        this.phase === "expired" &&
        this.store.resolve(this.settings.baseUrl)?.token !== this.failedToken;
      if (this.phase !== "unreachable" && !signedInElsewhere) {
        return undefined;
      }
      void this.connect();
    }
    try {
      return await withTimeout(this.connecting ?? Promise.resolve(undefined), ms);
    } catch {
      return undefined;
    }
  }

  /** Warn once that this key can't use scopes, and stop sending them for the rest of the process. */
  private denyScopes(): void {
    if (this.scopesDenied) {
      return;
    }
    this.scopesDenied = true;
    this.scopesNotice = SCOPES_DENIED_NOTICE;
    this.settings.warnings.unshift(SCOPES_DENIED_NOTICE);
    this.log("scopes.denied", {});
    this.safe(() => this.ctx?.ui.notify(`honcho: ${SCOPES_DENIED_NOTICE}`, "warning"));
  }

  private async doConnect(generation: number): Promise<Connection | undefined> {
    const { settings } = this;
    this.setPhase("connecting");
    try {
      const credential = await this.store.fresh(settings.baseUrl);
      if (this.stale(generation)) {
        return undefined;
      }
      if (!credential) {
        this.setPhase("signed-out");
        return undefined;
      }
      this.credential = credential;
      const sessionName = this.resolveSessionName();
      const scopes = await this.resolveScopes();
      // Scopes are attached only when the session is created; re-attaching would backfill it
      let attach = this.newSession && scopes.length > 0 && !this.scopesDenied;
      const build = async (token: string, current: Credential): Promise<Connection> => {
        const clients = createClients({
          token,
          baseUrl: settings.baseUrl,
          workspace: settings.workspace,
          timeoutMs: TIMEOUT_MS,
          model: this.model,
        });
        const [userPeer, aiPeer] = await Promise.all([
          clients.fast.peer(settings.peerName),
          clients.fast.peer(settings.aiPeer),
        ]);
        const dialecticPeer = new Peer(
          userPeer.id,
          settings.workspace,
          clients.dialectic.http,
          undefined,
          undefined,
          () => Promise.resolve(),
        );
        // A resumed pi session can still be new to Honcho (started under 1.0.1, or never saved)
        if (!attach && !this.newSession && scopes.length > 0 && !this.scopesDenied) {
          attach = await isNewToHoncho(clients.fast, sessionName);
        }
        // Both peers join with Honcho's defaults: each observes itself, not the other
        let session: Session;
        try {
          session = await clients.fast.session(sessionName, {
            peers: [userPeer, aiPeer],
            ...(attach ? { scopes } : {}),
          });
        } catch (error) {
          // Only a workspace-level key may add a session to scopes; save the session without them
          if (!attach || !isScopeDenied(error)) {
            throw error;
          }
          attach = false;
          this.denyScopes();
          session = await clients.fast.session(sessionName, { peers: [userPeer, aiPeer] });
        }
        return {
          clients,
          credential: current,
          sessionName,
          userPeer,
          aiPeer,
          dialecticPeer,
          session,
        };
      };
      const attempt = async (): Promise<Connection> => {
        try {
          return await build(credential.token, credential);
        } catch (error) {
          // The SDK caches a rejected workspace call, so a refreshed token needs fresh clients
          if (!(error instanceof AuthenticationError) || credential.source !== "oauth") {
            throw error;
          }
          const fresh = await this.store.fresh(settings.baseUrl);
          if (!fresh || fresh.token === credential.token) {
            throw error;
          }
          if (!this.stale(generation)) {
            this.credential = fresh;
          }
          return build(fresh.token, fresh);
        }
      };
      const connection = await withTimeout(attempt(), CONNECT_TIMEOUT_MS);
      if (this.stale(generation)) {
        return undefined;
      }
      this.connection = connection;
      this.credential = connection.credential;
      this.sessionName = sessionName;
      this.scopes = scopes;
      this.log("connected", {
        workspace: settings.workspace,
        session: sessionName,
        peers: [settings.peerName, settings.aiPeer],
        scopesAttached: attach ? scopes : [],
        credential: connection.credential.source,
      });
      this.newSession = false;
      this.lastError = undefined;
      this.failedToken = undefined;
      this.setPhase("connected");
      void this.loadStartup(connection);
      void this.refreshCounts();
      return connection;
    } catch (error) {
      if (this.stale(generation)) {
        return undefined;
      }
      const kind = classify(error);
      // A 500, a rate limit or a busy config lock at startup is worth retrying
      if (
        error instanceof ServerError ||
        kind === "rate-limited" ||
        /config lock/.test(errorMessage(error))
      ) {
        this.lastError = errorMessage(error);
        this.setPhase("unreachable");
        this.scheduleReconnect();
        return undefined;
      }
      this.fail(error);
      return undefined;
    }
  }

  /** The Honcho session is pi's session id, sanitized. */
  resolveSessionName(): string {
    const id = this.ctx?.sessionManager.getSessionId() ?? `pi-${process.pid}`;
    return sessionNameFor(id);
  }

  private async resolveScopes(): Promise<string[]> {
    const cwd = this.ctx?.cwd ?? process.cwd();
    const result = await this.pi
      .exec("git", ["rev-parse", "--git-common-dir"], { cwd, timeout: 3_000 })
      .catch(() => undefined);
    const commonDir = result && result.code === 0 ? result.stdout.trim() || undefined : undefined;
    return sessionScopes(cwd, commonDir);
  }

  private async loadStartup(connection: Connection): Promise<void> {
    const startup = await fetchStartupMemory(connection);
    if (this.disposed || this.connection !== connection) {
      return;
    }
    this.startup = startup;
    this.log("session_start.loaded", { peerCardFacts: startup.peerCard?.length ?? null });
    const data: StartEntryData = {
      peer: this.settings.peerName,
      session: connection.sessionName,
      scopes: this.scopes,
      peerCard: startup.peerCard,
    };
    this.safe(() => this.pi.appendEntry(START_ENTRY_TYPE, data));
  }

  /** Resolves when startup memory has loaded, bounded by `ms`. */
  async startupReady(ms: number): Promise<StartupMemory | undefined> {
    const deadline = Date.now() + ms;
    while (!this.startup && this.connection && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return this.startup;
  }

  async refreshCounts(): Promise<void> {
    const { connection } = this;
    if (!connection) {
      return;
    }
    try {
      const page = await connection.userPeer.conclusions.list({ size: 1 });
      this.conclusions = page.total;
    } catch {
      // Peer- or session-scoped keys cannot list conclusions
    }
    if (this.connection === connection && this.phase === "connected") {
      this.setPhase("connected");
    }
  }

  /**
   * Runs a Honcho call with token refresh, one retry after a 401, and footer bookkeeping.
   * `quiet` keeps slow-endpoint failures (5xx, timeouts) from marking Honcho unreachable.
   * `paid` marks a call that needs credits, so its success ends an out-of-credits pause.
   */
  async call<T>(
    fn: (connection: Connection) => Promise<T>,
    opts: { quiet?: boolean; paid?: boolean } = {},
  ): Promise<T> {
    const { generation } = this;
    const connection = this.connection ?? (await this.connect());
    if (!connection) {
      throw new Error(this.describeUnavailable());
    }
    let fresh: Credential | null;
    try {
      fresh = await this.store.fresh(this.settings.baseUrl);
    } catch (error) {
      if (!this.stale(generation)) {
        this.fail(error);
      }
      throw error;
    }
    if (!fresh) {
      // Signed out from another terminal; stop using the old credential
      if (!this.stale(generation)) {
        this.connection = undefined;
        this.startup = undefined;
        this.credential = null;
        this.clearReconnect();
        this.setPhase("signed-out");
      }
      throw new Error(this.describeUnavailable());
    }
    if (fresh.token !== tokenOf(connection.clients)) {
      setToken(connection.clients, fresh.token);
      connection.credential = fresh;
      this.credential = fresh;
    }
    try {
      const result = await this.withAuthRetry(connection, () => fn(connection));
      if (!this.stale(generation) && this.connection === connection && this.phase !== "connected") {
        this.setPhase("connected");
      }
      if (opts.paid && !this.stale(generation)) {
        this.setPaused(undefined);
      }
      return result;
    } catch (error) {
      const reason = outOfCredits(error);
      if (reason && !this.stale(generation)) {
        this.setPaused(reason);
      }
      const kind = classify(error);
      const slow = error instanceof ServerError || error instanceof TimeoutError;
      if (
        !this.stale(generation) &&
        (kind === "auth" || kind === "expired" || (kind === "unreachable" && !(opts.quiet && slow)))
      ) {
        this.fail(error);
      }
      throw error;
    }
  }

  private async withAuthRetry<T>(connection: Connection, fn: () => Promise<T>): Promise<T> {
    const { clients } = connection;
    const used = tokenOf(clients);
    try {
      return await fn();
    } catch (error) {
      if (!(error instanceof AuthenticationError) || connection.credential.source !== "oauth") {
        throw error;
      }
      // A concurrent call already swapped in a newer token
      if (tokenOf(clients) !== used) {
        return fn();
      }
      const fresh = await this.store.fresh(this.settings.baseUrl);
      if (!fresh || fresh.token === used) {
        throw error;
      }
      setToken(clients, fresh.token);
      connection.credential = fresh;
      this.credential = fresh;
      return fn();
    }
  }

  /** Says once when memory pauses for lack of credits and once when it is back; the footer follows. */
  private setPaused(reason: string | undefined): void {
    if (reason === this.paused) {
      return;
    }
    this.paused = reason;
    this.log(reason ? "paused" : "resumed", { reason });
    this.safe(() =>
      this.ctx?.ui.notify(
        reason
          ? `honcho: memory is paused and messages aren't being saved. ${reason}`
          : "honcho: memory is saving again. Messages from while it was paused were not saved.",
        reason ? "warning" : "info",
      ),
    );
    this.setPhase(this.phase);
  }

  describeUnavailable(): string {
    switch (this.phase) {
      case "signed-out":
        return this.onCliSignIn
          ? CLI_SIGN_IN_NOTICE
          : "Not signed in to Honcho. Run /honcho login.";
      case "expired":
        return "Honcho sign-in expired. Run /honcho login.";
      case "unreachable":
        return `${this.host} is unreachable; Honcho memory is paused.`;
      case "error":
        return this.lastError ?? "Honcho is not configured correctly.";
      default:
        return "Honcho is not connected yet.";
    }
  }

  private fail(error: unknown): void {
    if (this.disposed) {
      return;
    }
    this.lastError = errorMessage(error);
    this.log("error", { error: this.lastError, phase: this.phase });
    const kind = error instanceof SignInExpiredError ? "expired" : classify(error);
    if (kind === "expired" || kind === "auth") {
      this.failedToken = this.credential?.token;
    }
    if (kind === "expired") {
      this.setPhase("expired");
    } else if (kind === "auth") {
      this.setPhase(
        this.credential?.source === "oauth" ? "expired" : "error",
        `${this.host} rejected the key: ${this.lastError}`,
      );
    } else if (kind === "unreachable" || (error as Error)?.name === "TurnTimeoutError") {
      this.setPhase("unreachable");
      this.scheduleReconnect();
    } else {
      this.setPhase("error", this.lastError);
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnect();
    if (this.disposed) {
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.phase !== "unreachable") {
        return;
      }
      const probe = this.connection ? this.call((c) => c.userPeer.getCard()) : this.connect();
      void probe
        .catch(() => undefined)
        .finally(() => {
          if (this.phase === "unreachable" && !this.reconnectTimer) {
            this.scheduleReconnect();
          }
        });
    }, RECONNECT_MS);
    this.reconnectTimer.unref?.();
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    this.reconnectTimer = undefined;
  }

  setPhase(phase: RuntimePhase, message?: string): void {
    this.phase = phase;
    if (phase === "error" && message) {
      this.lastError = message;
    }
    switch (phase) {
      case "signed-out":
        this.footer.set({ kind: "signed-out" });
        break;
      case "connecting":
        this.footer.set({ kind: "connecting" });
        break;
      case "connected":
        if (this.paused) {
          this.footer.set({ kind: "paused" });
          break;
        }
        this.footer.set({
          kind: "connected",
          peer: this.settings.peerName,
          workspace: this.settings.workspace,
          session: this.sessionName ?? "",
          conclusions: this.conclusions,
        });
        break;
      case "expired":
        this.footer.set({ kind: "expired" });
        break;
      case "unreachable":
        this.footer.set({ kind: "unreachable", host: this.host });
        break;
      case "error":
        this.footer.set({ kind: "error", message: this.lastError ?? "configuration error" });
        break;
      case "idle":
        break;
    }
    this.syncTools();
  }

  /** Tools are visible to the model only while they can work. */
  syncTools(): void {
    if (this.disposed) {
      return;
    }
    this.safe(() => {
      const active = new Set(this.pi.getActiveTools());
      const usable =
        this.credential !== null &&
        this.phase !== "signed-out" &&
        this.phase !== "expired" &&
        this.phase !== "error";
      const want = { [TOOL_NAMES.chat]: usable, [TOOL_NAMES.search]: usable };
      let changed = false;
      for (const [name, on] of Object.entries(want)) {
        if (on && !active.has(name)) {
          active.add(name);
          changed = true;
        } else if (!on && active.has(name)) {
          active.delete(name);
          changed = true;
        }
      }
      if (changed) {
        this.pi.setActiveTools([...active]);
      }
    });
  }

  setModel(model: string | undefined): void {
    this.model = model;
    if (this.connection) {
      setModel(this.connection.clients, model);
    }
  }

  /** Appends to the size-capped log beside the config file. */
  log(event: string, detail: Record<string, unknown> = {}): void {
    let piSession: string | undefined;
    try {
      piSession = this.ctx?.sessionManager.getSessionId();
    } catch {
      // Stale ctx after session replacement
    }
    log(event, { pi_session: piSession, ...detail }, logPath(this.store.path));
  }

  /** Runs a pi API call that may throw once the session has been replaced. */
  safe(fn: () => void): void {
    if (this.disposed) {
      return;
    }
    try {
      fn();
    } catch {
      // Stale ctx after session replacement
    }
  }

  dispose(): void {
    this.disposed = true;
    this.generation += 1;
    this.clearReconnect();
    this.footer.dispose();
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get configFile(): string {
    return getConfigPath();
  }
}
