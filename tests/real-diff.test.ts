import { describe, expect, it } from "vitest";
import { diffRealPayload, evaluateRealPayloadGate } from "@/data/real-diff";
import { loadRealPayload } from "@/data/real";

describe("real payload update gate", () => {
  it("accepts the committed snapshot and produces an empty diff", () => {
    const payload = loadRealPayload()!;
    const diff = diffRealPayload(payload, payload);
    expect(diff.teams.added).toEqual([]);
    expect(diff.teams.removed).toEqual([]);
    expect(diff.players.changed).toEqual([]);
    expect(evaluateRealPayloadGate(payload, diff).valid).toBe(true);
  });

  it("reports roster, per-game and contract changes by stable external id", () => {
    const current = loadRealPayload()!;
    const candidate = JSON.parse(JSON.stringify(current));
    candidate.teams[0].name = `${candidate.teams[0].name} 更新`;
    candidate.players[0].age += 1;
    candidate.players[0].perGame = { ...(candidate.players[0].perGame ?? {}), ppg: 1.2 };
    candidate.players[0].contract = {
      type: "VETERAN",
      years: [{ season: 2027, salary: 1.2 }],
      birdRights: false,
      noTrade: false,
      option: null,
      signedSeason: 2026,
    };
    candidate.players.pop();

    const diff = diffRealPayload(current, candidate);
    expect(diff.teams.changed[0]).toMatchObject({ id: current.teams[0].externalId, fields: ["name"] });
    expect(diff.players.changed[0].id).toBe(current.players[0].externalId);
    expect(diff.players.perGameChanged).toContain(current.players[0].externalId);
    expect(diff.players.contractChanged).toContain(current.players[0].externalId);
    expect(diff.players.removed).toContain(current.players.at(-1)!.externalId);
    expect(evaluateRealPayloadGate(candidate, diff).valid).toBe(true);
  });

  it("rejects a candidate that removes a team", () => {
    const current = loadRealPayload()!;
    const candidate = JSON.parse(JSON.stringify(current));
    candidate.teams.pop();
    const diff = diffRealPayload(current, candidate);
    const gate = evaluateRealPayloadGate(candidate, diff);
    expect(gate.valid).toBe(false);
    expect(gate.checks.find((check) => check.name === "no-team-removal")?.ok).toBe(false);
  });
});

