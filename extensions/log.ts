import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { getConfigPath } from "./config-file.js";

/** Kept beside the config file; one rotation, so it never grows past twice this. */
export const MAX_LOG_BYTES = 256 * 1024;

export const logPath = (configPath = getConfigPath()): string =>
  join(dirname(configPath), "pi-honcho.log");

/** One JSON line per event; always on, size-capped, and never throws into the caller. */
export const log = (
  event: string,
  detail: Record<string, unknown> = {},
  path = logPath(),
): void => {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    try {
      if (statSync(path).size > MAX_LOG_BYTES) {
        renameSync(path, `${path}.1`);
      }
    } catch {
      // No log yet
    }
    appendFileSync(
      path,
      `${JSON.stringify({ at: new Date().toISOString(), event, ...detail })}\n`,
      {
        mode: 0o600,
      },
    );
  } catch {
    // Logging must never break a session
  }
};
