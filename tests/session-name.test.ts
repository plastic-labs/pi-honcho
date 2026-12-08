import { describe, expect, it } from "vitest";
import { repoName, sessionNameFor, sessionScopes } from "../extensions/session-name.js";

describe("session naming", () => {
  it("names the Honcho session after pi's session id, sanitized", () => {
    expect(sessionNameFor("019A2B3C-dead.BEEF")).toBe("019a2b3c-dead-beef");
  });

  it("scopes a session by repository and short hostname; worktrees share the repo", () => {
    expect(repoName("/code/honcho", ".git")).toBe("honcho");
    // A linked worktree's common dir is the main checkout's .git
    expect(repoName("/code/worktrees/honcho-x", "/code/honcho/.git")).toBe("honcho");
    expect(repoName("/srv/hub/feature", "/srv/hub/honcho.git")).toBe("honcho");
    expect(repoName("/tmp/Scratch Dir", undefined)).toBe("Scratch Dir");
    expect(sessionScopes("/tmp/Scratch Dir", undefined, "Box.local")).toEqual([
      "scratch-dir",
      "box",
    ]);
    expect(sessionScopes("/code/box", ".git", "box")).toEqual(["box"]);
  });
});
