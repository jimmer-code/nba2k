import { beforeAll, describe, expect, it } from "vitest";
import { createSave } from "@/server/engine";
import { getDb } from "@/db";
import { players } from "@/db/schema";
import { eq } from "drizzle-orm";
import { evaluateOffer, type FaPlayer } from "@/domain/freeagency";
import { aiEvaluateTrade, generateTradeOffers, validateTrade, type TradePlayer, type TradeTeam } from "@/domain/trade";
import type { TradeParty, TradeProposal } from "@/domain/types";

let sample: TradePlayer;
beforeAll(async () => {
  const { saveId } = await createSave({ name: "反馈回归", seed: 456321 });
  sample = getDb().select().from(players).where(eq(players.saveId, saveId)).get()!;
});

function roster(teamId: string, score: number): TradePlayer[] {
  return Array.from({ length: 16 }, (_, index) => ({
    ...sample, id: `${teamId}-${index}`, name: `${teamId}球员${index}`, teamId,
    age: 23, position: ["PG", "SG", "SF", "PF", "C"][index % 5], status: "ACTIVE", role: "STARTER",
    ratings: { ...sample.ratings, overall: score, potential: score + 5 },
    contract: { type: "VETERAN", years: [{ season: 2027, salary: 3 }], option: null,
      noTrade: false, birdRights: true, signedSeason: 2025 },
  }));
}

describe("actionable legal counter-demands", () => {
  it("can include two consecutive firsts in a generated offer", () => {
    const user: TradeTeam = { id: "U", abbr: "U", players: roster("U", 90), aiRisk: 0.5, aiPhase: "PLAYOFF", picks: [] };
    user.players[0].role = "STAR";
    const ai: TradeTeam = { id: "A", abbr: "A", players: roster("A", 65), aiRisk: 0.5, aiPhase: "PLAYOFF",
      picks: [2028,2029].map((year) => ({ id: `pk-${year}`, year, round: 1, holderTeamId: "A",
        originalTeamId: "A", status: "OWNED", protection: null })) };
    const offers = generateTradeOffers("U", { players: [user.players[0]], picks: [] }, [user, ai], 2027, 42, 6,
      { phase: "DRAFT", date: "2027-06-20" });
    expect(offers).toHaveLength(1);
    expect(offers[0].gives.filter((a) => a.kind === "PICK").map((a) => a.id).sort()).toEqual(["pk-2028", "pk-2029"]);
  });

  it("allows consecutive firsts in a counter while enforcing the trading horizon", () => {
    const user: TradeTeam = { id: "U", abbr: "U", players: roster("U", 65), aiRisk: 0.5, aiPhase: "REBUILD",
      picks: [2028,2029,2030,2031,2033,2034,2035].map((year) => ({ id: `pk-${year}`, year, round: 1,
        holderTeamId: "U", originalTeamId: "U", status: "OWNED", protection: null })) };
    const ai: TradeTeam = { id: "A", abbr: "A", players: roster("A", 90), aiRisk: 0.5, aiPhase: "REBUILD", picks: [] };
    const parties: TradeParty[] = [
      { teamId: "U", gives: [{ kind: "PLAYER", id: "U-0" }], receives: [{ kind: "PLAYER", id: "A-0" }] },
      { teamId: "A", gives: [{ kind: "PLAYER", id: "A-0" }], receives: [{ kind: "PLAYER", id: "U-0" }] },
    ];
    const proposal: TradeProposal = { saveId: "fixture", parties };
    const now = { phase: "DRAFT", date: "2027-06-20" };
    const withPicks = (years: number[]): TradeProposal => ({ ...proposal, parties: parties.map((p) => {
      const picks = years.map((year) => ({ kind: "PICK" as const, id: `pk-${year}` }));
      return { ...p, gives: p.teamId === "U" ? [...p.gives, ...picks] : p.gives,
        receives: p.teamId === "A" ? [...p.receives, ...picks] : p.receives };
    }) });
    expect(validateTrade(withPicks([2028]), [user, ai], 2027, now).legal).toBe(true);
    expect(validateTrade(withPicks([2029]), [user, ai], 2027, now).legal).toBe(true);
    expect(validateTrade(withPicks([2028,2029,2030]), [user, ai], 2027, now).legal).toBe(true);
    expect(validateTrade(withPicks([2033]), [user, ai], 2027, now).legal).toBe(true);
    expect(validateTrade(withPicks([2035]), [user, ai], 2027, now).issues.map((i) => i.code)).toContain("PICK_WINDOW");
    const verdict = aiEvaluateTrade(parties[1], proposal, [user, ai], 2027, now);
    expect(verdict.accept).toBe(false);
    expect(verdict.demand!.requestedAssets.map((a) => a.id)).toEqual(["pk-2028", "pk-2029"]);
    expect(validateTrade(withPicks([2028,2029]), [user, ai], 2027, now).legal).toBe(true);
  });
});

describe("contract rejection explanations", () => {
  it("separates the minimum term from interest and does not invent a four-year requirement", () => {
    const team: TradeTeam = { id: "U", abbr: "U", players: roster("U", 65), aiRisk: 0.5, aiPhase: "REBUILD", picks: [] };
    const fa: FaPlayer = { ...sample, id: "fa", name: "目标球员", age: 26, position: "PG", status: "FREE_AGENT",
      askingSalary: 25, askingYears: 4 };
    const verdicts = [2,3,4].map((years) => evaluateOffer(fa, { years, avgSalary: 25 }, team, 42, "same-offer", 40));
    expect(verdicts.every((v) => !v.accept && v.minimumYears === 3 && v.requiredInterest === 62)).toBe(true);
    expect(verdicts[0].blockers.join(" ")).toContain("至少 3 年");
    expect(verdicts[1].blockers.join(" ")).toContain("仅延长合同不会提高意愿");
    expect(verdicts[0].interest).toBe(verdicts[2].interest);
  });

  it("accounts for the last-year team option in the same acceptance calculation", () => {
    const team: TradeTeam = { id: "U", abbr: "U", players: roster("U", 74), aiRisk: 0.5, aiPhase: "REBUILD", picks: [] };
    const fa: FaPlayer = { ...sample, id: "fa", name: "目标球员", age: 26, position: "PG", status: "FREE_AGENT",
      askingSalary: 25, askingYears: 4 };
    const guaranteed = evaluateOffer(fa, { years: 3, avgSalary: 25 }, team, 42, "same-offer", 20);
    const option = evaluateOffer(fa, { years: 3, avgSalary: 25, option: "TO" }, team, 42, "same-offer", 20);
    expect(guaranteed.interest - option.interest).toBe(6);
    expect(option.reasons.join(" ")).toContain("末年球队选项");
  });
});
