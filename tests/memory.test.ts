import type { Peer } from "@honcho-ai/sdk";
import { describe, expect, it } from "vitest";
import { fetchStartupMemory } from "../extensions/memory.js";

describe("session-start memory", () => {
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
