import { describe, expect, it } from "vitest";
import { classifyTeamProfile } from "@/domain/aiGm";
import { tradeStrategyFor, type TradeTeam } from "@/domain/trade";

describe("AI GM team direction", () => {
  it("uses league-relative strength instead of labeling every high-rated team a contender", () => {
    const contender = classifyTeamProfile({
      avgOverall: 82, avgAge: 27, wins: 0, gamesPlayed: 0, picksOwned: 1,
      rank: 2, leagueSize: 30, top1Overall: 89, top3Overall: 87, top8Overall: 81,
    });
    const playoff = classifyTeamProfile({
      avgOverall: 80, avgAge: 26, wins: 0, gamesPlayed: 0, picksOwned: 2,
      rank: 12, leagueSize: 30, top1Overall: 88, top3Overall: 84, top8Overall: 79,
    });
    const rebuild = classifyTeamProfile({
      avgOverall: 78, avgAge: 24, wins: 0, gamesPlayed: 0, picksOwned: 5,
      rank: 26, leagueSize: 30, top1Overall: 82, top3Overall: 80, top8Overall: 76, youngCore: 5,
    });
    expect(contender.phase).toBe("CONTENDER");
    expect(playoff.phase).toBe("PLAYOFF");
    expect(rebuild.phase).toBe("REBUILD");
    expect(new Set([contender.phase, playoff.phase, rebuild.phase]).size).toBe(3);
  });
});

describe("AI GM trade posture", () => {
  const team = (aiPhase: TradeTeam["aiPhase"]): TradeTeam => ({
    id: aiPhase,
    abbr: aiPhase,
    players: [],
    picks: [],
    aiPhase,
    aiRisk: 0.5,
  });

  it("changes what each phase values", () => {
    const contender = tradeStrategyFor(team("CONTENDER"));
    const rebuild = tradeStrategyFor(team("REBUILD"));
    expect(contender.posture).toBe("WIN_NOW");
    expect(rebuild.posture).toBe("ASSET_ACCUMULATION");
    expect(contender.pickMultiplier).toBeLessThan(1);
    expect(rebuild.pickMultiplier).toBeGreaterThan(1);
    expect(contender.description).toContain("即战力");
    expect(rebuild.description).toContain("首轮");
  });
});
