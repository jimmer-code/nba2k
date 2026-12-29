import { describe, expect, it } from "vitest";
import { aiDraftPick, generateDraftClass, generateScoutingReport } from "@/domain/draft";
import { applyDevelopment, type LeagueState } from "@/domain/sim/season";

function cohort(seed: number, tier: "STRONG" | "NORMAL" | "WEAK", mpg = 24): LeagueState {
  return {
    saveId: "cohort", seed, season: 2029, phase: "OFFSEASON", currentDate: "2029-06-25", teams: [], games: [], playoffs: null,
    players: generateDraftClass(seed, 2029, 60, { tier }).map((p, i) => ({
      id: `pros-2029-${i + 1}`, name: p.name, position: p.position, teamId: null, lastTeamId: null,
      age: p.age, yearsPro: 0, tenure: 0, ratings: { ...p.ratings }, status: "ACTIVE", role: "BENCH",
      satisfaction: 70, injury: null, stamina: 1, lastGameDate: null,
      development: { trajectory: "GROWING", growthLeft: p.ratings.potential! - p.ratings.overall, lastDelta: 0, ...p.development },
      contract: { type: "ROOKIE", years: [], birdRights: false, noTrade: false, option: null, signedSeason: 2029 },
      seasonStats: [{ g: 82, mp: 82 * mpg, pts: 0, reb: 0, ast: 0, stl: 0, blk: 0, tov: 0, fgm: 0, fga: 0, tpm: 0, tpa: 0, ftm: 0, fta: 0 }],
    })),
  };
}

function careerPeaks(state: LeagueState, years = 15): number[] {
  const peaks = state.players.map((p) => p.ratings.overall);
  for (let year = 0; year < years; year++) {
    state.season = 2029 + year;
    applyDevelopment(state);
    state.players.forEach((p, i) => { peaks[i] = Math.max(peaks[i], p.ratings.overall); });
  }
  return peaks;
}

describe("rookie realism", () => {
  it("does not guarantee elite prospects in strong classes and allows rare ones in weak classes", () => {
    const classes = (tier: "STRONG" | "WEAK") => Array.from({ length: 150 }, (_, i) => generateDraftClass(20261026 + i * 3571, 2029, 60, { tier }));
    const strong = classes("STRONG"), weak = classes("WEAK");
    expect(strong.some((c) => !c.some((p) => p.qualityTier === "GENERATIONAL"))).toBe(true);
    expect(weak.some((c) => c.some((p) => p.qualityTier === "GENERATIONAL"))).toBe(true);
    expect(strong.flat().filter((p) => p.ratings.potential! >= 94).length / strong.length).toBeLessThan(0.5);
    expect(strong.flat().reduce((sum, p) => sum + p.ratings.overall, 0))
      .toBeGreaterThan(weak.flat().reduce((sum, p) => sum + p.ratings.overall, 0));
  });

  it("has meaningful misses and scarce 90-rated careers even with ample playing time", () => {
    let topCount = 0, misses = 0, reached = 0, elite = 0, stars = 0;
    for (let sample = 0; sample < 150; sample++) {
      const state = cohort(20261026 + sample * 3571, "NORMAL");
      const top = state.players.map((p, i) => ({ i, overall: p.ratings.overall, projection: p.ratings.potential! }))
        .sort((a, b) => b.overall - a.overall).slice(0, 10);
      const peaks = careerPeaks(state);
      topCount += top.length;
      misses += top.filter((p) => peaks[p.i] < p.projection - 8).length;
      reached += top.filter((p) => peaks[p.i] >= p.projection - 2).length;
      elite += peaks.filter((score) => score >= 90).length;
      stars += peaks.filter((score) => score >= 85).length;
    }
    expect(misses / topCount).toBeGreaterThan(0.12);
    expect(reached / topCount).toBeLessThan(0.8);
    expect(reached / topCount).toBeGreaterThan(0.3);
    expect(stars / 150).toBeGreaterThan(1.5);
    expect(stars / 150).toBeLessThan(6);
    expect(elite / 150).toBeGreaterThan(0.2);
    expect(elite / 150).toBeLessThan(1.8);
  });

  it("keeps development hidden and independent from the visible scouting projection", () => {
    const state = cohort(81723, "NORMAL");
    const player = state.players[0];
    const altered = structuredClone(state);
    altered.players[0].ratings.potential = 99;
    altered.players[0].ratings.potentialHigh = 99;
    applyDevelopment(state);
    applyDevelopment(altered);
    expect(altered.players[0].ratings.overall).toBe(player.ratings.overall);
    expect(altered.players[0].development.profile).toEqual(player.development.profile);
    expect(JSON.stringify(generateScoutingReport(player.id, state.seed, player.ratings))).not.toContain("growthRate");
  });

  it("keeps existing abilities intact when adding a development profile to a legacy rookie", () => {
    const state = cohort(81724, "NORMAL");
    const before = structuredClone(state.players[0]);
    delete state.players[0].development.profile;
    const second = structuredClone(state);
    applyDevelopment(state);
    applyDevelopment(second);
    expect(state).toEqual(second);
    expect(state.players[0].name).toBe(before.name);
    expect(Math.abs(state.players[0].ratings.overall - before.ratings.overall)).toBeLessThanOrEqual(5);
    expect(state.players[0].development.profile).toBeDefined();
  });

  it("can develop a late bloomer after the first two professional seasons", () => {
    let laterGrowth = 0;
    for (let seed = 1; seed <= 100; seed++) {
      const state = cohort(seed, "NORMAL");
      const p = state.players[0];
      p.age = 24; p.yearsPro = 4;
      p.ratings.overall = 65;
      p.development.profile = { ceiling: 90, peakAge: 29, growthRate: 1.15, breakoutAge: 24 };
      applyDevelopment(state);
      if (p.development.lastDelta >= 3) laterGrowth++;
    }
    expect(laterGrowth).toBeGreaterThan(5);
  });

  it("develops different skills at different rates", () => {
    const state = cohort(81725, "NORMAL");
    const before = structuredClone(state.players);
    applyDevelopment(state);
    const skills = ["threePoint", "playmaking", "rebounding", "perimeterD", "interiorD"] as const;
    expect(state.players.some((p, i) => new Set(skills.map((skill) => p.ratings[skill] - before[i].ratings[skill])).size > 1)).toBe(true);
  });

  it("shows scouting uncertainty rather than treating the optimistic endpoint as expected potential", () => {
    const p = cohort(81726, "NORMAL").players[0];
    const report = generateScoutingReport(p.id, 81726, p.ratings);
    expect(report.expectedPeak).toBe(p.ratings.potential);
    expect(report.confidence).toBe(p.ratings.confidence);
    expect(report.floor).toBeLessThanOrEqual(report.expectedPeak!);
    expect(report.ceiling).toBeGreaterThanOrEqual(report.expectedPeak!);
    expect(report.note).toContain("不保证");
  });

  it("does not let AI prefer a huge optimistic endpoint over the central projection", () => {
    const state = cohort(81727, "NORMAL");
    const candidates = state.players.slice(0, 2).map((p, i) => ({
      ...p, id: `candidate-${i}`, draftYear: 2028, position: "PG", heightCm: 190, weightKg: 85,
      ratings: { ...p.ratings, overall: 70, potential: i === 0 ? 88 : 70, potentialHigh: i === 0 ? 90 : 99 },
      scouting: generateScoutingReport(p.id, state.seed, p.ratings),
    }));
    let selectedBetter = 0;
    for (let seed = 1; seed <= 100; seed++) {
      if (aiDraftPick(candidates, [], seed, "same-information")!.id === "candidate-0") selectedBetter++;
    }
    expect(selectedBetter).toBeGreaterThan(85);
  });

  it("does not expose private growth conditions through the roster API", async () => {
    const { createSave, getDraftBoard } = await import("@/server/engine");
    const { getDb } = await import("@/db");
    const { players, saves } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");
    const { GET } = await import("@/app/api/saves/[id]/roster/route");
    const { saveId } = await createSave({ name: "private development", seed: 81828 });
    getDb().update(saves).set({ season: 2029, phase: "DRAFT" }).where(eq(saves.id, saveId)).run();
    getDraftBoard(saveId);
    const raw = getDb().select().from(players).where(eq(players.id, `${saveId}:pros-2029-1`)).get()!;
    expect(raw.development.profile).toBeDefined();
    const response = await GET(new Request("http://localhost/roster?status=PROSPECT"), { params: Promise.resolve({ id: saveId }) });
    const body = await response.json();
    expect(body.players).toHaveLength(60);
    expect(JSON.stringify(body)).not.toContain("growthRate");
    expect(body.players[0].development.profile).toBeUndefined();
  });
});
