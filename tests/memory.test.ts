import type { Peer } from "@honcho-ai/sdk";
import { describe, expect, it } from "vitest";
import { fetchStartupMemory, formatSection } from "../extensions/memory.js";

describe("session-start memory", () => {
  it("is the directives plus the peer card, and the directives alone without one", () => {
    const withCard = formatSection(
      { peerCard: ["Name: Ada", "Prefers pnpm"] },
      { peer: "user", scopes: ["honcho", "box"] },
    );
    expect(withCard).toMatch(/^Honcho memory directives:\nYou have persistent memory via Honcho\./);
    expect(withCard).toContain("call honcho_chat");
    expect(withCard).toContain("scopes: `honcho`, `box`");
    expect(withCard.endsWith("Peer card for user:\n- Name: Ada\n- Prefers pnpm")).toBe(true);

    const without = formatSection({ peerCard: null }, { peer: "user", scopes: [] });
    expect(without).not.toContain("Peer card");
    expect(without).toContain("Pass `scope` to limit the answer to one scope's sessions");
  });

  it("reads only the peer card and reports a failed read as unavailable", async () => {
    const ok = { getCard: async () => [" Name: Ada ", ""] } as unknown as Peer;
    expect(await fetchStartupMemory({ userPeer: ok })).toEqual({ peerCard: ["Name: Ada"] });
    const failing = {
      getCard: async () => {
        throw new Error("500");
      },
    } as unknown as Peer;
    expect(await fetchStartupMemory({ userPeer: failing })).toEqual({ peerCard: null });
  });
});
