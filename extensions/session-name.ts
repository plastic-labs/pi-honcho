import { hostname } from "node:os";
import { basename, dirname, resolve } from "node:path";

export const sanitizeSessionPart = (value: string): string =>
  value.toLowerCase().replace(/[^a-z0-9_-]/g, "-");

/** One Honcho session per pi session, named by pi's session id. */
export const sessionNameFor = (piSessionId: string): string => sanitizeSessionPart(piSessionId);

/**
 * Repository name from `git rev-parse --git-common-dir`, so linked worktrees share it; the
 * directory name when `cwd` is not in a git repository.
 */
export const repoName = (cwd: string, commonDir: string | undefined): string => {
  if (!commonDir) {
    return basename(resolve(cwd));
  }
  const dir = resolve(cwd, commonDir);
  return basename(dir) === ".git" ? basename(dirname(dir)) : basename(dir).replace(/\.git$/, "");
};

/** The scopes a new session joins: its repository and this machine's short hostname. */
export const sessionScopes = (
  cwd: string,
  commonDir: string | undefined,
  host = hostname(),
): string[] => {
  const scopes = [repoName(cwd, commonDir), host.split(".")[0] ?? ""]
    .map(sanitizeSessionPart)
    .filter((scope) => /[a-z0-9]/.test(scope));
  return [...new Set(scopes)];
};
