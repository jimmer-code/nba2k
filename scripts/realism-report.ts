/**
 * Build a deterministic, offline realism report.
 *
 * The report never calls a live provider. It uses the checked-in or explicitly
 * supplied payload, runs a small simulation sample, and writes the metrics so
 * rule changes can be compared before they reach a production save.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SimPlayer, SimTeam } from "../src/domain/sim/game";
import type { LeagueState } from "../src/domain/sim/season";

type PerGame = { ppg?: number; mpg?: number; g?: number };
type PayloadPlayer = { name: string; age: number; position: string; meta?: Record<string, unknown>; perGame?: PerGame };

const root = path.resolve(process.env.NBA2K_ROOT ?? process.cwd());
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "nba2k-realism-report-"));
process.env.NBA2K_DB_PATH ??= path.join(temp, "report.db");
process.env.NBA2K_MIGRATIONS_PATH ??= path.join(root, "drizzle");
process.env.NBA2K_REAL_PAYLOAD_DIR ??= path.join(root, "src", "data", "real");

const sampleGames = Number(process.env.NBA2K_REALISM_SAMPLE_GAMES ?? 120);
const seed = Number(process.env.NBA2K_REALISM_SEED ?? 20261023);
const strict = process.argv.includes("--strict");

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function mean(values: number[]): number | null {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function std(values: number[]): number | null {
  if (!values.length) return null;
  const avg = mean(values)!;
  return Math.sqrt(mean(values.map((value) => (value - avg) ** 2))!);
}

function correlation(left: number[], right: number[]): number | null {
  if (left.length !== right.length || left.length < 2) return null;
  const leftMean = mean(left)!;
  const rightMean = mean(right)!;
  const numerator = left.reduce((sum, value, index) => sum + (value - leftMean) * (right[index] - rightMean), 0);
  const leftScale = Math.sqrt(left.reduce((sum, value) => sum + (value - leftMean) ** 2, 0));
  const rightScale = Math.sqrt(right.reduce((sum, value) => sum + (value - rightMean) ** 2, 0));
  return leftScale && rightScale ? numerator / (leftScale * rightScale) : null;
}

function toSimTeam(state: LeagueState, teamId: string): SimTeam {
  const team = state.teams.find((item) => item.id === teamId);
  if (!team) throw new Error(`球队不存在: ${teamId}`);
  return {
    id: team.id,
    name: team.abbr,
    players: state.players
      .filter((player) => player.teamId === teamId && (player.status === "ACTIVE" || player.status === "INJURED"))
      .map((player) => ({
        id: player.id,
        name: player.name,
        position: player.position as SimPlayer["position"],
        ratings: {
          overall: player.ratings.overall,
          inside: player.ratings.inside,
          finishing: player.ratings.finishing,
          threePoint: player.ratings.threePoint,
          freeThrow: player.ratings.freeThrow,
          playmaking: player.ratings.playmaking,
          rebounding: player.ratings.rebounding,
          perimeterD: player.ratings.perimeterD,
          interiorD: player.ratings.interiorD,
        },
        usageTendency: player.ratings.usageTendency,
        role: player.role,
        injury: player.injury && player.injury.weeksRemaining > 0 ? player.injury : null,
        stamina: player.stamina,
      })),
  };
}

void (async () => {
const { loadRealPayload } = await import("../src/data/real");
const service = await import("../src/core");
const { createSave, deleteSave, loadLeagueState } = service;
const { simulateGame } = await import("../src/domain/sim/game");
const { applyDevelopment } = await import("../src/domain/sim/season");
const { playerValue } = await import("../src/domain/trade");
const { generateDraftClass } = await import("../src/domain/draft");

const payload = loadRealPayload();
if (!payload) throw new Error("没有找到真实 NBA payload");

const provenanceRecords = [...payload.teams, ...payload.players];
const missingProvenance = provenanceRecords.filter((record) => {
  const meta = record.meta;
  return !meta?.provider || !meta?.sourceUrl || !meta?.retrievedAt || !meta?.season || !meta?.licenseNote;
}).length;

const sourcePlayers = (payload.players as unknown as PayloadPlayer[]).filter((player) => typeof player.perGame?.ppg === "number");
const sourcePpg = sourcePlayers.map((player) => player.perGame!.ppg!);
const sourceTop5 = [...sourcePpg].sort((a, b) => b - a).slice(0, 5);
const provider = String(payload.teams[0]?.meta?.provider ?? "UNKNOWN");
const season = Number(payload.teams[0]?.meta?.season ?? 0);

const created = await createSave({ name: "realism-report", teamId: payload.teams[0]?.abbr, seed, season: season || 2027 });
const state = loadLeagueState(created.saveId);
const stateByName = new Map(state.players.map((player) => [player.name, player]));
const ratingMatches = sourcePlayers
  .map((player) => ({ sourcePpg: player.perGame!.ppg!, overall: stateByName.get(player.name)?.ratings.overall }))
  .filter((match): match is { sourcePpg: number; overall: number } => match.overall != null);
const ratingPpgCorrelation = correlation(ratingMatches.map((match) => match.sourcePpg), ratingMatches.map((match) => match.overall));
const userTeamId = created.teamId.split(":").slice(1).join(":");
const tradeCandidate = state.players
  .filter((player) => player.teamId === userTeamId && player.status === "ACTIVE" && !player.contract.noTrade)
  .sort((a, b) => b.ratings.overall - a.ratings.overall)[0];
const tradeMetrics = {
  candidate: tradeCandidate?.name ?? null,
  outgoingMarketValue: tradeCandidate ? round(playerValue(tradeCandidate as never, season || 2027).value) : null,
  offers: 0,
  legalOffers: 0,
  acceptedOffers: 0,
  negotiations: 0,
  negotiationsWithinRoundCap: true,
  negotiationStatuses: {} as Record<string, number>,
  averageUserNetValue: null as number | null,
  maxUserPremiumRatio: null as number | null,
  samples: [] as { teamId: string; userNetValue: number; gives: string[] }[],
};
if (tradeCandidate) {
  const outbound = [{ kind: "PLAYER" as const, id: tradeCandidate.id }];
  const result = service.requestTradeOffers(created.saveId, outbound);
  tradeMetrics.offers = result.offers.length;
  const negotiations = service.listTradeNegotiations(created.saveId);
  tradeMetrics.negotiations = negotiations.length;
  tradeMetrics.negotiationsWithinRoundCap = negotiations.every((n) => n.round >= 1 && n.round <= n.maxRounds && n.maxRounds === 3);
  for (const negotiation of negotiations) {
    tradeMetrics.negotiationStatuses[negotiation.status] = (tradeMetrics.negotiationStatuses[negotiation.status] ?? 0) + 1;
  }
  const nets: number[] = [];
  for (const offer of result.offers) {
    const parties = [
      { teamId: userTeamId, gives: outbound, receives: offer.gives },
      { teamId: offer.teamId, gives: offer.gives, receives: outbound },
    ];
    const validation = service.validateTradeOnServer(created.saveId, parties);
    if (validation.legal) tradeMetrics.legalOffers++;
    if (offer.verdict.accept) tradeMetrics.acceptedOffers++;
    nets.push(offer.userNetValue);
    tradeMetrics.samples.push({ teamId: offer.teamId, userNetValue: offer.userNetValue, gives: offer.gives.map((asset) => asset.id) });
  }
  tradeMetrics.averageUserNetValue = nets.length ? round(mean(nets) ?? 0) : null;
  if (tradeMetrics.outgoingMarketValue && nets.length) {
    tradeMetrics.maxUserPremiumRatio = round(Math.max(...nets) / tradeMetrics.outgoingMarketValue, 3);
  }
}
const draftClassCount = Number(process.env.NBA2K_DRAFT_CLASS_SAMPLES ?? 1000);
const draftClasses = Array.from({ length: draftClassCount }, (_, index) => generateDraftClass(seed + index * 3571, (season || 2027) + index));
const draftTopFive = draftClasses.map((draftClass) => mean([...draftClass].sort((a, b) => b.ratings.overall - a.ratings.overall).slice(0, 5).map((prospect) => prospect.ratings.overall)) ?? 0);
const draftGenerational = draftClasses.filter((draftClass) => draftClass.some((prospect) => prospect.qualityTier === "GENERATIONAL")).length / draftClassCount;
const draftProspects = draftClasses.flat();
const draftPositionCounts = new Map<string, number>();
for (const prospect of draftProspects) draftPositionCounts.set(prospect.position, (draftPositionCounts.get(prospect.position) ?? 0) + 1);
let topTenMisses = 0, topTenReached = 0, peak85 = 0, peak90 = 0, lateBreakthroughs = 0;
const rankBands = [{ start: 0, end: 3 }, { start: 3, end: 10 }, { start: 10, end: 30 }, { start: 30, end: 60 }]
  .map((band) => ({ ...band, players: 0, peak75: 0, peak85: 0, peak90: 0 }));
for (let sample = 0; sample < draftClasses.length; sample++) {
  const classSeason = (season || 2027) + sample;
  const original = draftClasses[sample];
  const order = original.map((p, index) => ({ index, score: p.ratings.overall, projection: p.ratings.potential! }))
    .sort((a, b) => b.score - a.score);
  const career: LeagueState = {
    saveId: "draft-calibration", seed: seed + sample * 3571, season: classSeason, phase: "OFFSEASON", currentDate: `${classSeason - 1}-06-25`,
    teams: [], games: [], playoffs: null,
    players: original.map((p, index) => ({
      id: `pros-${classSeason}-${index + 1}`, name: p.name, position: p.position, teamId: null, lastTeamId: null,
      age: p.age, yearsPro: 0, tenure: 0, ratings: { ...p.ratings }, status: "ACTIVE", role: "BENCH", satisfaction: 70,
      injury: null, stamina: 1, lastGameDate: null,
      development: { trajectory: "GROWING", growthLeft: p.ratings.potential! - p.ratings.overall, lastDelta: 0, ...p.development },
      contract: { type: "ROOKIE", years: [], birdRights: false, noTrade: false, option: null, signedSeason: classSeason },
      seasonStats: [{ g: 82, mp: 82 * 24, pts: 0, reb: 0, ast: 0, stl: 0, blk: 0, tov: 0, fgm: 0, fga: 0, tpm: 0, tpa: 0, ftm: 0, fta: 0 }],
    })),
  };
  const peaks = original.map((p) => p.ratings.overall);
  const yearFour = [...peaks];
  for (let year = 0; year < 15; year++) {
    career.season = classSeason + year;
    applyDevelopment(career);
    career.players.forEach((p, index) => {
      peaks[index] = Math.max(peaks[index], p.ratings.overall);
      if (year === 3) yearFour[index] = peaks[index];
    });
  }
  topTenMisses += order.slice(0, 10).filter((p) => peaks[p.index] < p.projection - 8).length;
  topTenReached += order.slice(0, 10).filter((p) => peaks[p.index] >= p.projection - 2).length;
  peak85 += peaks.filter((score) => score >= 85).length;
  peak90 += peaks.filter((score) => score >= 90).length;
  lateBreakthroughs += peaks.filter((score, index) => yearFour[index] < 75 && score >= 80).length;
  for (const band of rankBands) {
    const group = order.slice(band.start, band.end);
    band.players += group.length;
    band.peak75 += group.filter((p) => peaks[p.index] >= 75).length;
    band.peak85 += group.filter((p) => peaks[p.index] >= 85).length;
    band.peak90 += group.filter((p) => peaks[p.index] >= 90).length;
  }
}
const draftMetrics = {
  classSamples: draftClassCount,
  generationalClassRate: round(draftGenerational, 3),
  topFiveOverallMean: round(mean(draftTopFive) ?? 0),
  prospectAgeMean: round(mean(draftProspects.map((prospect) => prospect.age)) ?? 0),
  positionShare: Object.fromEntries([...draftPositionCounts.entries()].map(([position, count]) => [position, round(count / draftProspects.length, 3)])),
  careerScenario: "15 offseasons, 82 games and 24 mpg per prospect; no injuries or roster attrition; game-balance checks, not historical outcome estimates",
  topTenMissProjectionByEightRate: round(topTenMisses / (draftClassCount * 10), 3),
  topTenReachProjectionWithinTwoRate: round(topTenReached / (draftClassCount * 10), 3),
  peak85PerClass: round(peak85 / draftClassCount, 3),
  peak90PerClass: round(peak90 / draftClassCount, 3),
  lateBreakthroughsPerClass: round(lateBreakthroughs / draftClassCount, 3),
  initialAbilityRankBands: rankBands.map((band) => ({ ranks: `${band.start + 1}-${band.end}`,
    peak75Rate: round(band.peak75 / band.players, 3), peak85Rate: round(band.peak85 / band.players, 3), peak90Rate: round(band.peak90 / band.players, 3) })),
};
const scoreValues: number[] = [];
const teamScores = new Map<string, number[]>();
const playerPoints = new Map<string, { name: string; points: number; games: number }>();

for (let i = 0; i < sampleGames; i++) {
  const home = state.teams[i % state.teams.length];
  const away = state.teams[(i * 7 + 13) % state.teams.length];
  if (!home || !away || home.id === away.id) continue;
  const result = simulateGame(toSimTeam(state, home.id), toSimTeam(state, away.id), { seed: seed + i * 7919, salt: "realism-report" });
  scoreValues.push(result.homeScore, result.awayScore);
  for (const [teamId, score] of [[home.id, result.homeScore], [away.id, result.awayScore]] as [string, number][]) {
    const values = teamScores.get(teamId) ?? [];
    values.push(score);
    teamScores.set(teamId, values);
  }
  for (const line of [...result.box.home, ...result.box.away]) {
    const current = playerPoints.get(line.playerId) ?? { name: line.name, points: 0, games: 0 };
    current.points += line.pts;
    current.games += 1;
    playerPoints.set(line.playerId, current);
  }
}

const simulatedPpg = [...playerPoints.values()]
  .filter((line) => line.games >= 3)
  .map((line) => ({ ...line, ppg: line.points / line.games }))
  .sort((a, b) => b.ppg - a.ppg);
const simTop5 = simulatedPpg.slice(0, 5).map((line) => line.ppg);
const teamAverageScores = [...teamScores.values()].map((scores) => mean(scores)!).filter((value) => value != null);
const reference = {
  // These are the frozen values used by docs/simulation-calibration.md. They
  // are comparison anchors, not live network data.
  leagueTeamPpg: Number(process.env.NBA2K_REFERENCE_TEAM_PPG ?? 115.8),
  topFivePpg: Number(process.env.NBA2K_REFERENCE_TOP5_PPG ?? 30.1),
};
const metrics = {
  sourcePlayersWithPerGame: sourcePlayers.length,
  sourcePpgMean: round(mean(sourcePpg) ?? 0),
  sourceTopFivePpg: round(mean(sourceTop5) ?? 0),
  simulatedGames: scoreValues.length / 2,
  simulatedTeamPpg: round(mean(scoreValues) ?? 0),
  simulatedTopFivePpg: round(mean(simTop5) ?? 0),
  simulatedTeamScoreStd: round(std(teamAverageScores) ?? 0),
  ratingOverallMean: round(mean(state.players.map((player) => player.ratings.overall)) ?? 0),
  ratingOverallStd: round(std(state.players.map((player) => player.ratings.overall)) ?? 0),
  ratingMatches: ratingMatches.length,
  ratingPpgCorrelation: ratingPpgCorrelation == null ? null : round(ratingPpgCorrelation, 3),
};
const checks = {
  provenanceComplete: missingProvenance === 0,
  thirtyTeams: payload.teams.length === 30,
  simulatedScoreNearReference: Math.abs(metrics.simulatedTeamPpg - reference.leagueTeamPpg) <= 6,
  simulatedTopScorerNearReference: Math.abs(metrics.simulatedTopFivePpg - reference.topFivePpg) <= 8,
  ratingTracksScoring: metrics.ratingPpgCorrelation == null || metrics.ratingPpgCorrelation >= 0.45,
  tradeFinderOffersLegal: tradeMetrics.offers === 0 || tradeMetrics.legalOffers === tradeMetrics.offers,
  tradeFinderPremiumBounded: tradeMetrics.maxUserPremiumRatio == null || tradeMetrics.maxUserPremiumRatio <= 0.45,
  tradeNegotiationsBounded: tradeMetrics.negotiationsWithinRoundCap && tradeMetrics.negotiations === tradeMetrics.offers,
  rareEliteProspectClasses: draftMetrics.generationalClassRate >= 0.08 && draftMetrics.generationalClassRate <= 0.28,
  draftMissesRemainPossible: draftMetrics.topTenMissProjectionByEightRate >= 0.12 && draftMetrics.topTenMissProjectionByEightRate <= 0.65,
  draftProjectionNotGuaranteed: draftMetrics.topTenReachProjectionWithinTwoRate >= 0.3 && draftMetrics.topTenReachProjectionWithinTwoRate < 0.8,
  draftStarCareersRemainPossible: draftMetrics.peak85PerClass >= 1.5 && draftMetrics.peak85PerClass <= 6,
  draftEliteCareersScarce: draftMetrics.peak90PerClass >= 0.2 && draftMetrics.peak90PerClass <= 1.8,
  draftPositionMixBalanced: Object.values(draftMetrics.positionShare).every((share) => share >= 0.12 && share <= 0.28),
};

deleteSave(created.saveId);
const report = {
  generatedAt: new Date().toISOString(),
  seed,
  sampleGames: metrics.simulatedGames,
  data: {
    provider,
    season,
    sourceUrl: payload.teams[0]?.meta?.sourceUrl ?? null,
    retrievedAt: payload.teams[0]?.meta?.retrievedAt ?? null,
    licenseNote: payload.teams[0]?.meta?.licenseNote ?? null,
    contractMeta: payload.contractMeta ?? null,
    missingProvenance,
  },
  reference,
  metrics,
  tradeMetrics,
  draftMetrics,
  checks,
  status: Object.values(checks).every(Boolean) ? "PASS" : "WARN",
};
const out = path.resolve(process.env.NBA2K_REALISM_REPORT_PATH ?? path.join(root, "reports", "realism", "baseline.json"));
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ ...report, reportPath: out }, null, 2));
if (strict && report.status !== "PASS") process.exitCode = 1;
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
