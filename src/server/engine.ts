// Server-side engine: DB orchestration for saves, simulation advancement,
// trades, draft, free agency, God Mode and the audit log.
//
// Rules:
//  - every mutation runs inside a better-sqlite3 transaction
//  - every mutation writes an event row (audit log), God Mode ops flagged
//  - randomness is derived from (save.seed, salt) — never Math.random
//  - client requests never write the DB directly; only these functions

import { and, desc, eq, sql } from "drizzle-orm";
import { getDb } from "@/db";
import {
  saves,
  teams as teamsT,
  players as playersT,
  draftPicks as picksT,
  games as gamesT,
  events as eventsT,
  faOffers as faOffersT,
  dataSources as dataSourcesT,
  awards as awardsT,
  godSnapshots as godSnapshotsT,
  chatMessages as chatMessagesT,
  type SaveRow,
} from "@/db/schema";
import { generateDemoLeague, DEMO_PROVIDER, DEMO_LICENSE, demoSource } from "@/data/demo";
import { loadRealPayload } from "@/data/real";
import { importData } from "./import";
import { RATING_VERSION } from "@/domain/ratings";
import { createSchedule, advanceDay, applyDevelopment, applyMonthlyMorale, forecastMinutes, isoAddDays, type LeagueState, type LeaguePlayer, type LeagueTeam, type LeagueGame } from "@/domain/sim/season";
import { afterGmDay, beforePlayoffs, goals, newCareer, tacticsText, validTactics, type GmCareer } from "@/domain/gm";
import { activeScheme, schemeBonus, schemes, type LoadMode } from "@/domain/coaching";
import { clutchRecap, leagueNews, seasonReview } from "@/domain/gmSeason";
import { applyChoice, careerFor, careerView, recordAwards, saveCareer } from "./mygm";
import { CBA, CBA_VERSION, capSnapshot, round2, maxContractValue, contractEndSeason, salaryForSeason, seasonMoney } from "@/domain/salary";
import { validateTrade, generateTradeOffers, TRADE_RULES_VERSION, aiEvaluateTrade, needPremium, playerValue, type TradeTeam, type TradePlayer, type TradePick, type OfferAssetRef } from "@/domain/trade";
import { computeChemistry, CHEMISTRY_VERSION } from "@/domain/chemistry";
import { runLottery, aiDraftPick, prospectRookieContract, generateScoutingReport, registerProspectRatings, clearProspectCache, generateDraftClass, resolveDraftClassProfile, type DraftProspect } from "@/domain/draft";
import { draftPackages } from "@/domain/draftNight";
import { finishFranchiseSeason, nominate, type Franchise } from "@/domain/franchise";
import { hashSeed, rngFor } from "@/domain/rng";
import { type SigningMechanism, availableExceptions, canAfford, evaluateOffer, aiCompetitionLevel, suggestedContract, askingSalaryFor, isRestrictedFa, extensionTerms } from "@/domain/freeagency";
import { classifyTeamPhase, classifyTeamProfile } from "@/domain/aiGm";
import type { DraftClassOverride, GmTactics, PlayerRatings, SeasonPhase, TradeParty, DevelopmentState } from "@/domain/types";

export type { GmTactics } from "@/domain/types";

const now = () => new Date().toISOString();
const uuid = () => globalThis.crypto.randomUUID();
const stripId = (id: string) => (id.includes(":") ? id.split(":").slice(1).join(":") : id);

// ---------------------------------------------------------------------------
// Save lifecycle
// ---------------------------------------------------------------------------

export async function createSave(input: { name: string; teamId?: string; seed?: number; season?: number }): Promise<{ saveId: string; teamId: string }> {
  const db = getDb();
  const seed = input.seed ?? Math.floor(Math.random() * 2 ** 31);
  const season = input.season ?? 2027; // 2026-27 season
  const saveId = uuid();
  const real = loadRealPayload();

  // Default path: build the league straight from the committed real NBA
  // payload (30 real teams, real rosters/stats/contracts) so every new save
  // is a real league from the first screen — no demo detour.
  if (real && real.teams.length > 0 && real.players.length > 0) {
    const userTeamId = `${saveId}:${input.teamId ?? real.teams[0].externalId}`;

    db.insert(saves)
      .values({
        id: saveId,
        name: input.name || "新存档",
        season,
        phase: "REGULAR_SEASON",
        currentDate: `${season - 1}-10-21`,
        seed,
        godMode: false,
        ruleVersion: CBA_VERSION,
        ratingVersion: RATING_VERSION,
        dataProvider: String(real.players[0]?.meta.provider ?? "UNKNOWN"),
        dataStatus: "IMPORTED",
        phaseState: { userTeamId, injuriesDisabled: true },
        createdAt: now(),
        updatedAt: now(),
      })
      .run();

    try {
      await importData(saveId, real);
    } catch (e) {
      // Roll the stub save back so a failed import never leaves an empty husk.
      try {
        deleteSave(saveId);
      } catch {
        /* already gone */
      }
      throw e;
    }

    classifyTeamPhases(saveId);
    seedDevelopmentEstimates(saveId, seed);

    logEvent(
      saveId,
      "SYSTEM",
      `创建存档「${input.name}」（赛季 ${season - 1}-${String(season).slice(2)}，内置真实 NBA 数据：${real.teams.length} 队 / ${real.players.length} 名球员，种子 ${seed}）`,
      { seed, season, dataStatus: "IMPORTED", teams: real.teams.length, players: real.players.length },
    );
    return { saveId, teamId: userTeamId };
  }

  // Fallback when the payload asset is missing: legacy fictional demo league.
  return db.transaction((tx) => {
    const demo = generateDemoLeague(seed, season);
    const userTeamId = input.teamId ? `${saveId}:${input.teamId}` : `${saveId}:${demo.teams[0].id}`;

    tx.insert(saves)
      .values({
        id: saveId,
        name: input.name || "新存档",
        season,
        phase: "REGULAR_SEASON",
        currentDate: `${season - 1}-10-21`,
        seed,
        godMode: false,
        ruleVersion: CBA_VERSION,
        ratingVersion: RATING_VERSION,
        dataProvider: DEMO_PROVIDER,
        dataStatus: "DEMO",
        phaseState: { userTeamId, injuriesDisabled: true },
        createdAt: now(),
        updatedAt: now(),
      })
      .run();

    for (const t of demo.teams) {
      tx.insert(teamsT)
        .values({
          id: `${saveId}:${t.id}`,
          saveId,
          abbr: t.abbr,
          city: t.city,
          name: t.name,
          conference: t.conference,
          division: t.division,
          colorPrimary: t.colorPrimary,
          wins: 0,
          losses: 0,
          aiPhase: "BUBBLE",
          aiRisk: 0.5,
          source: demoSource(),
        })
        .run();
    }

    for (const p of demo.players) {
      tx.insert(playersT)
        .values({
          id: `${saveId}:${p.id}`,
          saveId,
          name: p.name,
          teamId: p.teamId ? `${saveId}:${p.teamId}` : null,
          position: p.position,
          secondPosition: p.secondPosition,
          age: p.age,
          heightCm: p.heightCm,
          weightKg: p.weightKg,
          draftYear: p.draftYear,
          draftRound: p.draftRound,
          draftPick: p.draftPick,
          yearsPro: p.yearsPro,
          ratings: p.ratings,
          seasonStats: p.seasonStats,
          careerStats: p.status === "ACTIVE" && p.yearsPro > 0 ? [p.seasonStats[0]] : [],
          contract: p.contract,
          status: p.status,
          role: p.role,
          satisfaction: p.satisfaction,
          injury: null,
          development: { trajectory: p.age <= 23 ? "GROWING" : p.age >= 32 ? "DECLINING" : "STABLE", growthLeft: Math.max(0, (p.ratings.potential ?? p.ratings.overall) - p.ratings.overall), lastDelta: 0 },
          tenure: p.yearsPro > 0 ? Math.max(1, Math.min(6, p.yearsPro)) : 0,
          stamina: 1,
          lastGameDate: null,
          source: demoSource(),
        })
        .run();
    }

    // Draft picks: next 7 years, both rounds, randomly shuffled ownership swaps
    // (some picks already traded at save start for flavor).
    for (let year = season; year < season + 7; year++) {
      for (const t of demo.teams) {
        for (const round of [1, 2]) {
          tx.insert(picksT)
            .values({
              id: `${saveId}:pk-${year}-${round}-${t.abbr}`,
              saveId,
              year,
              round,
              originalTeamId: `${saveId}:${t.id}`,
              holderTeamId: `${saveId}:${t.id}`,
              status: year === season ? "OWNED" : "OWNED",
              protection: round === 1 && hashSeed(`prot:${saveId}:${year}:${t.abbr}`) % 10 === 0 ? { type: "LOTTERY_TOP_X", x: 3, yearShift: 1 } : null,
              resolved: null,
            })
            .run();
        }
      }
    }

    // Schedule for the current season
    const state = loadLeagueState(saveId, { includeGames: false });
    const schedule = createSchedule(state);
    for (const g of schedule) {
      tx.insert(gamesT)
        .values({
          id: `${saveId}:${g.id}`,
          saveId,
          date: g.date,
          season: g.season,
          type: g.type,
          round: null,
          seriesId: null,
          gameNo: null,
          homeTeamId: `${saveId}:${g.homeTeamId}`,
          awayTeamId: `${saveId}:${g.awayTeamId}`,
          homeScore: null,
          awayScore: null,
          status: "SCHEDULED",
          box: null,
        })
        .run();
    }

    // Team AI phases from roster quality
    for (const t of demo.teams) {
      const roster = demo.players.filter((p) => p.teamId === t.id && p.status === "ACTIVE");
      const avgOverall = roster.reduce((a, p) => a + p.ratings.overall, 0) / Math.max(1, roster.length);
      const avgAge = roster.reduce((a, p) => a + p.age, 0) / Math.max(1, roster.length);
      const picksOwned = 2;
      const prof = classifyTeamPhase(avgOverall, avgAge, 0, 0, picksOwned);
      tx.update(teamsT).set({ aiPhase: prof.phase, aiRisk: prof.risk }).where(eq(teamsT.id, `${saveId}:${t.id}`)).run();
    }

    tx.insert(dataSourcesT)
      .values({
        id: uuid(),
        saveId,
        provider: DEMO_PROVIDER,
        sourceUrl: null,
        retrievedAt: now(),
        season,
        licenseNote: DEMO_LICENSE,
        status: "DEMO",
        scope: "LEAGUE",
        records: demo.players.length,
      })
      .run();

    tx.insert(eventsT)
      .values({
        id: uuid(),
        saveId,
        at: now(),
        category: "SYSTEM",
        godMode: false,
        actor: "SYSTEM",
        message: `创建存档「${input.name}」（赛季 ${season - 1}-${String(season).slice(2)}，数据源：DEMO/演示数据，种子 ${seed}）`,
        payload: { seed, season, dataStatus: "DEMO" },
      })
      .run();

    return { saveId, teamId: userTeamId };
  });
}

/** Classify each team's competitive window from league-relative strength. */
export function refreshAiPhases(saveId: string) {
  const db = getDb();
  const teams = db.select().from(teamsT).where(eq(teamsT.saveId, saveId)).all();
  const players = db.select().from(playersT).where(eq(playersT.saveId, saveId)).all();
  const save = getSave(saveId);
  const season = save?.season ?? 2027;
  const regularRecords = regularSeasonRecords(saveId, season);
  const metrics = teams.map((t) => {
    const record = regularRecords.get(t.id) ?? { wins: t.wins, losses: t.losses };
    const team = { ...t, wins: record.wins, losses: record.losses };
    const roster = players.filter((p) => p.teamId === t.id);
    // Use a core rather than the whole roster. Deep bench and replacement
    // players should not make a lottery team look like a contender.
    const rated = roster.filter((p) => p.ratings.confidence > 0);
    const pool = (rated.length >= 5 ? rated : roster)
      .slice()
      .sort((a, b) => b.ratings.overall - a.ratings.overall)
      .slice(0, 8);
    const avgOverall = pool.reduce((a, p) => a + p.ratings.overall, 0) / Math.max(1, pool.length);
    const top3 = pool.slice(0, 3);
    const avgAge = pool.reduce((a, p) => a + p.age, 0) / Math.max(1, pool.length);
    const firsts = db.select().from(picksT).where(and(eq(picksT.saveId, saveId), eq(picksT.holderTeamId, t.id))).all()
      .filter((p) => p.status === "OWNED" && p.year > season && p.round === 1);
    const strength = avgOverall * 0.72 + top3.reduce((a, p) => a + p.ratings.overall, 0) / Math.max(1, top3.length) * 0.28;
    return {
      team,
      avgOverall,
      avgAge,
      top1Overall: top3[0]?.ratings.overall ?? avgOverall,
      top3Overall: top3.reduce((a, p) => a + p.ratings.overall, 0) / Math.max(1, top3.length),
      strength,
      picksOwned: firsts.length,
      starCount: pool.filter((p) => p.ratings.overall >= 84).length,
      youngCore: pool.filter((p) => p.age <= 24 && p.ratings.overall >= 72).length,
    };
  }).sort((a, b) => b.strength - a.strength || a.team.abbr.localeCompare(b.team.abbr));

  metrics.forEach((m, index) => {
    const profile = classifyTeamProfile({
      avgOverall: m.avgOverall,
      avgAge: m.avgAge,
      wins: m.team.wins,
      gamesPlayed: m.team.wins + m.team.losses,
      picksOwned: m.picksOwned,
      rank: index + 1,
      leagueSize: metrics.length,
      top1Overall: m.top1Overall,
      top3Overall: m.top3Overall,
      top8Overall: m.avgOverall,
      starCount: m.starCount,
      youngCore: m.youngCore,
    });
    db.update(teamsT).set({ aiPhase: profile.phase, aiRisk: profile.risk }).where(eq(teamsT.id, m.team.id)).run();
  });
}

// Kept as a local alias for the save-creation path and older call sites.
const classifyTeamPhases = refreshAiPhases;

/**
 * The real payload carries no scout potential values; derive a deterministic
 * growth budget from age so multi-season dynasties keep developing players.
 * These are engine scouting estimates, not official data — young players get
 * room to grow, veterans none, and 32+ decline.
 */
function seedDevelopmentEstimates(saveId: string, seed: number) {
  const db = getDb();
  const players = db.select().from(playersT).where(eq(playersT.saveId, saveId)).all();
  for (const p of players) {
    const rng = rngFor(seed, `growth:${p.id}`);
    const growthLeft = p.age <= 21 ? rng.int(6, 14) : p.age <= 25 ? rng.int(2, 8) : p.age <= 28 ? rng.int(0, 4) : 0;
    const trajectory: DevelopmentState["trajectory"] = growthLeft > 0 ? "GROWING" : p.age >= 32 ? "DECLINING" : "STABLE";
    db.update(playersT).set({ development: { trajectory, growthLeft, lastDelta: 0 } }).where(eq(playersT.id, p.id)).run();
  }
}

export function listSaves() {
  const db = getDb();
  return db.select().from(saves).orderBy(desc(saves.createdAt)).all();
}

export function getSave(saveId: string): SaveRow | null {
  const db = getDb();
  return db.select().from(saves).where(eq(saves.id, saveId)).get() ?? null;
}

export function deleteSave(saveId: string) {
  const db = getDb();
  db.transaction((tx) => {
    tx.delete(playersT).where(eq(playersT.saveId, saveId)).run();
    tx.delete(teamsT).where(eq(teamsT.saveId, saveId)).run();
    tx.delete(picksT).where(eq(picksT.saveId, saveId)).run();
    tx.delete(gamesT).where(eq(gamesT.saveId, saveId)).run();
    tx.delete(eventsT).where(eq(eventsT.saveId, saveId)).run();
    tx.delete(faOffersT).where(eq(faOffersT.saveId, saveId)).run();
    tx.delete(dataSourcesT).where(eq(dataSourcesT.saveId, saveId)).run();
    tx.delete(awardsT).where(eq(awardsT.saveId, saveId)).run();
    tx.delete(godSnapshotsT).where(eq(godSnapshotsT.saveId, saveId)).run();
    tx.delete(chatMessagesT).where(eq(chatMessagesT.saveId, saveId)).run();
    tx.delete(saves).where(eq(saves.id, saveId)).run();
  });
}

// ---------------------------------------------------------------------------
// State load / persist
// ---------------------------------------------------------------------------

function regularSeasonRecords(saveId: string, season: number) {
  const db = getDb();
  const rows = db.select({
    homeTeamId: gamesT.homeTeamId, awayTeamId: gamesT.awayTeamId, homeScore: gamesT.homeScore, awayScore: gamesT.awayScore,
  }).from(gamesT).where(and(eq(gamesT.saveId, saveId), eq(gamesT.season, season), eq(gamesT.type, "REGULAR"), eq(gamesT.status, "FINAL"))).all();
  const records = new Map<string, { wins: number; losses: number }>();
  const bump = (teamId: string, wins: number, losses: number) => {
    const current = records.get(teamId) ?? { wins: 0, losses: 0 };
    current.wins += wins;
    current.losses += losses;
    records.set(teamId, current);
  };
  for (const g of rows) {
    const homeWin = (g.homeScore ?? 0) > (g.awayScore ?? 0);
    bump(g.homeTeamId, homeWin ? 1 : 0, homeWin ? 0 : 1);
    bump(g.awayTeamId, homeWin ? 0 : 1, homeWin ? 1 : 0);
  }
  return records;
}

export function loadLeagueState(saveId: string, opts: { includeGames?: boolean } = {}): LeagueState {
  const db = getDb();
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  const teamRows = db.select().from(teamsT).where(eq(teamsT.saveId, saveId)).all();
  const playerRows = db.select().from(playersT).where(eq(playersT.saveId, saveId)).all();
  const includeGames = opts.includeGames !== false;
  const gameRows = includeGames
    ? db.select().from(gamesT).where(and(eq(gamesT.saveId, saveId), eq(gamesT.season, save.season))).all()
    : [];

  const strip = (id: string) => (id?.includes(":") ? id.split(":").slice(1).join(":") : id);
  const regularRecords = regularSeasonRecords(saveId, save.season);

  const teams: LeagueTeam[] = teamRows.map((t) => ({
    id: strip(t.id),
    abbr: t.abbr,
    city: t.city,
    name: t.name,
    conference: t.conference as "EAST" | "WEST",
    division: t.division,
    wins: regularRecords.get(t.id)?.wins ?? t.wins,
    losses: regularRecords.get(t.id)?.losses ?? t.losses,
  }));

  const players: LeaguePlayer[] = playerRows.map((p) => ({
    id: strip(p.id),
    name: p.name,
    teamId: p.teamId ? strip(p.teamId) : null,
    position: p.position,
    secondPosition: p.secondPosition,
    age: p.age,
    yearsPro: p.yearsPro,
    draftRound: p.draftRound,
    draftPick: p.draftPick,
    tenure: p.tenure,
    lastTeamId: p.lastTeamId ? strip(p.lastTeamId) : null,
    ratings: {
      overall: p.ratings.overall,
      threePoint: p.ratings.threePoint,
      finishing: p.ratings.finishing,
      inside: p.ratings.inside,
      freeThrow: p.ratings.freeThrow,
      playmaking: p.ratings.playmaking,
      rebounding: p.ratings.rebounding,
      perimeterD: p.ratings.perimeterD,
      interiorD: p.ratings.interiorD,
      usageTendency: p.ratings.usageTendency,
      potential: p.ratings.potential,
      potentialLow: p.ratings.potentialLow,
      potentialHigh: p.ratings.potentialHigh,
      confidence: p.ratings.confidence,
    },
    seasonStats: p.seasonStats.filter((s) => s.season === save.season).map((s) => ({ g: s.g, mp: s.mp, pts: s.pts, reb: s.reb, ast: s.ast, stl: s.stl, blk: s.blk, tov: s.tov, fgm: s.fgm, fga: s.fga, tpm: s.tpm, tpa: s.tpa, ftm: s.ftm, fta: s.fta })),
    contract: p.contract,
    status: p.status,
    role: p.role,
    satisfaction: p.satisfaction,
    injury: p.injury,
    development: p.development,
    stamina: p.stamina,
    lastGameDate: p.lastGameDate,
  }));

  const games: LeagueGame[] = gameRows.map((g) => ({
    id: strip(g.id),
    date: g.date,
    season: g.season,
    type: g.type as "REGULAR" | "PLAYOFF",
    round: g.round,
    seriesId: g.seriesId,
    gameNo: g.gameNo,
    homeTeamId: strip(g.homeTeamId),
    awayTeamId: strip(g.awayTeamId),
    homeScore: g.homeScore,
    awayScore: g.awayScore,
    status: g.status as "SCHEDULED" | "FINAL",
    box: g.box,
  }));

  const gm = save.phaseState?.gm as GmCareer | undefined;
  const user = save.phaseState?.userTeamId;
  return {
    saveId,
    seed: save.seed,
    season: save.season,
    phase: save.phase as SeasonPhase,
    currentDate: save.currentDate,
    teams,
    players,
    games,
    playoffs: ((save.phaseState as Record<string, unknown> | null)?.playoffs as LeagueState["playoffs"]) ?? null,
    rotation: ((save.phaseState as Record<string, unknown> | null)?.rotation as LeagueState["rotation"]) ?? {},
    tactics: gm && typeof user === "string" ? { [strip(user)]: gm.tactics } : undefined,
    coaching: gm && typeof user === "string" ? {
      teamId: strip(user), scheme: activeScheme(gm), loads: gm.loads ?? {},
      reserve: (save.phaseState?.loadReserve as Record<string, number> | undefined) ?? {},
    } : undefined,
    // Injury generation is opt-in. Preserve an explicit false for saves where
    // the manager re-enabled injuries, while old saves without the key inherit
    // the new default of no injuries.
    injuriesDisabled: (save.phaseState as Record<string, unknown> | null)?.injuriesDisabled !== false,
  };
}

/** Persist league state deltas + phase in one transaction. */
export function persistState(state: LeagueState, extra?: { phaseState?: Record<string, unknown> | null }) {
  const db = getDb();
  const save = getSave(state.saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  const full = (id: string) => `${state.saveId}:${id}`;

  db.transaction((tx) => {
    for (const t of state.teams) {
      tx.update(teamsT).set({ wins: t.wins, losses: t.losses }).where(eq(teamsT.id, full(t.id))).run();
    }
    const existing = new Map(db.select({ id: playersT.id }).from(playersT).where(eq(playersT.saveId, state.saveId)).all().map((r) => [r.id, true]));
    const abbrByTeam = new Map(state.teams.map((t) => [t.id, t.abbr]));
    for (const p of state.players) {
      const rowId = full(p.id);
      if (!existing.has(rowId)) continue;
      const statLine = p.seasonStats[0];
      // Career history keeps team attribution — "N/A" made every line anon.
      const statTeam = (p.teamId && abbrByTeam.get(p.teamId)) || (p.lastTeamId && abbrByTeam.get(p.lastTeamId)) || "N/A";
      const seasonStat = statLine ? [{ season: state.season, teamAbbr: statTeam, ...statLine }] : [];
      tx.update(playersT)
        .set({
          teamId: p.teamId ? full(p.teamId) : null,
          age: p.age,
          yearsPro: p.yearsPro,
          // contract must persist too — prepareDraft rewrites it when players
          // re-sign; without this they keep stale expired deals and play free.
          contract: p.contract,
          lastTeamId: p.lastTeamId ? full(p.lastTeamId) : null,
          ratings: {
            overall: p.ratings.overall,
            inside: p.ratings.inside,
            finishing: p.ratings.finishing,
            shooting: p.ratings.threePoint,
            threePoint: p.ratings.threePoint,
            freeThrow: p.ratings.freeThrow,
            playmaking: p.ratings.playmaking,
            rebounding: p.ratings.rebounding,
            perimeterD: p.ratings.perimeterD,
            interiorD: p.ratings.interiorD,
            usageTendency: p.ratings.usageTendency,
            potential: p.ratings.potential,
            potentialLow: p.ratings.potentialLow,
            potentialHigh: p.ratings.potentialHigh,
            confidence: p.ratings.confidence,
            ratingVersion: RATING_VERSION,
          },
          seasonStats: seasonStat,
          status: p.status,
          role: p.role,
          satisfaction: p.satisfaction,
          injury: p.injury,
          development: p.development as DevelopmentState,
          stamina: p.stamina,
          lastGameDate: p.lastGameDate,
        })
        .where(eq(playersT.id, rowId))
        .run();
    }
    for (const g of state.games) {
      const rowId = full(g.id);
      const values = {
        date: g.date,
        homeScore: g.homeScore,
        awayScore: g.awayScore,
        status: g.status,
        box: g.box ?? null,
        round: g.round ?? null,
        seriesId: g.seriesId ?? null,
        gameNo: g.gameNo ?? null,
        type: g.type,
      };
      // Always persist every game in state: played games (results/box) and
      // newly scheduled playoff games alike. Cheap and avoids stale-date bugs.
      const upd = tx.update(gamesT).set(values).where(eq(gamesT.id, rowId)).run();
      if (upd.changes === 0) {
        // Playoff games created in-memory during advancement are new rows.
        tx.insert(gamesT).values({ id: rowId, saveId: state.saveId, season: g.season, homeTeamId: full(g.homeTeamId), awayTeamId: full(g.awayTeamId), ...values }).run();
      }
    }
    const basePhaseState = getPhaseState(state.saveId);
    const phaseState = {
      ...basePhaseState,
      ...(state.coaching && Object.keys(state.coaching.reserve).length && { loadReserve: state.coaching.reserve }),
      ...(state.playoffs ? { playoffs: state.playoffs } : {}),
      ...(extra?.phaseState ?? {}),
    };
    tx.update(saves)
      .set({
        season: state.season,
        phase: state.phase,
        currentDate: state.currentDate,
        phaseState: phaseState as never,
        updatedAt: now(),
      })
      .where(eq(saves.id, state.saveId))
      .run();
  });
}

// ---------------------------------------------------------------------------
// Simulation advancement
// ---------------------------------------------------------------------------

export type AdvanceMode = "NEXT_GAME" | "DAY" | "WEEK" | "MONTH" | "TRADE_DEADLINE" | "REGULAR_SEASON" | "PLAYOFFS" | "PLAYOFF_ROUND" | "SEASON";

export interface UserGameSummary {
  gameId: string;
  date: string;
  home: boolean;
  opponent: string; // abbr
  myScore: number;
  oppScore: number;
  win: boolean;
  ot: boolean;
  topPerformers: { name: string; team: string; pts: number; reb: number; ast: number; mp: number }[];
  keyReasons: string[];
}

export interface AdvanceResult {
  days: number;
  gamesPlayed: number;
  results: { gameId: string; date: string; home: string; away: string; homeScore: number; awayScore: number }[];
  injuries: { playerId: string; name: string; description: string; weeks: number }[];
  phaseChanged: SeasonPhase | null;
  champion: string | null;
  notes: string[];
  awards: { type: string; player: string | null; team: string | null }[];
  /** NEXT_GAME 专属：用户球队比赛摘要（结果 → 伤病 → 事件 → 原因的展示顺序在 UI 层） */
  userGames?: UserGameSummary[];
  fatigueChanges?: { name: string; from: number; to: number }[];
  clutch?: string[];
}

const shortId = (full: string) => full.split(":").slice(1).join(":");

/** Depth-chart role by overall rank — the same rule trades, FA and season start share. */
function roleForRank(overall: number, rank: number): string {
  return rank === 0 && overall >= 86 ? "STAR"
    : rank === 1 && overall >= 84 ? "STAR"
    : rank < 5 ? "STARTER"
    : rank === 5 && overall >= 79 ? "SIXTH_MAN"
    : rank < 10 ? "ROTATION"
    : "BENCH";
}

/** Re-derive one team's roles from current overalls. Signings and development
 * would otherwise leave stars stamped BENCH (every FA/waive path resets it). */
function recomputeTeamRoles(q: Pick<ReturnType<typeof getDb>, "select" | "update">, saveId: string, teamId: string) {
  const roster = q
    .select()
    .from(playersT)
    .where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, teamId)))
    .all()
    .filter((p) => p.status === "ACTIVE" || p.status === "INJURED");
  const sorted = [...roster].sort((a, b) => b.ratings.overall - a.ratings.overall);
  sorted.forEach((p, i) => {
    const role = roleForRank(p.ratings.overall, i);
    if (p.role !== role) q.update(playersT).set({ role: role as never }).where(eq(playersT.id, p.id)).run();
  });
}

function gmSave(saveId: string) {
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  return save;
}

export function getGmState(saveId: string) {
  const { career, teamId } = careerFor(gmSave(saveId));
  return careerView(saveId, career, getChemistry(saveId, teamId).overall);
}

export type GmState = ReturnType<typeof getGmState>;

/** Only explicit new-career creation opts into injuries. Reading or advancing an older save preserves its settings. */
export function startGmCareer(saveId: string) {
  getDb().transaction(() => {
    const save = gmSave(saveId);
    if (save.phaseState?.gm) return;
    const { career } = careerFor(save);
    saveCareer(saveId, career, true);
    logEvent(saveId, "GM", `总经理上任 · ${goals[career.goal]}`);
  });
}

export function setGmScheme(saveId: string, scheme: keyof typeof schemes) {
  if (!Object.hasOwn(schemes, scheme)) throw new EngineError("TACTICS", "未知的轮换体系");
  getDb().transaction(() => {
    const { career } = careerFor(gmSave(saveId));
    career.scheme = scheme;
    career.tactics = { ...schemes[scheme].tactics };
    saveCareer(saveId, career);
    logEvent(saveId, "GM", `轮换体系 · ${schemes[scheme].label} · ${tacticsText(career.tactics)}`);
  });
}

export function setPlayerLoad(saveId: string, playerId: string, mode: LoadMode) {
  if (!["push", "normal", "manage"].includes(mode)) throw new EngineError("LOAD", "未知的负荷模式");
  getDb().transaction(() => {
    const { career, teamId } = careerFor(gmSave(saveId));
    const player = getDb().select().from(playersT).where(and(
      eq(playersT.id, `${saveId}:${playerId}`), eq(playersT.teamId, `${saveId}:${teamId}`),
    )).get();
    if (!player || !["ACTIVE", "INJURED"].includes(player.status)) throw new EngineError("LOAD", "球员不在本队名单中");
    career.loads ??= {};
    if (mode === "normal") delete career.loads[playerId];
    else career.loads[playerId] = mode;
    saveCareer(saveId, career);
    logEvent(saveId, "GM", `${player.name} · ${{ push: "增加负荷", normal: "正常负荷", manage: "负荷管理" }[mode]}`);
  });
}

export function getCoaching(saveId: string) {
  const { teamId, career } = careerFor(gmSave(saveId));
  const state = loadLeagueState(saveId);
  const minutes = forecastMinutes(state, teamId);
  const loads: Record<string, LoadMode> = {};
  for (const [id, mode] of Object.entries(career.loads ?? {})) {
    if (Object.hasOwn(minutes, id)) loads[id] = mode;
  }
  return { scheme: activeScheme(career), loads, bonus: coachingChemistry(saveId, teamId).bonus, minutes };
}

export function setGmTactics(saveId: string, tactics: GmTactics): void {
  if (!validTactics(tactics)) throw new EngineError("TACTICS", "请检查比赛节奏、防守策略和轮换深度");
  getDb().transaction(() => {
    const { career } = careerFor(gmSave(saveId));
    career.tactics = { pace: tactics.pace, defense: tactics.defense, rotation: tactics.rotation };
    delete career.scheme;
    saveCareer(saveId, career);
    logEvent(saveId, "GM", `战术调整 · ${tacticsText(tactics)}`);
  });
}

export function resolveGmDecision(saveId: string, decisionId: string, choiceId: string): string {
  return getDb().transaction(() => {
    const save = gmSave(saveId);
    const { career, teamId } = careerFor(save);
    const choice = career.pending?.choices.find(item => item.id === choiceId);
    if (choice?.tactics && !activeScheme({ scheme: career.scheme, tactics: { ...career.tactics, ...choice.tactics } })) {
      delete career.scheme;
    }
    const message = applyChoice(save, career, teamId, decisionId, choiceId, extendContract);
    if (!message) return "这项决定已过期或选项无效，请查看当前待办。";
    logEvent(saveId, "GM", message, { decisionId, choiceId });
    return message;
  });
}

function emptyAdvance(): AdvanceResult {
  return { days: 0, gamesPlayed: 0, results: [], injuries: [], phaseChanged: null, champion: null, notes: [], awards: [], userGames: [], fatigueChanges: [] };
}

export function advanceGm(saveId: string, mode: AdvanceMode): AdvanceResult {
  return getDb().transaction(() => {
    const save = gmSave(saveId);
    const { career, teamId } = careerFor(save);
    if (!career.pending && save.phase === "PLAYOFFS" && !career.seen.includes("playoffs")) {
      beforePlayoffs(career, loadLeagueState(saveId), teamId);
      if (career.pending) {
        saveCareer(saveId, career);
        logEvent(saveId, "GM", "季后赛首轮开始前，教练组等待你的决定");
      }
    }
    if (career.pending) return { ...emptyAdvance(), notes: [`请先处理「${career.pending.title}」`] };
    return runSimulation(saveId, mode, undefined, career);
  });
}

export function advanceSim(saveId: string, mode: AdvanceMode, marketDiag?: Record<string, number>): AdvanceResult {
  return runSimulation(saveId, mode, marketDiag);
}

function runSimulation(saveId: string, mode: AdvanceMode, marketDiag?: Record<string, number>, gm?: GmCareer): AdvanceResult {
  const db = getDb();
  let state = loadLeagueState(saveId);
  const phaseState = getPhaseState(saveId);
  const userTeamId = phaseState.userTeamId ? shortId(String(phaseState.userTeamId)) : null;
  const maxDays =
    mode === "NEXT_GAME" ? 10 : mode === "DAY" ? 1 : mode === "WEEK" ? 7 : mode === "MONTH" ? 30 : mode === "REGULAR_SEASON" ? 240 : mode === "PLAYOFFS" ? 120 : mode === "PLAYOFF_ROUND" ? 45 : 420;

  const result = emptyAdvance();
  const startPhase = state.phase;

  // PLAYOFF_ROUND: sim until the earliest unfinished round completes (next
  // round's series are created the same day by maybeAdvanceRound, so "no
  // unfinished series of startRound left" is the stop signal).
  const ROUND_ORDER = ["R1", "CONF_SEMI", "CONF_FINAL", "FINALS"];
  const startRound =
    mode === "PLAYOFF_ROUND" && state.phase === "PLAYOFFS" && state.playoffs
      ? state.playoffs.series
          .filter((s) => !s.done)
          .sort((a, b) => ROUND_ORDER.indexOf(a.round) - ROUND_ORDER.indexOf(b.round))[0]?.round ?? null
      : null;

  // Fatigue snapshot for the user's roster (NEXT_GAME reports stamina deltas).
  const staminaBefore = new Map<string, number>();
  if (mode === "NEXT_GAME" && userTeamId) {
    for (const p of state.players.filter((x) => x.teamId === userTeamId)) staminaBefore.set(p.id, p.stamina);
  }

  // Mid-season trade deadline: the first sim day on/after Feb 6 runs a live
  // AI↔AI market, then the state is reloaded so moved players actually suit
  // up for their new teams for the rest of the season.
  const deadlineDate = `${state.season}-02-06`;
  let deadlineDone = Boolean((phaseState as Record<string, unknown>)[`deadlineMarket:${state.season}`]);
  // A month step and shorter interactive GM advances must land on the deadline itself. Without this cap, a
  // 30-day jump from Jan 19 lands on Feb 7 and silently skips the GM's last
  // legal day to act. We process the market at Feb 6 before simulating that
  // day's games on the next explicit advance.
  let deadlineCapped = false;
  let stepDays = maxDays;
  if (mode === "TRADE_DEADLINE") {
    if (state.phase !== "REGULAR_SEASON") throw new EngineError("PHASE", "只有常规赛可以推进到交易截止日");
    if (state.currentDate > deadlineDate) throw new EngineError("DEADLINE_PASSED", `本赛季交易截止日（${deadlineDate}）已过`);
    stepDays = Math.floor((Date.parse(`${deadlineDate}T00:00:00Z`) - Date.parse(`${state.currentDate}T00:00:00Z`)) / 86_400_000);
    deadlineCapped = true;
  } else if ((mode === "MONTH" || (gm && (mode === "WEEK" || mode === "NEXT_GAME"))) && state.phase === "REGULAR_SEASON" && state.currentDate < deadlineDate) {
    const daysToDeadline = Math.max(0, Math.floor((Date.parse(`${deadlineDate}T00:00:00Z`) - Date.parse(`${state.currentDate}T00:00:00Z`)) / 86_400_000));
    if (daysToDeadline <= stepDays) {
      stepDays = daysToDeadline;
      deadlineCapped = true;
    }
  }
  // Locker-room temperature is checked once per calendar month during the
  // season — losing streaks erode morale in real time, not just in July.
  let moraleMonth = state.currentDate.slice(0, 7);

  const playedGameIds: string[] = [];
  const runDeadlineMarket = () => {
    persistState(state);
    const n = runAiTradeMarket(saveId, marketDiag, { deadline: true });
    if (n > 0) result.notes.push(`交易截止日：联盟完成 ${n} 笔 AI 交易`);
    db.update(saves)
      // Re-read phaseState: runAiTradeMarket may have just written inboundOffers.
      .set({ phaseState: { ...getPhaseState(saveId), [`deadlineMarket:${state.season}`]: true } as never, updatedAt: now() })
      .where(eq(saves.id, saveId))
      .run();
    deadlineDone = true;
    state = loadLeagueState(saveId);
  };

  for (let i = 0; i < stepDays; i++) {
    if ((mode === "REGULAR_SEASON" || mode === "TRADE_DEADLINE") && state.phase !== "REGULAR_SEASON") break;
    if ((mode === "PLAYOFFS" || mode === "PLAYOFF_ROUND") && state.phase !== "PLAYOFFS") break;
    if (mode === "SEASON" && state.phase === "OFFSEASON") break;
    // Granular modes stop at phase boundaries so callers (eval agents) get a
    // fresh observation whenever the league context changes.
    if ((mode === "DAY" || mode === "WEEK" || mode === "MONTH") && state.phase !== startPhase) break;
    if (mode === "PLAYOFF_ROUND" && startRound && state.playoffs) {
      if (!state.playoffs.series.some((s) => s.round === startRound && !s.done)) break;
    }
    const report = advanceDay(state);
    result.days++;
    result.gamesPlayed += report.gamesPlayed;
    result.results.push(...report.results.map((r) => ({ ...r, date: report.date })));
    result.injuries.push(...report.injuries);
    result.notes.push(...report.notes);
    playedGameIds.push(...report.results.map((r) => r.gameId));
    if (gm && userTeamId) afterGmDay(gm, state, userTeamId, report, result.days === stepDays);
    if (state.phase === "FREE_AGENCY") {
      // The market churns while the GM deliberates — flush today's state,
      // run a day of AI signings, reload so signings stick.
      persistState(state);
      const n = runAiFreeAgencyDay(saveId, report.date);
      if (n > 0) {
        result.notes.push(`自由市场动态：AI 球队今日签下 ${n} 人`);
        state = loadLeagueState(saveId);
      }
    }
    if (state.phase === "REGULAR_SEASON" && report.date.slice(0, 7) !== moraleMonth) {
      moraleMonth = report.date.slice(0, 7);
      applyMonthlyMorale(state);
    }
    // In-season buyout/injury market: roughly weekly, AI teams with a thin
    // healthy roster or a star on the shelf sign minimum-salary stopgaps.
    // Same lever the user has via in-season sign_free_agent — symmetry.
    if (state.phase === "REGULAR_SEASON" && ["01", "08", "15", "22"].includes(report.date.slice(8, 10))) {
      persistState(state);
      const n = runAiInSeasonSignings(saveId, report.date);
      if (n > 0) {
        result.notes.push(`赛季中签约：AI 球队底薪补强 ${n} 人`);
        state = loadLeagueState(saveId);
      }
    }
    if (!deadlineDone && state.phase === "REGULAR_SEASON" && report.date >= deadlineDate) {
      runDeadlineMarket();
      // A live inbound offer pauses the advance — the GM gets the call and
      // must answer before play resumes (offers expire in days).
      if (
        (mode === "DAY" || mode === "WEEK" || mode === "MONTH") &&
        listInboundOffers(saveId).length > 0
      ) {
        break;
      }
    }
    if (gm && (gm.pending || state.phase !== startPhase)) break;
    if (mode === "NEXT_GAME" && userTeamId) {
      const userPlayed = report.results.some((r) => {
        const g = state.games.find((x) => x.id === r.gameId);
        return g && (g.homeTeamId === userTeamId || g.awayTeamId === userTeamId);
      });
      if (userPlayed) break;
      // After elimination follow one playoff slate at a time.
      if (gm && report.gamesPlayed && state.phase === "PLAYOFFS") {
        const latest = state.playoffs?.series.findLast((s) => s.aTeamId === userTeamId || s.bTeamId === userTeamId);
        if (!latest || (latest.done && latest.winnerId !== userTeamId)) break;
      }
    }
  }
  if (deadlineCapped && !deadlineDone && state.phase === "REGULAR_SEASON" && state.currentDate === deadlineDate) {
    runDeadlineMarket();
  }
  result.phaseChanged = state.phase !== startPhase ? state.phase : null;

  if (mode === "PLAYOFF_ROUND" && state.playoffs) {
    const abbr = (id: string) => state.teams.find((t) => t.id === id)?.abbr ?? "?";
    for (const s of state.playoffs.series.filter((x) => x.round === startRound && x.done)) {
      result.notes.push(`季后赛 ${s.round}：${abbr(s.aTeamId)} ${s.winsA}-${s.winsB} ${abbr(s.bTeamId)}`);
    }
    const nextSeries = state.playoffs.series.filter((x) => !x.done);
    const nextRound = nextSeries.sort((a, b) => ROUND_ORDER.indexOf(a.round) - ROUND_ORDER.indexOf(b.round))[0]?.round;
    if (nextRound) result.notes.push(`下一轮：${nextRound}`);
  }

  // User-team game summaries (box score → top performers + key reasons).
  if (userTeamId) {
    const teamsById = new Map(state.teams.map((t) => [t.id, t]));
    for (const gid of playedGameIds) {
      const g = state.games.find((x) => x.id === gid);
      if (!g || g.status !== "FINAL" || (g.homeTeamId !== userTeamId && g.awayTeamId !== userTeamId)) continue;
      const home = g.homeTeamId === userTeamId;
      const box = g.box;
      const myScore = (home ? g.homeScore : g.awayScore) ?? 0;
      const oppScore = (home ? g.awayScore : g.homeScore) ?? 0;
      const allLines = [...(box?.home ?? []), ...(box?.away ?? [])];
      const topPerformers = allLines
        .sort((a, b) => b.pts - a.pts)
        .slice(0, 3)
        .map((l) => ({ name: l.name, team: teamsById.get(l.teamId)?.abbr ?? "", pts: l.pts, reb: l.reb, ast: l.ast, mp: l.mp }));
      result.userGames!.push({
        gameId: g.id,
        date: g.date,
        home,
        opponent: teamsById.get(home ? g.awayTeamId : g.homeTeamId)?.abbr ?? "?",
        myScore,
        oppScore,
        win: myScore > oppScore,
        ot: (box?.notes ?? []).some((n) => n.includes("加时")),
        topPerformers,
        keyReasons: (box?.notes ?? []).slice(0, 4),
      });
    }
    for (const p of state.players.filter((x) => x.teamId === userTeamId)) {
      const from = staminaBefore.get(p.id);
      if (from != null && Math.abs(from - p.stamina) >= 0.05) {
        result.fatigueChanges!.push({ name: p.name, from: Math.round(from * 100), to: Math.round(p.stamina * 100) });
      }
    }
    result.fatigueChanges!.sort((a, b) => a.to - b.to);
  }

  // Playoffs may have crowned a champion within the loop — check on every
  // transition into OFFSEASON, not only when the run started in PLAYOFFS.
  const enteringOffseason = startPhase !== "OFFSEASON" && state.phase === "OFFSEASON";
  const champion = enteringOffseason ? findChampion(state) : null;
  result.champion = champion;

  if (state.playoffs && playedGameIds.length) {
    const played = new Set(playedGameIds);
    const recap = clutchRecap(state, state.games.filter((g) => played.has(g.id)), userTeamId);
    if (recap.length) result.clutch = recap;
  }
  if (gm && userTeamId && (startPhase === "REGULAR_SEASON" || startPhase === "PLAYOFFS")) {
    gm.news = leagueNews(state, userTeamId, result.injuries);
    if (gm.pending) result.notes.push(`待决定 · ${gm.pending.title}`);
  }

  if (enteringOffseason) {
    const review = gm && userTeamId ? seasonReview(gm, state, userTeamId) : undefined;
    if (gm && review) {
      gm.news.unshift(review);
      result.notes.push(review);
    }
    result.awards = recordAwards(state, champion, userTeamId, review);
    prepareDraft(state, result);
  }

  // Trade demands: a star whose satisfaction has cratered goes public once
  // per season. The event is how the GM learns the locker room is burning —
  // and why the league just started lowballing him (see playerValue).
  const demandsKey = `demands:${state.season}`;
  const demanded = new Set<string>((getPhaseState(saveId)[demandsKey] as string[] | undefined) ?? []);
  const newDemands = state.players.filter(
    (p) => p.teamId && p.status === "ACTIVE" && p.ratings.overall >= 78 && p.satisfaction < 30 && !demanded.has(p.id),
  );
  if (newDemands.length) {
    for (const p of newDemands) {
      demanded.add(p.id);
      const abbr = state.teams.find((t) => t.id === p.teamId)?.abbr ?? p.teamId;
      logEvent(saveId, "MORALE", `${p.name}（${abbr}）对球队状况极度不满，正式提出交易申请`, { playerId: p.id, satisfaction: p.satisfaction, userTeam: p.teamId === userTeamId });
      if (p.teamId === userTeamId) result.notes.push(`警告：${p.name} 士气崩盘（${p.satisfaction}），已公开提出交易申请——他的交易吸引力正在下降`);
    }
    db.update(saves)
      .set({ phaseState: { ...getPhaseState(saveId), [demandsKey]: [...demanded] } as never, updatedAt: now() })
      .where(eq(saves.id, saveId))
      .run();
  }

  persistState(state, gm ? { phaseState: { gm } } : undefined);
  logEvent(saveId, "SIM", `推进 ${result.days} 天，进行 ${result.gamesPlayed} 场比赛（${startPhase} → ${state.phase}）`, { results: result.results.slice(0, 20), injuries: result.injuries, champion });
  return result;
}

function findChampion(state: LeagueState): string | null {
  const finals = state.games.filter((g) => g.type === "PLAYOFF" && g.round === "FINALS" && g.status === "FINAL");
  if (finals.length === 0) return null;
  const tally = new Map<string, number>();
  for (const g of finals) {
    const winner = (g.homeScore ?? 0) > (g.awayScore ?? 0) ? g.homeTeamId : g.awayTeamId;
    tally.set(winner, (tally.get(winner) ?? 0) + 1);
  }
  return [...tally.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

function franchiseBook(save: SaveRow) {
  const book = (save.phaseState?.franchise as Franchise | undefined) ?? { service: {}, legends: [] };
  // Historic saves already carry award identities, even after a trade or retirement.
  const finals = getDb().select({ id: playersT.id, name: playersT.name, season: awardsT.season })
    .from(awardsT).innerJoin(playersT, eq(playersT.id, awardsT.playerId))
    .where(and(eq(awardsT.saveId, save.id), eq(awardsT.type, "FMVP"),
      eq(awardsT.teamId, String(save.phaseState?.userTeamId)))).orderBy(awardsT.season).all();
  for (const p of finals) nominate(book, { id: stripId(p.id), name: p.name }, p.season, "总决赛 MVP");
  return book;
}

export function getRingOfHonor(saveId: string) {
  return franchiseBook(gmSave(saveId)).legends;
}

export function honorPlayer(saveId: string, playerId: string, retire: boolean) {
  return getDb().transaction(tx => {
    const save = gmSave(saveId);
    const franchise = franchiseBook(save);
    const entry = franchise.legends.find(p => p.id === playerId && p.decision === "pending");
    if (!entry) throw new EngineError("STALE", "这项提名已处理或已失效。");
    entry.decision = retire ? "retired" : "honored";
    tx.update(saves).set({ phaseState: { ...save.phaseState, franchise }, updatedAt: now() }).where(eq(saves.id, saveId)).run();
    const message = entry.name + " 入选队史名宿殿堂" + (retire ? "，" + entry.number + " 号球衣升上球馆穹顶。" : "，保留球衣号码。");
    logEvent(saveId, "GM", message, { playerId, retire });
    return message;
  });
}

/** Roll into the draft: development, contracts, awards already handled. */
function prepareDraft(state: LeagueState, result: AdvanceResult) {
  const manager = stripId(String(getPhaseState(state.saveId).userTeamId ?? ""));
  const roster = state.players.filter(p => p.teamId === manager);
  // 1) development & aging
  const devDelta = applyDevelopment(state);
  for (const d of devDelta.slice(0, 10)) {
    result.notes.push(`${d.name} 能力变化 ${d.delta > 0 ? "+" : ""}${d.delta}`);
  }

  // 2) expire contracts: AI teams re-sign most of their own expiring players;
  // the rest become free agents. The USER's expiring players all hit the
  // market — re-signing them (with Bird rights, see submitFaOffer) is a real
  // GM decision, not something the engine should auto-resolve.
  const newSeason = state.season + 1;

  // 1.5) retirements: old and washed-up players hang it up — deterministic
  // per player/season. Remaining guaranteed money stays on the books as dead
  // cap (retirement doesn't erase a contract in the NBA).
  {
    const psNow = getPhaseState(state.saveId);
    const deadCap = { ...((psNow.deadCap as Record<string, { season: number; salary: number }[]> | undefined) ?? {}) };
    let retired = 0;
    const retiredNames: string[] = [];
    for (const p of state.players) {
      if (p.status !== "ACTIVE" && p.status !== "INJURED" && p.status !== "FREE_AGENT") continue;
      const chance =
        p.age >= 40 ? 0.75 :
        p.age === 39 ? 0.55 :
        p.age === 38 ? 0.4 :
        p.age === 37 ? 0.25 :
        p.age === 36 ? 0.12 :
        p.ratings.overall < 55 ? 0.3 :
        (p.age >= 33 && p.ratings.overall < 60) ? 0.35 : 0;
      if (chance <= 0) continue;
      const rng = rngFor(state.seed, `retire:${state.season}:${p.id}`);
      if (!rng.chance(chance)) continue;
      if (p.teamId && p.contract.years.length) {
        const owed = p.contract.years.filter((y) => y.season >= newSeason).map((y) => ({ season: y.season, salary: y.salary }));
        if (owed.length) deadCap[p.teamId] = [...(deadCap[p.teamId] ?? []), ...owed];
      }
      p.lastTeamId = p.teamId;
      p.teamId = null;
      p.status = "RETIRED";
      p.contract = { ...p.contract, years: [] };
      retired++;
      retiredNames.push(p.name);
    }
    if (retired > 0) {
      const db = getDb();
      db.update(saves)
        .set({ phaseState: { ...psNow, deadCap } as never, updatedAt: now() })
        .where(eq(saves.id, state.saveId))
        .run();
      result.notes.push(`休赛期退役 ${retired} 人：${retiredNames.slice(0, 6).join("、")}${retired > 6 ? " 等" : ""}`);
    }
  }

  if (roster.length) {
    const save = gmSave(state.saveId);
    const franchise = finishFranchiseSeason(franchiseBook(save), roster, state.season, result.champion === manager);
    getDb().update(saves).set({ phaseState: { ...save.phaseState, franchise } }).where(eq(saves.id, save.id)).run();
  }

  // 1.6) salary-floor settlement for the season that just ended. Contracts
  // haven't rolled yet, so years[0] is still the ended season's salary — the
  // real payroll a team actually ran. Below the 90% floor the league bills
  // the shortfall as next-season dead money: tanking has a cost floor.
  {
    const moneyEnded = seasonMoney(state.season);
    const psFloor = getPhaseState(state.saveId);
    const deadCap = { ...((psFloor.deadCap as Record<string, { season: number; salary: number }[]> | undefined) ?? {}) };
    const fined: { abbr: string; short: number }[] = [];
    for (const t of state.teams) {
      const payroll = round2(
        state.players
          .filter((p) => p.teamId === t.id && p.status !== "PROSPECT")
          .reduce((a, p) => a + salaryForSeason(p.contract, 0), 0) +
          (deadCap[t.id] ?? []).filter((e) => e.season === state.season).reduce((a, e) => a + e.salary, 0),
      );
      const short = round2(moneyEnded.minTeamSalary - payroll);
      if (short > 0.05) {
        deadCap[t.id] = [...(deadCap[t.id] ?? []), { season: newSeason, salary: short }];
        fined.push({ abbr: t.abbr, short });
      }
    }
    if (fined.length) {
      const db = getDb();
      db.update(saves)
        .set({ phaseState: { ...getPhaseState(state.saveId), deadCap } as never, updatedAt: now() })
        .where(eq(saves.id, state.saveId))
        .run();
      for (const f of fined) {
        logEvent(state.saveId, "CBA", `工资下限结算：${f.abbr} 本赛季账面薪资低于下限 ${f.short.toFixed(1)}M，差额计入下赛季死钱`, { abbr: f.abbr, short: f.short });
      }
      result.notes.push(`工资下限结算：${fined.length} 队低于下限，差额罚款计入下赛季死钱`);
    }
  }

  // Elapsed contract years are dropped at rollover so years[0] is always the
  // UPCOMING season's salary — imported deals escalate year over year and
  // the cap must bill the current year, not the signing year's number.
  for (const p of state.players) {
    if (p.contract.years.length > 0 && p.contract.years[0].season < newSeason) {
      p.contract = { ...p.contract, years: p.contract.years.filter((y) => y.season >= newSeason) };
    }
  }

  const userShort = (() => {
    const uid = getPhaseState(state.saveId).userTeamId as string | undefined;
    return uid ? stripId(uid) : null;
  })();
  // Committed salary per team (non-expiring deals) — apron teams can't
  // actually afford to keep everyone; that's how stars reach the market.
  const moneyNext = seasonMoney(newSeason);
  const committed = new Map<string, number>();
  for (const p of state.players) {
    if (!p.teamId) continue;
    const end = p.contract.years.length ? p.contract.years[p.contract.years.length - 1].season : 0;
    if (end >= newSeason) committed.set(p.teamId, (committed.get(p.teamId) ?? 0) + (p.contract.years.find((y) => y.season >= newSeason)?.salary ?? 0));
  }
  let resigned = 0;
  let enteredFa = 0;
  let userExpired = 0;
  const toPending: string[] = [];
  for (const p of state.players) {
    if (p.status === "PROSPECT") continue;
    const end = p.contract.years.length ? p.contract.years[p.contract.years.length - 1].season : 0;
    // Player option on its final year: the PLAYER decides — opt in and the
    // year plays out; opt out and he hits free agency now. Underpaid and
    // unhappy players walk; aging or overpaid ones take the guaranteed year.
    if (p.teamId && p.contract.option === "PO" && p.contract.years.length === 1 && p.contract.years[0].season === newSeason) {
      const optSalary = p.contract.years[0].salary;
      const ask = askingSalaryFor(p.contract, p.yearsPro, p.ratings.overall, p.age, newSeason);
      let optOut = ask > optSalary * 1.15 ? 0.55 : ask > optSalary ? 0.3 : 0.08;
      if (p.satisfaction < 40) optOut += 0.2;
      if (p.age >= 33) optOut -= 0.15;
      const oRng = rngFor(state.seed, `po:${state.season}:${p.id}`);
      if (oRng.chance(Math.max(0.03, Math.min(0.9, optOut)))) {
        const isUser = p.teamId === userShort;
        p.lastTeamId = p.teamId;
        p.teamId = null;
        p.status = "FREE_AGENT";
        if (isUser) {
          userExpired++;
          logEvent(state.saveId, "FA", `${p.name} 跳出球员选项成为自由球员（市场价 ${ask.toFixed(1)}M > 选项年薪 ${optSalary.toFixed(1)}M）`, { playerId: p.id });
        } else {
          enteredFa++;
        }
        continue;
      }
      // Opted in — the option is consumed, the year plays out.
      p.contract = { ...p.contract, option: null };
      continue;
    }
    // Options refer to the final INCLUDED year, exactly like player options.
    // Handle them before the normal non-expiring-contract branch so they are
    // decided before the option season, at its real salary (never a new year).
    if (p.teamId && p.contract.option === "TO" && p.contract.years.length === 1 && p.contract.years[0].season === newSeason) {
      if (p.teamId === userShort) {
        toPending.push(stripId(p.id));
        p.contract = { ...p.contract, option: null };
      } else if (p.ratings.overall >= 66 || p.age <= 24) {
        p.contract = { ...p.contract, option: null };
        resigned++;
      } else {
        p.lastTeamId = p.teamId;
        p.teamId = null;
        p.status = "FREE_AGENT";
        p.contract = { ...p.contract, years: [], option: null, type: "VETERAN" };
        enteredFa++;
      }
      continue;
    }
    if (end >= newSeason || !p.teamId) continue;
    if (p.teamId === userShort) {
      p.lastTeamId = p.teamId;
      p.teamId = null;
      p.status = "FREE_AGENT";
      userExpired++;
      continue;
    }
    const rng = rngFor(state.seed, `resign:${state.season}:${p.id}`);
    const overall = p.ratings.overall;
    let keepProb = overall >= 85 ? 0.9 : overall >= 72 ? 0.8 : 0.62;
    // Apron reality: a team already over the second apron without him can't
    // pay his ask — the player walks (or takes the minimum). Disgruntled
    // players want out regardless of the offer.
    const ask = askingSalaryFor(p.contract, p.yearsPro, overall, p.age, newSeason);
    if ((committed.get(p.teamId) ?? 0) > moneyNext.secondApron && ask > moneyNext.minimumSalary + 0.01) keepProb -= 0.35;
    if (p.satisfaction < 35) keepProb -= 0.3;
    keepProb = Math.max(0.05, keepProb);
    if (rng.chance(keepProb)) {
      const newYears = rng.int(2, 4);
      // Re-sign at market value — a star leaving a rookie deal commands real
      // money, not last year's scale number plus a token raise.
      const base = askingSalaryFor(p.contract, p.yearsPro, overall, p.age, state.season);
      p.contract = {
        type: overall >= 86 ? "MAX" : "VETERAN",
        years: Array.from({ length: newYears }, (_, i) => ({ season: newSeason + i, salary: Math.round(base * (1 + i * 0.05) * 10) / 10 })),
        birdRights: true,
        noTrade: false,
        option: null,
        // Signed for the NEW season — the Dec-15 trade freeze must apply to
        // AI re-signs exactly like user offseason signings.
        signedSeason: newSeason,
      };
      resigned++;
    } else {
      p.lastTeamId = p.teamId;
      p.teamId = null;
      p.status = "FREE_AGENT";
      enteredFa++;
    }
  }
  result.notes.push(`休赛期续约 ${resigned} 人，${enteredFa} 人进入自由市场`);
  if (userExpired > 0) {
    result.notes.push(`你的 ${userExpired} 名球员合同到期成为自由球员（可用鸟权超帽续约，不续约将被其他球队签走）`);
  }

  // 3) roll career stats
  for (const p of state.players) {
    const s = p.seasonStats[0];
    if (s && s.g > 0) {
      // career stats are maintained in DB via persist below
    }
    p.seasonStats = [];
    p.stamina = 1;
  }

  // 4) lottery: the pool is the non-playoff field (each conference's
  // bottom 7 — the playoff bracket takes top 8 per conference), not simply
  // the 14 worst records overall. Only picks 1–4 are drawn; 5–14 keep
  // standings order, and playoff teams pick 15–30 by record.
  const order = [...state.teams].sort((a, b) => a.wins - b.wins || (a.abbr < b.abbr ? -1 : 1));
  const playoffIds = new Set(
    (["EAST", "WEST"] as const).flatMap((conf) =>
      state.teams
        .filter((t) => t.conference === conf)
        .sort((a, b) => b.wins - a.wins || (a.abbr < b.abbr ? -1 : 1))
        .slice(0, 8)
        .map((t) => t.id),
    ),
  );
  const lotteryPool = order.filter((t) => !playoffIds.has(t.id)).map((t) => t.id);
  const playoffOrder = order.filter((t) => playoffIds.has(t.id)).map((t) => t.id);
  const lotteryResult = runLottery(state.seed, state.season, lotteryPool, playoffOrder);
  // Draft order: round 1 = lottery order; round 2 = reverse standings.
  // Slot ownership follows the pick rows, not standings — a traded pick's
  // holder picks in the original team's slot (otherwise traded picks never
  // convey and makeDraftPick deadlocks on slots no pick row can fill).
  const db2 = getDb();
  // A draft consumes the picks belonging to the season just completed: a pick
  // labelled Y is the one used in the June draft that follows season Y, and the
  // rookie then plays season Y+1. state.season is still Y at this point (it is
  // only advanced to newSeason further down), so the draft year is newSeason-1.
  const draftPickYear = newSeason - 1;
  // Resolve pick protections before building the order: if the original
  // team's slot lands inside the protected range, the pick does NOT convey —
  // the obligation shifts to next year (unprotected, per NBA convention).
  const protectedPicks = db2
    .select()
    .from(picksT)
    .where(and(eq(picksT.saveId, state.saveId), eq(picksT.year, draftPickYear), eq(picksT.round, 1)))
    .all()
    .filter((r) => r.holderTeamId !== r.originalTeamId && r.protection?.type === "LOTTERY_TOP_X" && r.protection.x);
  for (const row of protectedPicks) {
    const origShort = row.originalTeamId.split(":").slice(1).join(":");
    const slot = lotteryResult.indexOf(origShort) + 1;
    if (slot >= 1 && slot <= (row.protection?.x ?? 0)) {
      const shift = row.protection?.yearShift || 1;
      const deferredYear = draftPickYear + shift;
      // Keep one slot per team per draft. Existing obligations slide in
      // order until they reach a year the original team owns outright.
      const queue = db2.select().from(picksT).where(and(
        eq(picksT.saveId, state.saveId), eq(picksT.round, 1), eq(picksT.status, "OWNED"),
        eq(picksT.originalTeamId, row.originalTeamId),
      )).all().filter((p) => p.year >= deferredYear).sort((a, b) => a.year - b.year);
      db2.transaction((tx) => {
        let year = deferredYear;
        for (const pick of queue) {
          if (pick.year !== year || pick.holderTeamId === row.originalTeamId) break;
          year++;
          tx.update(picksT).set({ year }).where(eq(picksT.id, pick.id)).run();
        }
        const returned = queue.find((p) => p.year === year && p.holderTeamId === row.originalTeamId);
        if (returned) {
          tx.update(picksT).set({ year: draftPickYear, protection: null }).where(eq(picksT.id, returned.id)).run();
        } else {
          tx.insert(picksT).values({ ...row, id: `${state.saveId}:returned-${draftPickYear}-${origShort}`, holderTeamId: row.originalTeamId, protection: null }).run();
        }
        tx.update(picksT).set({ year: deferredYear, protection: null }).where(eq(picksT.id, row.id)).run();
      });
      const holderAbbr = state.teams.find((t) => t.id === row.holderTeamId.split(":").slice(1).join(":"))?.abbr ?? row.holderTeamId;
      const origAbbr = state.teams.find((t) => t.id === origShort)?.abbr ?? origShort;
      logEvent(state.saveId, "DRAFT", `保护条款生效：${origAbbr} 抽到第 ${slot} 顺位（前 ${row.protection?.x} 保护），选秀权归还原队；${holderAbbr} 顺延至 ${deferredYear} 年首轮（无保护）`, { pickId: row.id, slot });
    }
  }
  const pickHolder = (round: number, origShort: string): string => {
    const row = db2
      .select({ holder: picksT.holderTeamId })
      .from(picksT)
      .where(and(eq(picksT.saveId, state.saveId), eq(picksT.year, draftPickYear), eq(picksT.round, round), eq(picksT.originalTeamId, `${state.saveId}:${origShort}`)))
      .get();
    return row ? row.holder.split(":").slice(1).join(":") : origShort;
  };
  const round1Order = lotteryResult;
  const secondRound = order.map((t) => t.id);
  const draftOrder = [
    ...round1Order.map((id, i) => ({ pickNumber: i + 1, round: 1, holderTeamId: pickHolder(1, id), originalTeamId: id })),
    ...secondRound.map((id, i) => ({ pickNumber: i + 1, round: 2, holderTeamId: pickHolder(2, id), originalTeamId: id })),
  ];

  state.phase = "DRAFT";
  state.season = newSeason;
  state.currentDate = `${newSeason - 1}-06-25`;

  persistDraftOrder(state.saveId, draftOrder, lotteryResult, lotteryPool);
  if (toPending.length) {
    const ps = getPhaseState(state.saveId);
    db2.update(saves)
      .set({ phaseState: { ...ps, [`toPending:${newSeason}`]: toPending } as never, updatedAt: now() })
      .where(eq(saves.id, state.saveId))
      .run();
  }
  const generated = ensureDraftClass(state.saveId, state.seed, newSeason);
  if (generated > 0) result.notes.push(`已生成 ${generated} 人新秀池`);
  logEvent(state.saveId, "DRAFT", `选秀大会准备就绪：乐透抽签完成（${draftPickYear} 届）`, { lottery: round1Order.slice(0, 5), prospects: generated });
}

function draftClassOverrideFor(saveId: string, season: number): DraftClassOverride {
  const ps = getPhaseState(saveId);
  const overrides = (ps.draftClassTiers as Record<string, DraftClassOverride> | undefined) ?? {};
  return overrides[String(season)] ?? "AUTO";
}

export function getDraftClassInfo(saveId: string, draftYear?: number) {
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  const year = draftYear ?? upcomingDraftYear(save);
  // Persisted tier keys, prospect IDs and RNG salts use the rookie season;
  // callers use the calendar year of the draft, matching the pick assets.
  const classSeason = year + 1;
  const override = draftClassOverrideFor(saveId, classSeason);
  const profile = resolveDraftClassProfile(save.seed, classSeason, override);
  return { draftYear: year, override, tier: profile.tier, label: profile.label };
}

/** Choose a calendar-year class; the current class locks after the first pick. */
export function setDraftClassTier(saveId: string, rawTier: string, draftYear?: number) {
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  const value = String(rawTier).trim();
  const aliases: Record<string, DraftClassOverride> = {
    STRONG: "STRONG", BIG: "STRONG", 大年: "STRONG",
    NORMAL: "NORMAL", 普通: "NORMAL", 普通年: "NORMAL",
    WEAK: "WEAK", SMALL: "WEAK", 小年: "WEAK",
    AUTO: "AUTO", 自动: "AUTO", 随机: "AUTO",
  };
  const tier = aliases[value.toUpperCase()] ?? aliases[value];
  if (!tier) throw new EngineError("BAD_DRAFT_TIER", "新秀年份只能设为大年、普通年、小年或随机");
  const nextYear = upcomingDraftYear(save);
  const year = draftYear ?? nextYear;
  if (!Number.isInteger(year) || year < nextYear) throw new EngineError("BAD_DRAFT_YEAR", "不能修改已经结束的选秀年份");
  const classSeason = year + 1;
  const existing = getDb().select({ id: playersT.id }).from(playersT)
    .where(and(eq(playersT.saveId, saveId), eq(playersT.status, "PROSPECT"), eq(playersT.draftYear, classSeason))).all();
  if (existing.length > 0) {
    const exercised = getDb().select({ id: picksT.id }).from(picksT)
      .where(and(eq(picksT.saveId, saveId), eq(picksT.year, save.season - 1), eq(picksT.status, "EXERCISED"))).all();
    const canRegenerateCurrent = save.phase === "DRAFT" && classSeason === save.season && exercised.length === 0;
    if (!canRegenerateCurrent) throw new EngineError("DRAFT_CLASS_LOCKED", `${year} 届新秀已经生成，不能再修改档位`);
    getDb().delete(playersT).where(and(eq(playersT.saveId, saveId), eq(playersT.status, "PROSPECT"), eq(playersT.draftYear, classSeason))).run();
    clearProspectCache();
  }
  const ps = getPhaseState(saveId);
  const tiers = { ...((ps.draftClassTiers as Record<string, DraftClassOverride> | undefined) ?? {}) };
  if (tier === "AUTO") delete tiers[String(classSeason)];
  else tiers[String(classSeason)] = tier;
  getDb().update(saves).set({ phaseState: { ...ps, draftClassTiers: tiers } as never, updatedAt: now() }).where(eq(saves.id, saveId)).run();
  const info = getDraftClassInfo(saveId, year);
  logEvent(saveId, "DRAFT", `${year} 届新秀档位设为${info.label}`, { draftYear: year, tier });
  return info;
}

function upcomingDraftYear(save: SaveRow): number {
  return save.season - (save.phase === "DRAFT" ? 1 : 0);
}

/**
 * Ensure a scoutable draft class exists for the season. Real-data saves ship
 * without prospects — generate a deterministic 60-man class so the draft
 * actually acquires players instead of recording 60 skipped picks.
 */
function ensureDraftClass(saveId: string, seed: number, season: number): number {
  const db = getDb();
  const existing = db
    .select({ id: playersT.id })
    .from(playersT)
    .where(and(eq(playersT.saveId, saveId), eq(playersT.status, "PROSPECT"), eq(playersT.draftYear, season)))
    .all();
  if (existing.length > 0) return 0;

  const classInfo = getDraftClassInfo(saveId, season - 1);
  const prospects = generateDraftClass(seed, season, 60, { tier: classInfo.override });
  const src = {
    provider: "GENERATED",
    sourceUrl: null,
    retrievedAt: null,
    season: null,
    licenseNote: DEMO_LICENSE,
    status: "DEMO" as const,
    ratingVersion: RATING_VERSION,
  };
  db.transaction((tx) => {
    prospects.forEach((p, i) => {
      const rowId = `${saveId}:pros-${season}-${i + 1}`;
      tx.insert(playersT)
        .values({
          id: rowId,
          saveId,
          name: p.name,
          teamId: null,
          position: p.position,
          secondPosition: p.secondPosition,
          age: p.age,
          heightCm: p.heightCm,
          weightKg: p.weightKg,
          draftYear: season,
          draftRound: null,
          draftPick: null,
          yearsPro: 0,
          ratings: p.ratings,
          seasonStats: [],
          careerStats: [],
          contract: { type: "ROOKIE", years: [], birdRights: false, noTrade: false, option: null, signedSeason: season },
          status: "PROSPECT",
          role: "BENCH",
          satisfaction: 70,
          injury: null,
          development: {
            trajectory: "GROWING",
            growthLeft: Math.max(0, (p.ratings.potential ?? p.ratings.overall) - p.ratings.overall),
            lastDelta: 0,
            profile: p.development.profile,
          },
          tenure: 0,
          stamina: 1,
          lastGameDate: null,
          baselineStats: null,
          source: src,
        })
        .run();
      registerProspectRatings(rowId, p.ratings);
    });
  });
  return prospects.length;
}

function persistDraftOrder(saveId: string, order: { pickNumber: number; round: number; holderTeamId: string; originalTeamId: string }[], lottery: string[], lotteryPool: string[]) {
  const db = getDb();
  const existing = getPhaseState(saveId);
  db.update(saves)
    .set({ phaseState: { ...existing, draft: { order, lottery, lotteryPool } } as never, updatedAt: now() })
    .where(eq(saves.id, saveId))
    .run();
}

export function getPhaseState(saveId: string): Record<string, unknown> {
  const save = getSave(saveId);
  const phaseState = (save?.phaseState as Record<string, unknown>) ?? {};
  return phaseState.injuriesDisabled === undefined ? { ...phaseState, injuriesDisabled: true } : phaseState;
}

// ---------------------------------------------------------------------------
// Events / audit log
// ---------------------------------------------------------------------------

export function logEvent(saveId: string, category: string, message: string, payload?: Record<string, unknown>, opts: { godMode?: boolean; actor?: string } = {}) {
  const db = getDb();
  db.insert(eventsT)
    .values({
      id: uuid(),
      saveId,
      at: now(),
      category,
      godMode: opts.godMode ?? false,
      actor: opts.actor ?? "USER",
      message,
      payload: payload ?? null,
    })
    .run();
}

export function getEvents(saveId: string, limit = 200, category?: string) {
  const db = getDb();
  const q = db.select().from(eventsT).where(eq(eventsT.saveId, saveId)).orderBy(desc(eventsT.at)).limit(limit);
  const rows = q.all();
  return category ? rows.filter((r) => r.category === category) : rows;
}

// ---------------------------------------------------------------------------
// Trades
// ---------------------------------------------------------------------------

function toTradeTeam(saveId: string, teamId: string): TradeTeam {
  const db = getDb();
  const team = db.select().from(teamsT).where(eq(teamsT.id, `${saveId}:${teamId}`)).get();
  if (!team) throw new EngineError("NO_TEAM", "球队不存在");
  const roster = db.select().from(playersT).where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, `${saveId}:${teamId}`))).all();
  const picks = db.select().from(picksT).where(and(eq(picksT.saveId, saveId), eq(picksT.holderTeamId, `${saveId}:${teamId}`))).all();
  const tp: TradePlayer[] = roster
    .filter((p) => p.status === "ACTIVE" || p.status === "INJURED")
    .map((p) => ({
      id: p.id.split(":").slice(1).join(":"),
      name: p.name,
      teamId: teamId,
      position: p.position,
      age: p.age,
      yearsPro: p.yearsPro,
      ratings: p.ratings,
      contract: p.contract,
      status: p.status,
      role: p.role,
      satisfaction: p.satisfaction,
    }));
  const tk: TradePick[] = picks.map((p) => ({
    id: p.id.split(":").slice(1).join(":"),
    year: p.year,
    round: p.round,
    originalTeamId: p.originalTeamId.split(":").slice(1).join(":"),
    holderTeamId: teamId,
    status: p.status,
    protection: p.protection,
  }));
  return {
    id: teamId,
    abbr: team.abbr,
    players: tp,
    picks: tk,
    aiPhase: team.aiPhase as TradeTeam["aiPhase"],
    aiRisk: team.aiRisk,
    deadMoney: deadCapHit(saveId, teamId),
  };
}

export function validateTradeOnServer(saveId: string, parties: TradeParty[]) {
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  refreshAiPhases(saveId);
  const teams = parties.map((p) => toTradeTeam(saveId, p.teamId));
  return validateTrade({ saveId, parties }, teams, save.season, { phase: save.phase, date: save.currentDate });
}

export function getAiTradeFeedback(saveId: string, parties: TradeParty[]) {
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  refreshAiPhases(saveId);
  const teams = parties.map((p) => toTradeTeam(saveId, p.teamId));
  const aiParties = parties.filter((p) => p.teamId !== parties[0].teamId);
  return aiParties.map((p) => ({
    teamId: p.teamId,
    verdict: aiEvaluateTrade(p, { saveId, parties }, teams, save.season, { phase: save.phase, date: save.currentDate }),
  }));
}

/**
 * 征集报价（NBA 2K 式询价）：用户只指定送出的资产，联盟中每支感兴趣的球队
 * 回报一份具体的、已经过规则校验与对方 GM 意愿评估的报价。确定性：同一存档
 * 种子 + 同一送出包 → 相同报价列表。
 */
export function requestTradeOffers(saveId: string, gives: { kind: "PLAYER" | "PICK"; id: string }[]) {
  const db = getDb();
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  refreshAiPhases(saveId);
  const phaseState = getPhaseState(saveId);
  const userTeamId = phaseState.userTeamId as string | undefined;
  if (!userTeamId) throw new EngineError("NO_TEAM", "请先选择执教球队");
  const userShort = userTeamId.split(":").pop()!;

  const teamRows = db.select().from(teamsT).where(eq(teamsT.saveId, saveId)).all();
  const teams = teamRows.map((t) => toTradeTeam(saveId, t.id.split(":").slice(1).join(":")));
  const userTeam = teams.find((t) => t.id === userShort);
  if (!userTeam) throw new EngineError("NO_TEAM", "球队不存在");

  const players = gives
    .filter((a) => a.kind === "PLAYER")
    .map((a) => {
      const p = userTeam.players.find((x) => x.id === a.id);
      if (!p) throw new EngineError("NOT_OWNED", "送出的球员不在你的阵容中");
      return p;
    });
  const picks = gives
    .filter((a) => a.kind === "PICK")
    .map((a) => {
      const pk = userTeam.picks.find((x) => x.id === a.id);
      if (!pk || pk.status !== "OWNED") throw new EngineError("PICK_NOT_OWNED", "送出的选秀权不归你持有");
      return pk;
    });
  const noTrade = players.filter((p) => p.contract.noTrade);
  if (noTrade.length > 0) {
    throw new EngineError("NO_TRADE_CLAUSE", `包含不可交易球员：${noTrade.map((p) => p.name).join("、")}`);
  }
  if (players.length + picks.length === 0) {
    throw new EngineError("EMPTY_OFFER", "请先选择要送出的球员或选秀权");
  }

  const offers = generateTradeOffers(userShort, { players, picks }, teams, save.season, save.seed, 6, { phase: save.phase, date: save.currentDate });

  const labelFor = (teamShortId: string, a: { kind: "PLAYER" | "PICK"; id: string }) => {
    const t = teams.find((x) => x.id === teamShortId);
    if (!t) return a.id;
    if (a.kind === "PLAYER") return t.players.find((p) => p.id === a.id)?.name ?? a.id;
    const pk = t.picks.find((p) => p.id === a.id);
    return pk ? `${pk.year} ${pk.round === 1 ? "首轮" : "次轮"}签` : a.id;
  };

  const createdOn = save.currentDate;
  const createdPhase = save.phase;
  const existing = (phaseState.tradeNegotiations as TradeNegotiation[] | undefined) ?? [];
  const negotiations: TradeNegotiation[] = [];
  const userGiveRefs = gives.map((a) => ({ kind: a.kind, id: a.id } as OfferAssetRef));

  offers.map((o) => {
    const negotiationId = `tn-${hashSeed(`${saveId}:${save.season}:${userShort}:${o.teamId}:${gives.map((a) => `${a.kind}:${a.id}`).sort().join("|")}`).toString(36)}`;
    const previous = existing.find((n) => n.id === negotiationId);
    const negotiation: TradeNegotiation = previous && liveNegotiation(previous, teams, createdOn)
      ? previous
      : {
          id: negotiationId,
          fromTeam: o.teamId,
          userTeam: userShort,
          opening: { gives: userGiveRefs, receives: o.gives },
          userGives: userGiveRefs,
          aiGives: o.gives,
          round: 1,
          maxRounds: 3,
          status: "OPEN",
          createdOn,
          createdPhase,
          expiresOn: isoAddDays(createdOn, 4),
          lastVerdict: o.verdict,
          history: [],
        };
    negotiations.push(negotiation);
    return negotiation;
  });

  // Trade Finder is a durable conversation, not a one-shot JSON response.
  // Keep current negotiations and replace only the deterministic IDs returned
  // by this query so a repeated read is idempotent.
  const ids = new Set(negotiations.map((n) => n.id));
  // Keep a bounded conversation cache; the full audit trail remains in events.
  const merged = [...existing.filter((n) => !ids.has(n.id)), ...negotiations].slice(-48);
  db.update(saves)
    .set({ phaseState: { ...phaseState, tradeNegotiations: merged } as never, updatedAt: now() })
    .where(eq(saves.id, saveId))
    .run();

  logEvent(
    saveId,
    "TRADE",
    `发起询价：送出 ${gives.map((a) => labelFor(userShort, a)).join("、")}；${offers.length} 支球队给出报价`,
    { gives, offerCount: offers.length, negotiationIds: negotiations.map((n) => n.id) },
  );

  return {
    offers: offers.map((o) => {
      const t = teams.find((x) => x.id === o.teamId)!;
      return {
        ...o,
        negotiationId: negotiations.find((n) => n.fromTeam === o.teamId)?.id,
        status: negotiations.find((n) => n.fromTeam === o.teamId)?.status,
        round: negotiations.find((n) => n.fromTeam === o.teamId)?.round,
        maxRounds: negotiations.find((n) => n.fromTeam === o.teamId)?.maxRounds,
        teamLabel: t.abbr,
        givesLabeled: o.gives.map((a) => ({ kind: a.kind, id: a.id, label: labelFor(o.teamId, a) })),
      };
    }),
  };
}

export type TradeNegotiationStatus = "OPEN" | "READY" | "ACCEPTED" | "REJECTED" | "EXPIRED";

export interface TradeNegotiationTurn {
  round: number;
  userGives: OfferAssetRef[];
  aiGives: OfferAssetRef[];
  legal: boolean;
  verdict?: ReturnType<typeof aiEvaluateTrade>;
  at: string;
}

export interface TradeNegotiation {
  id: string;
  fromTeam: string;
  userTeam: string;
  userGives: OfferAssetRef[];
  aiGives: OfferAssetRef[];
  round: number;
  maxRounds: number;
  status: TradeNegotiationStatus;
  createdOn: string;
  createdPhase: string;
  expiresOn: string;
  lastVerdict?: ReturnType<typeof aiEvaluateTrade>;
  history: TradeNegotiationTurn[];
  opening?: { gives: OfferAssetRef[]; receives: OfferAssetRef[] };
}

type LabeledTradeNegotiation = TradeNegotiation & {
  fromTeamLabel: string;
  userGivesNames: string[];
  aiGivesNames: string[];
  userReceivesNames: string[];
};

function negotiationAssets(value: unknown): OfferAssetRef[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((a): a is { kind?: string; id?: unknown } => !!a && typeof a === "object")
    .map((a) => ({ kind: a.kind === "PICK" ? ("PICK" as const) : ("PLAYER" as const), id: String(a.id ?? "") }))
    .filter((a) => a.id.length > 0);
}

function tradeNegotiationTeams(saveId: string): { save: SaveRow; teams: TradeTeam[]; userTeam: TradeTeam; userShort: string } {
  const db = getDb();
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  refreshAiPhases(saveId);
  const userFull = String(getPhaseState(saveId).userTeamId ?? "");
  const userShort = stripId(userFull);
  const teams = db.select().from(teamsT).where(eq(teamsT.saveId, saveId)).all().map((t) => toTradeTeam(saveId, stripId(t.id)));
  const userTeam = teams.find((t) => t.id === userShort);
  if (!userTeam) throw new EngineError("NO_TEAM", "请先选择执教球队");
  return { save, teams, userTeam, userShort };
}

function tradeAssetLabel(teams: TradeTeam[], teamId: string, asset: OfferAssetRef): string {
  const team = teams.find((t) => t.id === teamId);
  if (!team) return asset.id;
  if (asset.kind === "PLAYER") return team.players.find((p) => p.id === asset.id)?.name ?? asset.id;
  const pick = team.picks.find((p) => p.id === asset.id);
  return pick ? `${pick.year} 年${pick.round === 1 ? "首轮" : "次轮"}签` : asset.id;
}

function persistTradeNegotiations(saveId: string, values: TradeNegotiation[]) {
  const db = getDb();
  db.update(saves)
    .set({ phaseState: { ...getPhaseState(saveId), tradeNegotiations: values } as never, updatedAt: now() })
    .where(eq(saves.id, saveId))
    .run();
}

function liveNegotiation(item: TradeNegotiation, teams: TradeTeam[], date: string) {
  if (item.expiresOn < date || !["OPEN", "READY"].includes(item.status)) return false;
  const owns = (id: string, assets: OfferAssetRef[]) => {
    const team = teams.find((t) => t.id === id);
    return team && assets.every((asset) => asset.kind === "PLAYER"
      ? team.players.some((p) => p.id === asset.id)
      : team.picks.some((p) => p.id === asset.id && p.status === "OWNED"));
  };
  return owns(item.userTeam, item.userGives) && owns(item.fromTeam, item.aiGives);
}

function negotiationView(saveId: string, values: TradeNegotiation[]): LabeledTradeNegotiation[] {
  if (!values.length) return [];
  const { teams, save } = tradeNegotiationTeams(saveId);
  return values.map((n) => {
    const expired = (n.status === "OPEN" || n.status === "READY") && !liveNegotiation(n, teams, save.currentDate);
    const status = expired ? "EXPIRED" as const : n.status;
    const partner = teams.find((t) => t.id === n.fromTeam);
    return {
      ...n,
      status,
      fromTeamLabel: partner?.abbr ?? n.fromTeam,
      userGivesNames: n.userGives.map((a) => tradeAssetLabel(teams, n.userTeam, a)),
      aiGivesNames: n.aiGives.map((a) => tradeAssetLabel(teams, n.fromTeam, a)),
      userReceivesNames: n.aiGives.map((a) => tradeAssetLabel(teams, n.fromTeam, a)),
    };
  });
}

/** List active and recently closed Trade Finder conversations with labels. */
export function listTradeNegotiations(saveId: string): LabeledTradeNegotiation[] {
  const values = (getPhaseState(saveId).tradeNegotiations as TradeNegotiation[] | undefined) ?? [];
  const today = getSave(saveId)?.currentDate ?? "";
  return negotiationView(saveId, values).filter((n) => n.status !== "EXPIRED" || n.expiresOn >= today);
}

function loadNegotiation(saveId: string, id: string): { save: SaveRow; all: TradeNegotiation[]; item: TradeNegotiation; teams: TradeTeam[]; userTeam: TradeTeam; userShort: string } {
  const ctx = tradeNegotiationTeams(saveId);
  const all = (getPhaseState(saveId).tradeNegotiations as TradeNegotiation[] | undefined) ?? [];
  const item = all.find((n) => n.id === id);
  if (!item) throw new EngineError("NO_NEGOTIATION", "交易谈判不存在或已清理");
  if (["OPEN", "READY"].includes(item.status) && !liveNegotiation(item, ctx.teams, ctx.save.currentDate)) {
    item.status = "EXPIRED";
    persistTradeNegotiations(saveId, all);
    logEvent(saveId, "TRADE", `${item.fromTeam} 撤回谈判报价（已过期）`, { negotiationId: id });
    throw new EngineError("NEGOTIATION_EXPIRED", "这份报价已过期，对方撤回了谈判");
  }
  if (!["OPEN", "READY"].includes(item.status)) throw new EngineError("NEGOTIATION_CLOSED", "这轮谈判已经结束");
  return { save: ctx.save, all, item, teams: ctx.teams, userTeam: ctx.userTeam, userShort: ctx.userShort };
}

function negotiationParties(item: TradeNegotiation, userGives: OfferAssetRef[], aiGives: OfferAssetRef[]): TradeParty[] {
  return [
    { teamId: item.userTeam, gives: userGives, receives: aiGives },
    { teamId: item.fromTeam, gives: aiGives, receives: userGives },
  ];
}

/**
 * Submit a user counter. The engine validates the new package and asks the
 * partner GM again. A legal accepted counter becomes READY; a rejected one
 * consumes one of three rounds and remains OPEN for another explicit counter.
 */
export function counterTradeNegotiation(saveId: string, negotiationId: string, input: { gives: OfferAssetRef[]; receives: OfferAssetRef[] }) {
  const { save, all, item, teams } = loadNegotiation(saveId, negotiationId);
  const userGives = negotiationAssets(input.gives);
  const aiGives = negotiationAssets(input.receives);
  if (!userGives.length || !aiGives.length) throw new EngineError("EMPTY_COUNTER", "谈判报价必须包含你送出的资产和你要的资产");
  const parties = negotiationParties(item, userGives, aiGives);
  const validation = validateTrade({ saveId, parties }, teams, save.season, { phase: save.phase, date: save.currentDate });
  if (!validation.legal) {
    return { negotiationId, status: item.status, round: item.round, maxRounds: item.maxRounds, accepted: false as const, validation, verdict: null };
  }
  const verdict = aiEvaluateTrade(parties[1], { saveId, parties }, teams, save.season, { phase: save.phase, date: save.currentDate });
  const turn: TradeNegotiationTurn = { round: item.round, userGives, aiGives, legal: true, verdict, at: now() };
  item.opening ??= { gives: item.userGives, receives: item.aiGives };
  item.userGives = userGives;
  item.aiGives = aiGives;
  item.lastVerdict = verdict;
  item.history = [...(item.history ?? []), turn].slice(-3);
  if (verdict.accept) {
    item.status = "READY";
    persistTradeNegotiations(saveId, all);
    logEvent(saveId, "TRADE", `${item.fromTeam} 接受了第 ${item.round} 轮交易谈判，等待最终确认`, { negotiationId, round: item.round, verdict });
    return { negotiationId, status: item.status, round: item.round, maxRounds: item.maxRounds, accepted: true as const, validation, verdict };
  }
  item.round += 1;
  if (item.round > item.maxRounds) {
    item.status = "REJECTED";
    item.round = item.maxRounds;
  }
  persistTradeNegotiations(saveId, all);
  logEvent(saveId, "TRADE", `${item.fromTeam} 拒绝第 ${turn.round} 轮谈判：${verdict.feedback}`, { negotiationId, round: turn.round, verdict });
  return {
    negotiationId,
    status: item.status,
    round: item.round,
    maxRounds: item.maxRounds,
    accepted: false as const,
    validation,
    verdict,
    counterRequest: item.status === "OPEN"
      ? `${verdict.counterGuidance ?? "对方要求调整球员或选秀权组合。"} 还可以再谈 ${item.maxRounds - item.round + 1} 轮。`
      : "对方结束了谈判。",
  };
}

/** Accept a READY or initial Trade Finder offer after a fresh validation. */
export function acceptTradeNegotiation(saveId: string, negotiationId: string) {
  const { save, all, item, teams } = loadNegotiation(saveId, negotiationId);
  const parties = negotiationParties(item, item.userGives, item.aiGives);
  // A live offer may be answered after the February deadline, but never during
  // playoffs. Validate against the current phase and use the deadline date only
  // for that narrow post-deadline regular-season grace period.
  const lateRegularSeason = save.phase === "REGULAR_SEASON" && save.currentDate > `${save.season}-02-06`;
  const validation = validateTrade({ saveId, parties }, teams, save.season, {
    phase: save.phase,
    date: lateRegularSeason ? `${save.season}-02-06` : save.currentDate,
  });
  if (!validation.legal) {
    item.status = "REJECTED";
    persistTradeNegotiations(saveId, all);
    logEvent(saveId, "TRADE", `Trade Finder 谈判失效：${validation.issues.find((i) => i.severity === "BLOCKER")?.message ?? "交易条件已变化"}`, { negotiationId });
    return { negotiationId, accepted: false as const, status: item.status, validation, reason: "交易条件已变化，谈判结束" };
  }
  const verdict = aiEvaluateTrade(parties[1], { saveId, parties }, teams, save.season, { phase: save.phase, date: save.currentDate });
  if (!verdict.accept) {
    item.status = "OPEN";
    item.lastVerdict = verdict;
    persistTradeNegotiations(saveId, all);
    return { negotiationId, accepted: false as const, status: item.status, validation, verdict, reason: verdict.feedback };
  }
  return getDb().transaction(() => {
    const exec = executeTrade(saveId, parties, { note: "完成 Trade Finder 谈判", allowPostDeadline: lateRegularSeason });
    if (!exec.executed) return { negotiationId, accepted: false as const, status: item.status, validation, verdict, reason: "执行失败" };
    item.status = "ACCEPTED";
    item.lastVerdict = verdict;
    const traded = new Set([...item.userGives, ...item.aiGives].map((a) => a.id));
    const withdrawn: string[] = [];
    for (const rival of all) {
      if (rival.id === item.id || !liveNegotiation(rival, teams, save.currentDate)) continue;
      if ([...rival.userGives, ...rival.aiGives].some((a) => traded.has(a.id))) {
        rival.status = "EXPIRED";
        withdrawn.push(rival.fromTeam);
      }
    }
    persistTradeNegotiations(saveId, all);
    logEvent(saveId, "TRADE", `完成与 ${item.fromTeam} 的 Trade Finder 谈判`, { negotiationId, round: item.round, verdict, withdrawn });
    return { negotiationId, accepted: true as const, status: item.status, validation, verdict, withdrawn };
  });
}

export function rejectTradeNegotiation(saveId: string, negotiationId: string) {
  const { all, item } = loadNegotiation(saveId, negotiationId);
  item.status = "REJECTED";
  persistTradeNegotiations(saveId, all);
  logEvent(saveId, "TRADE", `拒绝 ${item.fromTeam} 的 Trade Finder 谈判`, { negotiationId, round: item.round });
  return { negotiationId, rejected: true as const, status: item.status };
}

/** Execute a validated trade (or force it via God Mode). */
export function executeTrade(saveId: string, parties: TradeParty[], opts: { godMode?: boolean; force?: boolean; note?: string; allowPostDeadline?: boolean } = {}) {
  const db = getDb();
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  refreshAiPhases(saveId);
  // Trade window: open during REGULAR_SEASON until the Feb-6 deadline, and
  // again through DRAFT/FREE_AGENCY/OFFSEASON. Closed during PLAYOFFS.
  // `allowPostDeadline` is an INTERNAL flag — set only by engine-side callers
  // (AI trade market, inbound-offer acceptance). It must never be reachable
  // from request bodies; the `note` field is cosmetic and carries no
  // permission.
  if (!opts.godMode && !opts.allowPostDeadline) {
    if (save.phase === "PLAYOFFS") {
      return { executed: false as const, validation: { legal: false, issues: [{ code: "WINDOW", severity: "BLOCKER" as const, message: "季后赛期间交易窗口关闭" }], salaryCheck: [] } };
    }
    if (save.phase === "REGULAR_SEASON" && save.currentDate > `${save.season}-02-06`) {
      return { executed: false as const, validation: { legal: false, issues: [{ code: "WINDOW", severity: "BLOCKER" as const, message: "交易截止日已过（2 月 6 日），本赛季交易窗口关闭" }], salaryCheck: [] } };
    }
  }
  const teams = parties.map((p) => toTradeTeam(saveId, p.teamId));
  // The deadline market fires on the first sim day on/after Feb 6 — validate
  // it as-of the deadline so the WINDOW rule doesn't kill legitimate market
  // trades (they already ran inside the real window).
  const validationNow = opts.allowPostDeadline
    ? { phase: save.phase, date: `${save.season}-02-06` }
    : { phase: save.phase, date: save.currentDate };
  const validation = validateTrade({ saveId, parties }, teams, save.season, validationNow);
  if (!validation.legal && !(opts.godMode && opts.force)) {
    return { executed: false as const, validation };
  }
  if (opts.godMode && !validation.legal) {
    logEvent(saveId, "GOD", `GOD MODE：跳过交易规则校验强制成交`, { validation: validation.issues }, { godMode: true });
  }

  const aiFeedback = getAiTradeFeedback(saveId, parties);

  db.transaction((tx) => {
    // Each asset a party gives goes to exactly one receiving party. Build the
    // assignment map first (assetId -> new owning teamId).
    const assignments = new Map<string, string>();
    for (const party of parties) {
      for (const asset of party.receives) {
        const from = parties.find((p) => p.gives.some((g) => g.id === asset.id));
        if (from && from.teamId !== party.teamId) assignments.set(asset.id, party.teamId);
        else if (from) {
          // Team gave the asset to itself (e.g. pick swap flavor) — keep owner.
          assignments.set(asset.id, party.teamId);
        }
      }
    }
    for (const [assetId, teamId] of assignments) {
      tx.update(playersT).set({ teamId: `${saveId}:${teamId}` }).where(eq(playersT.id, `${saveId}:${assetId}`)).run();
      tx.update(picksT).set({ holderTeamId: `${saveId}:${teamId}` }).where(eq(picksT.id, `${saveId}:${assetId}`)).run();
    }

    // Roles & satisfaction adjustments after trade
    const movedIds = new Set(assignments.keys());
    for (const party of parties) {
      const roster = tx.select().from(playersT).where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, `${saveId}:${party.teamId}`))).all();
      const sorted = [...roster].sort((a, b) => b.ratings.overall - a.ratings.overall);
      sorted.forEach((p, i) => {
        const role = roleForRank(p.ratings.overall, i);
        // Fresh-start bump: a player who just moved wanted out or wanted a
        // new scene — morale rebounds toward ~60. Staying players take the
        // role-shuffle hit instead.
        const newSat = movedIds.has(p.id.split(":").slice(1).join(":"))
          ? Math.min(95, Math.max(p.satisfaction, 55))
          : Math.max(20, Math.min(95, p.satisfaction - (p.role !== role ? 6 : 0)));
        tx.update(playersT).set({ role, satisfaction: newSat }).where(eq(playersT.id, p.id)).run();
      });
    }
  });

  const summary = parties
    .map((p) => {
      const t = teams.find((x) => x.id === p.teamId)!;
      const names = p.gives.map((a) => a.kind === "PLAYER" ? teams.find((x) => x.id === p.teamId)?.players.find((pl) => pl.id === a.id)?.name : teams.find((x) => x.id === p.teamId)?.picks.find((pk) => pk.id === a.id)?.year + " 年签").filter(Boolean);
      return `${t.abbr} 送出 ${names.join("、") || "无"}`;
    })
    .join("；");
  logEvent(saveId, "TRADE", `交易完成：${summary}${opts.note ? `（${opts.note}）` : ""}`, { parties, validation, aiFeedback }, { godMode: opts.godMode });
  return { executed: true as const, validation, aiFeedback };
}

// ---------------------------------------------------------------------------
// Chemistry
// ---------------------------------------------------------------------------

export function getChemistry(saveId: string, teamId: string) {
  return coachingChemistry(saveId, teamId).chemistry;
}

function coachingChemistry(saveId: string, teamId: string) {
  const db = getDb();
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  const roster = db.select().from(playersT).where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, `${saveId}:${teamId}`))).all();
  const chemPlayers = roster.filter((p) => p.status === "ACTIVE" || p.status === "INJURED").map((p) => ({
    id: p.id,
    position: p.position as never,
    ratings: p.ratings,
    role: p.role as never,
    age: p.age,
    tenure: p.tenure,
    satisfaction: p.satisfaction,
    contractEnd: p.contract.years.length ? p.contract.years[p.contract.years.length - 1].season : save.season,
  }));
  const team = db.select().from(teamsT).where(eq(teamsT.id, `${saveId}:${teamId}`)).get();
  const record = regularSeasonRecords(saveId, save.season).get(`${saveId}:${teamId}`);
  const gamesPlayed = record ? record.wins + record.losses : (team?.wins ?? 0) + (team?.losses ?? 0);
  const chemistry = computeChemistry(chemPlayers, { season: save.season, gamesPlayed, lastSeasonWins: null });
  const scheme = save.phaseState?.userTeamId === `${saveId}:${teamId}` ? activeScheme(save.phaseState.gm as GmCareer | undefined) : null;
  const bonus = schemeBonus(scheme, chemPlayers, chemistry.overall);
  chemistry.overall += bonus;
  return { chemistry, bonus };
}

// ---------------------------------------------------------------------------
// Draft
// ---------------------------------------------------------------------------

export function scoutUpcomingClass(saveId: string) {
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  if (save.phase === "DRAFT") return getDraftBoard(saveId);
  const season = save.season + 1;
  const { override } = getDraftClassInfo(saveId, save.season);
  return generateDraftClass(save.seed, season, 60, { tier: override }).map((p, index) => {
    const id = `pros-${season}-${index + 1}`;
    return {
      id, name: p.name, position: p.position, age: p.age, heightCm: p.heightCm, weightKg: p.weightKg,
      ratings: p.ratings, scouting: generateScoutingReport(`${saveId}:${id}`, save.seed, p.ratings, p.position),
    };
  });
}

const workoutLimit = 5;

function workoutsFor(save: SaveRow) {
  const year = upcomingDraftYear(save);
  const saved = save.phaseState?.workouts as { year: number; ids: string[] } | undefined;
  return saved?.year === year ? saved : { year, ids: [] };
}

export function getScoutingBoard(saveId: string) {
  const save = gmSave(saveId);
  const { year, ids } = workoutsFor(save);
  const prospects = scoutUpcomingClass(saveId).map(p => {
    const { floor, ceiling } = p.scouting;
    const { id, name, position, age, ratings } = p;
    const style = ratings.threePoint >= 74 ? "外线射手" : ratings.playmaking >= 74 ? "持球发起"
      : ratings.rebounding >= 74 ? "篮板型内线" : ratings.finishing >= 70 ? "突破攻框" : "团队拼图";
    const bio = { id, name, position, age, style, floor, ceiling };
    if (!ids.includes(id)) return { ...bio, scouted: false as const };
    const risks = [...p.scouting.weaknesses];
    const big = position === "C" || position === "PF";
    if ((big ? ratings.interiorD : ratings.perimeterD) < 65) risks.push(big ? "禁区保护偏弱" : "单防容易失位");
    const bmi = p.weightKg / ((p.heightCm / 100) ** 2);
    if (bmi < 21 || bmi > 27) risks.push("体型偏离常规，需复查负荷与伤病风险");
    return { ...bio, scouted: true as const, ratings, scouting: { ...p.scouting, weaknesses: risks } };
  }).sort((a, b) => b.ceiling + b.floor - a.ceiling - a.floor || a.name.localeCompare(b.name));
  return { year, remaining: workoutLimit - ids.length, prospects };
}

export function scoutProspect(saveId: string, playerId: string) {
  getDb().transaction(tx => {
    const save = gmSave(saveId);
    const workouts = workoutsFor(save);
    const player = scoutUpcomingClass(saveId).find(p => p.id === playerId);
    if (!player) throw new EngineError("STALE", "这名新秀已离开本届选秀池。");
    if (workouts.ids.includes(playerId)) return;
    if (workouts.ids.length >= workoutLimit) throw new EngineError("LIMIT", "本届 5 次试训已用完。");
    workouts.ids.push(playerId);
    tx.update(saves).set({ phaseState: { ...save.phaseState, workouts }, updatedAt: now() }).where(eq(saves.id, saveId)).run();
    logEvent(saveId, "DRAFT", "完成试训 · " + player.name, { playerId, year: workouts.year });
  });
}

export function getDraftBoard(saveId: string) {
  const db = getDb();
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  // Self-heal saves that entered the draft before classes were generated
  // (e.g. the 5-year playthrough save): materialize the class lazily.
  if (save.phase === "DRAFT") ensureDraftClass(saveId, save.seed, save.season);
  const prospects = db.select().from(playersT).where(and(eq(playersT.saveId, saveId), eq(playersT.status, "PROSPECT"), eq(playersT.draftYear, save.season))).all();
  return prospects.map((p) => ({
    id: p.id.split(":").slice(1).join(":"),
    name: p.name,
    position: p.position,
    age: p.age,
    heightCm: p.heightCm,
    weightKg: p.weightKg,
    ratings: p.ratings,
    scouting: generateScoutingReport(p.id, save.seed, p.ratings, p.position),
    source: p.source,
  }));
}

export function getDraftOrder(saveId: string) {
  const ps = getPhaseState(saveId);
  const draft = ps.draft as { order?: { pickNumber: number; round: number; holderTeamId: string; originalTeamId?: string }[]; lottery?: string[]; worst14?: string[]; lotteryPool?: string[] } | undefined;
  const save = getSave(saveId);
  if (!save || !draft?.order) return [];
  const picks = getDb().select().from(picksT).where(and(eq(picksT.saveId, saveId), eq(picksT.year, save.season - 1))).all();
  return draft.order.map((slot) => {
    const pick = picks.find((p) => p.round === slot.round && p.originalTeamId === `${saveId}:${slot.originalTeamId ?? slot.holderTeamId}`);
    return pick ? { ...slot, holderTeamId: pick.holderTeamId.split(":").slice(1).join(":") } : slot;
  });
}

export function getDraftPackages(saveId: string) {
  const save = gmSave(saveId);
  if (save.phase !== "DRAFT") return [];
  const picks = getDb().select().from(picksT).where(eq(picksT.saveId, saveId)).all().map(p => ({
    ...p, id: stripId(p.id), holderTeamId: stripId(p.holderTeamId), originalTeamId: stripId(p.originalTeamId),
  }));
  const year = save.season - 1;
  const clock = 1 + picks.filter(p => p.year === year && p.status === "EXERCISED").length;
  const draft = save.phaseState?.draft as { lastTrade?: number } | undefined;
  if (draft?.lastTrade === clock) return [];
  return draftPackages(getDraftOrder(saveId), picks, year, stripId(String(save.phaseState?.userTeamId)), clock);
}

export function acceptDraftPackage(saveId: string, id: string) {
  return getDb().transaction(tx => {
    const offer = getDraftPackages(saveId).find(pkg => pkg.id === id);
    if (!offer) throw new EngineError("STALE", "该签位报价已过期，请查看最新顺位。");
    const result = executeTrade(saveId, offer.parties);
    if (!result.executed) throw new EngineError("INVALID", result.validation.issues.map(i => i.message).join("；"));
    const phase = getPhaseState(saveId);
    const draft = { ...(phase.draft as Record<string, unknown>), lastTrade: offer.clock };
    tx.update(saves).set({ phaseState: { ...phase, draft }, updatedAt: now() }).where(eq(saves.id, saveId)).run();
    return "与 " + offer.partner + " 成交 · 送出 " + offer.give + "，得到 " + offer.receive;
  });
}

/** One draft pick: user team chooses a prospect; AI teams auto-pick when simulated. */
export function makeDraftPick(saveId: string, opts: { prospectId?: string; simulateAll?: boolean; untilUser?: boolean; godMode?: boolean }) {
  const db = getDb();
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  if (save.phase !== "DRAFT") throw new EngineError("WRONG_PHASE", "当前不在选秀阶段");
  ensureDraftClass(saveId, save.seed, save.season);
  const order = getDraftOrder(saveId);
  // Picks matched to this draft carry the season just completed (see the draft
  // transition above); the prospect class is labelled with the new season.
  const draftPickYear = save.season - 1;
  const donePicks = db.select().from(picksT).where(and(eq(picksT.saveId, saveId), eq(picksT.year, draftPickYear), eq(picksT.status, "EXERCISED"))).all();
  const doneCount = donePicks.length;
  const nextSlot = order[doneCount];
  if (!nextSlot) throw new EngineError("DRAFT_DONE", "本届选秀已完成");

  const picked: { pickNumber: number; round: number; teamId: string; prospect: string | null }[] = [];

  // Mark exactly the pick ROW this slot represents. When a holder owns two
  // same-round picks (its own + a traded one), matching on holder alone marks
  // whichever comes first — the original team disambiguates.
  const markPickUsed = (tx: Parameters<Parameters<typeof db.transaction>[0]>[0], slot: { pickNumber: number; round: number; holderTeamId: string; originalTeamId?: string }) => {
    const rows = tx
      .select()
      .from(picksT)
      .where(and(eq(picksT.saveId, saveId), eq(picksT.year, draftPickYear), eq(picksT.round, slot.round), eq(picksT.holderTeamId, `${saveId}:${slot.holderTeamId}`), eq(picksT.status, "OWNED")))
      .all();
    const target =
      (slot.originalTeamId ? rows.find((r) => r.originalTeamId === `${saveId}:${slot.originalTeamId}`) : undefined) ?? rows[0];
    if (target) tx.update(picksT).set({ status: "EXERCISED", resolved: `${slot.pickNumber}` }).where(eq(picksT.id, target.id)).run();
  };

  const performPick = (slot: { pickNumber: number; round: number; holderTeamId: string; originalTeamId?: string }, prospectId: string | null) => {
    const teamId = slot.holderTeamId;
    const prospects = db.select().from(playersT).where(and(eq(playersT.saveId, saveId), eq(playersT.status, "PROSPECT"), eq(playersT.draftYear, save.season))).all();
    let chosen = prospectId ? prospects.find((p) => p.id === `${saveId}:${prospectId}`) : null;
    if (prospectId && !chosen) throw new EngineError("NO_PROSPECT", "这名新秀已被选走，请刷新选秀板");
    if (!chosen) {
      const roster = db.select().from(playersT).where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, `${saveId}:${teamId}`))).all();
      const avail = prospects.map((p) => ({
        id: p.id.split(":").slice(1).join(":"),
        name: p.name,
        position: p.position,
        age: p.age,
        heightCm: p.heightCm,
        weightKg: p.weightKg,
        ratings: p.ratings,
        scouting: generateScoutingReport(p.id, save.seed, p.ratings, p.position),
        draftYear: p.draftYear ?? save.season,
      })) as DraftProspect[];
      for (const a of avail) registerProspectRatings(`${saveId}:${a.id}`, a.ratings as never);
      const best = aiDraftPick(avail, roster.map((r) => r.position), save.seed, `aidraft:${save.season}:${slot.pickNumber}`);
      chosen = prospects.find((p) => p.id === `${saveId}:${best?.id}`);
    }
    if (!chosen) {
      // No prospect available (real-data saves ship without a scout-rated
      // draft class): record the pick as skipped so the draft still completes
      // and the offseason can advance — never fabricate a player.
      db.transaction((tx) => markPickUsed(tx, slot));
      picked.push({ pickNumber: slot.pickNumber, round: slot.round, teamId, prospect: null });
      return;
    }
    const contract = prospectRookieContract(slot.pickNumber, slot.round, save.season);
    db.transaction((tx) => {
      tx.update(playersT)
        .set({
          teamId: `${saveId}:${teamId}`,
          status: "ACTIVE",
          role: "BENCH",
          draftRound: slot.round,
          draftPick: slot.pickNumber,
          contract: {
            type: contract.type,
            years: contract.years,
            birdRights: contract.birdRights,
            noTrade: contract.noTrade,
            option: contract.option,
            signedSeason: contract.signedSeason,
          },
          tenure: 0,
        })
        .where(eq(playersT.id, chosen!.id))
        .run();
      markPickUsed(tx, slot);
    });
    picked.push({ pickNumber: slot.pickNumber, round: slot.round, teamId, prospect: chosen.name });
  };

  if (opts.simulateAll || opts.untilUser) {
    const userTeamId = stripId(String(getPhaseState(saveId).userTeamId ?? ""));
    let idx = doneCount;
    while (idx < order.length) {
      if (opts.untilUser && order[idx].holderTeamId === userTeamId) break;
      performPick(order[idx], null);
      idx++;
    }
  } else {
    performPick(nextSlot, opts.prospectId ?? null);
  }

  if (!picked.length) return picked;
  logEvent(saveId, "DRAFT", `选秀：${picked.map((p) => `第 ${p.round} 轮第 ${p.pickNumber} 顺位 → ${p.prospect ?? "跳过"}`).join("；")}`, { picked }, { godMode: opts.godMode });

  // Finish draft when all exercised
  const remaining = db.select().from(picksT).where(and(eq(picksT.saveId, saveId), eq(picksT.year, draftPickYear), eq(picksT.status, "OWNED"))).all();
  if (remaining.length === 0) {
    startFreeAgency(saveId);
  }
  return picked;
}

/** Move from DRAFT to FREE_AGENCY: undrafted prospects hit the market. */
export function startFreeAgency(saveId: string) {
  const db = getDb();
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  if (save.phase !== "DRAFT") throw new EngineError("WRONG_PHASE", "只能在选秀完成后开启自由市场");
  const unpicked = db.select({ id: picksT.id }).from(picksT).where(and(
    eq(picksT.saveId, saveId), eq(picksT.year, save.season - 1), eq(picksT.status, "OWNED"),
  )).get();
  if (unpicked) throw new EngineError("DRAFT_INCOMPLETE", "请先完成选秀，再开启自由市场");
  db.transaction((tx) => {
    const undrafted = tx.select().from(playersT).where(and(eq(playersT.saveId, saveId), eq(playersT.status, "PROSPECT"))).all();
    for (const p of undrafted) {
      if ((p.draftYear ?? 0) <= save.season) {
        tx.update(playersT).set({ status: "FREE_AGENT", teamId: null }).where(eq(playersT.id, p.id)).run();
      }
    }
    // Teams below the league minimum roster size get filler-tier signings only
    // (low-overall players on minimum deals). Quality free agents stay in the
    // pool so the user gets a real market window; AI market-rate signings run
    // in startNewSeason once that window closes. The pool is re-queried every
    // iteration (a stale in-memory array would loop forever on one player).
    const FILLER_MAX_OVERALL = 72;
    const teams = tx.select().from(teamsT).where(eq(teamsT.saveId, saveId)).all();
    for (const t of teams) {
      for (;;) {
        const roster = tx.select().from(playersT).where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, t.id))).all();
        if (roster.length >= 13) break;
        const pool = tx
          .select()
          .from(playersT)
          .where(and(eq(playersT.saveId, saveId), eq(playersT.status, "FREE_AGENT")))
          .all()
          .filter((p) => p.teamId === null && p.ratings.overall < FILLER_MAX_OVERALL);
        if (!pool.length) break;
        const pick = pool.sort((a, b) => b.ratings.overall - a.ratings.overall)[0];
        tx.update(playersT)
          .set({
            teamId: t.id,
            lastTeamId: t.id,
            status: "ACTIVE",
            role: "BENCH",
            contract: {
              type: "MINIMUM",
              years: [
                { season: save.season, salary: seasonMoney(save.season).minimumSalary },
                { season: save.season + 1, salary: seasonMoney(save.season + 1).minimumSalary },
              ],
              birdRights: false,
              noTrade: false,
              option: null,
              signedSeason: save.season,
            },
          })
          .where(eq(playersT.id, pick.id))
          .run();
      }
    }
  });
  db.update(saves).set({ phase: "FREE_AGENCY", currentDate: `${save.season - 1}-07-01`, updatedAt: now() }).where(eq(saves.id, saveId)).run();
  logEvent(saveId, "FA", "自由市场开启：未签约球员进入市场，各队开始补强", {});
}

/**
 * Re-derive every team's competitive phase from last season's standings +
 * roster profile. Without this a team that tanked for three years still
 * carried its year-zero CONTENDER tag and evaluated trades accordingly.
 */
function updateAiPhases(saveId: string) {
  refreshAiPhases(saveId);
}

/**
 * Offseason AI↔AI trade market: rebuilders shop veterans to contenders for
 * youth and picks. Every deal must pass the full rule validator and satisfy
 * BOTH teams' GM verdicts — same bar a user trade faces. Deterministic for a
 * given save seed + season; each team deals at most once per offseason.
 */
export function runAiTradeMarket(saveId: string, diag?: Record<string, number>, opts?: { deadline?: boolean }) {
  const bump = (k: string) => { if (diag) diag[k] = (diag[k] ?? 0) + 1; };
  const deadline = opts?.deadline === true;
  const db = getDb();
  const save = getSave(saveId)!;
  const season = save.season;
  const ps = getPhaseState(saveId);
  const userFullId = (ps.userTeamId as string | undefined) ?? null;
  const shortOf = (full: string) => full.split(":").slice(1).join(":");

  const teamRows = db
    .select()
    .from(teamsT)
    .where(eq(teamsT.saveId, saveId))
    .all()
    .filter((t) => t.id !== userFullId)
    .sort((a, b) => a.id.localeCompare(b.id));
  const winPct = (t: { wins: number; losses: number }) => (t.wins + t.losses > 0 ? t.wins / (t.wins + t.losses) : 0.5);
  // A team hosting a disgruntled star becomes a seller even if it's winning —
  // real GMs shop malcontents before the locker room (and asset) rots.
  const disgruntledHosts = new Set(
    db.select().from(playersT).where(eq(playersT.saveId, saveId)).all()
      .filter((p) => p.teamId && (p.status === "ACTIVE" || p.status === "INJURED") && p.satisfaction < 35 && p.ratings.overall >= 75)
      .map((p) => p.teamId as string),
  );
  // Deadline mode classifies by live standings — aiPhase is only refreshed
  // at season rollover, so mid-season we read the table directly.
  const sellers = deadline
    ? teamRows.filter((t) => winPct(t) < 0.4 || disgruntledHosts.has(t.id)).sort((a, b) => winPct(a) - winPct(b))
    : teamRows.filter((t) => t.aiPhase === "REBUILD" || disgruntledHosts.has(t.id)).sort((a, b) => winPct(a) - winPct(b));
  const buyers = deadline
    ? teamRows.filter((t) => winPct(t) >= 0.55).sort((a, b) => winPct(b) - winPct(a))
    : teamRows.filter((t) => t.aiPhase === "CONTENDER" || t.aiPhase === "PLAYOFF").sort((a, b) => winPct(b) - winPct(a));
  if (!sellers.length || !buyers.length) return 0;
  const tradeCap = deadline ? 4 : 6;

  const used = new Set<string>();
  let trades = 0;

  // A rebuilding team builds around its young franchise cornerstone instead
  // of shopping him — high-OVR prime-age players are only available when
  // they're disgruntled enough to demand out (satisfaction < 35 below).
  const cornerstone = (p: TradePlayer) => p.ratings.overall >= 88 && p.age <= 27 && (p.satisfaction ?? 70) >= 35;

  for (const sRow of sellers) {
    if (trades >= tradeCap) break;
    if (used.has(sRow.id)) continue;
    const seller = toTradeTeam(saveId, shortOf(sRow.id));
    const vets = seller.players
      .filter((p) =>
        !p.contract.noTrade && contractEndSeason(p.contract) >= season && !cornerstone(p) &&
        ((p.age >= 26 && p.ratings.overall >= 72) || ((p.satisfaction ?? 70) < 35 && p.ratings.overall >= 75)),
      )
      // Disgruntled players get shopped first — they're why the phone rings.
      .sort((a, b) =>
        ((b.satisfaction ?? 70) < 35 ? 1 : 0) - ((a.satisfaction ?? 70) < 35 ? 1 : 0) ||
        playerValue(b, season).value - playerValue(a, season).value,
      )
      .slice(0, 3);
    if (!vets.length) { bump("no_vets"); continue; }

    vetLoop:
    for (const vet of vets) {
    for (const bRow of buyers) {
      if (used.has(bRow.id) || bRow.id === sRow.id) continue;
      const buyer = toTradeTeam(saveId, shortOf(bRow.id));
      // Contenders don't buy what they don't need — require the vet to
      // actually improve their lineup at his position.
      if (needPremium(buyer, vet) <= 0) { bump("no_need"); continue; }

      const movable = buyer.players
        .filter((p) => !p.contract.noTrade && !cornerstone(p))
        .sort((a, b) => playerValue(a, season).value - playerValue(b, season).value);
      const firsts = buyer.picks
        .filter((pk) => pk.status === "OWNED" && pk.round === 1 && pk.originalTeamId === buyer.id && pk.year > season && pk.year <= season + CBA.pickTradeYears && (!pk.protection || pk.protection.type === "NONE"))
        .sort((a, b) => a.year - b.year);
      if (!movable.length) continue;

      // Salary matching is what kills most AI deals in the real league too:
      // the buyer must send out roughly vet_salary/1.25+ before it can take
      // the vet back. Build cheapest-value combos that clear each plausible
      // floor and let validateTrade be the authority.
      const vetSalary = salaryForSeason(vet.contract, 0);
      const packages: { players: TradePlayer[]; picks: TradePick[] }[] = [];
      const seen = new Set<string>();
      const pushCombo = (combo: TradePlayer[]) => {
        if (!combo.length) return;
        const key = combo.map((p) => p.id).sort().join(",");
        if (seen.has(key)) return;
        seen.add(key);
        // A rebuilding team doesn't give away a genuine superstar (86+)
        // without at least one first-round pick coming back.
        const starTax = vet.ratings.overall >= 86;
        if (!starTax) packages.push({ players: combo, picks: [] });
        if (firsts[0]) packages.push({ players: combo, picks: [firsts[0]] });
      };
      const sellerSlack = Math.min(5, Math.max(0, CBA.maxRosterSize - seller.players.length + 1));
      // N-for-1 also drains the BUYER below the minimum — cap package size.
      const buyerSlack = Math.max(0, buyer.players.length - CBA.minRosterSize + 1);
      const maxPkg = Math.min(sellerSlack, buyerSlack);
      if (maxPkg <= 0) { bump("no_package"); continue; }
      // Salary matching needs actual salary — cheapest-value pieces are
      // usually $0 filler contracts. Anchor on the buyer's mid-salary movable
      // pieces first, then pad with cheap youngs.
      const movableBySalary = [...movable].sort((a, b) => salaryForSeason(b.contract, 0) - salaryForSeason(a.contract, 0));
      const buyerSnap = capSnapshot(buyer.players.map((p) => ({ contract: p.contract })), buyer.players.length, buyer.deadMoney ?? 0, season);
      // Cap-space buyers absorb salary with room instead of matching it — a
      // rebuilding team renting out its space is a real deadline dynamic.
      const spaceFloor = !buyerSnap.overCap ? Math.max(0, vetSalary - Math.max(0, buyerSnap.capSpace) - 0.2) : Infinity;
      for (const floor of [spaceFloor, vetSalary / CBA.tradeBand2 - 0.2, vetSalary / CBA.tradeBand1 - 0.2]) {
        // Strategy A: salary anchor + cheap value pieces.
        const combo: TradePlayer[] = [];
        let sal = 0;
        for (const p of movableBySalary) {
          if (sal >= floor || combo.length >= maxPkg) break;
          if (p.ratings.overall >= vet.ratings.overall) continue;
          if (salaryForSeason(p.contract, 0) > vetSalary) continue;
          combo.push(p);
          sal += salaryForSeason(p.contract, 0);
        }
        if (sal >= floor - 0.3) pushCombo(combo);

        // Strategy B: anchor on one mid-salary player close to the vet's
        // number, then pad with cheap youngs — mirrors real matching deals.
        const anchor = [...movable]
          // Never anchor on someone at/above the vet's level — no contender
          // ships its own star to acquire a worse player.
          .filter((p) => p.ratings.overall < vet.ratings.overall && salaryForSeason(p.contract, 0) <= vetSalary)
          .sort((a, b) => Math.abs(vetSalary * 0.85 - salaryForSeason(a.contract, 0)) - Math.abs(vetSalary * 0.85 - salaryForSeason(b.contract, 0)))[0];
        if (anchor) {
          const comboB: TradePlayer[] = [anchor];
          let salB = salaryForSeason(anchor.contract, 0);
          for (const p of movable) {
            if (salB >= floor || comboB.length >= maxPkg) break;
            if (p.id === anchor.id) continue;
            if (p.ratings.overall >= vet.ratings.overall) continue;
            comboB.push(p);
            salB += salaryForSeason(p.contract, 0);
          }
          if (salB >= floor - 0.3) pushCombo(comboB);
        }
      }
      if (!packages.length) { bump("no_package"); continue; }

      let dealt = false;
      for (const pkg of packages) {
        const parties: TradeParty[] = [
          { teamId: seller.id, gives: [{ kind: "PLAYER", id: vet.id }], receives: [...pkg.players.map((p) => ({ kind: "PLAYER" as const, id: p.id })), ...pkg.picks.map((p) => ({ kind: "PICK" as const, id: p.id }))] },
          { teamId: buyer.id, gives: [...pkg.players.map((p) => ({ kind: "PLAYER" as const, id: p.id })), ...pkg.picks.map((p) => ({ kind: "PICK" as const, id: p.id }))], receives: [{ kind: "PLAYER", id: vet.id }] },
        ];
        const teams = [seller, buyer];
        const validation = validateTrade({ saveId, parties }, teams, season);
        if (!validation.legal) { bump("illegal"); continue; }
        const sellerOk = aiEvaluateTrade(parties[0], { saveId, parties }, teams, season).accept;
        const buyerOk = aiEvaluateTrade(parties[1], { saveId, parties }, teams, season).accept;
        if (!sellerOk) { bump("seller_reject"); continue; }
        if (!buyerOk) { bump("buyer_reject"); continue; }
        const exec = executeTrade(saveId, parties, { note: deadline ? "AI 交易截止日" : "AI 休赛期交易", allowPostDeadline: true });
        if (exec.executed) {
          used.add(sRow.id);
          used.add(bRow.id);
          trades++;
          dealt = true;
          break;
        }
      }
      if (dealt) break vetLoop;
    }
    }
  }
  if (trades > 0) {
    logEvent(saveId, "TRADE", deadline ? `交易截止日：AI 球队完成 ${trades} 笔交易` : `休赛期 AI 交易市场：${trades} 笔交易达成`, { trades });
  }

  // Inbound offer: a seller that didn't deal rings up the USER. Real GMs get
  // calls — evaluating an inbound offer is part of the job. Deterministic,
  // at most one pending offer at a time.
  if (deadline && userFullId) {
    const rng = rngFor(save.seed, `inbound:${season}`);
    if (!rng.chance(0.8)) bump("offer_no_call");
    else {
      const user = toTradeTeam(saveId, shortOf(userFullId));
      let offerMade = false;
      for (const sRow of sellers) {
        if (used.has(sRow.id) || offerMade) continue;
        const seller = toTradeTeam(saveId, shortOf(sRow.id));
        const sellerVets = seller.players
          .filter((p) =>
            !p.contract.noTrade && contractEndSeason(p.contract) >= season && !cornerstone(p) && needPremium(user, p) > 0 &&
            ((p.age >= 26 && p.ratings.overall >= 72) || ((p.satisfaction ?? 70) < 35 && p.ratings.overall >= 75)),
          )
          .sort((a, b) =>
            ((b.satisfaction ?? 70) < 35 ? 1 : 0) - ((a.satisfaction ?? 70) < 35 ? 1 : 0) ||
            playerValue(b, season).value - playerValue(a, season).value,
          );
        if (!sellerVets.length) { bump("offer_no_vet"); continue; }
        // The ask: user's salary-matched pieces (+ a 1st if needed). Never ask
        // for the user's top-3 players. Try each vet — the best one may be
        // too expensive for the user's movable salary to match.
        const userByOverall = [...user.players].sort((a, b) => b.ratings.overall - a.ratings.overall);
        const untouchable = new Set(userByOverall.slice(0, 3).map((p) => p.id));
        const movable = user.players
          .filter((p) => !untouchable.has(p.id) && !p.contract.noTrade)
          // matching salary comes first — cheap-value pieces are $0 fillers
          .sort((a, b) => salaryForSeason(b.contract, 0) - salaryForSeason(a.contract, 0) || playerValue(a, season).value - playerValue(b, season).value);
        const userSnap = capSnapshot(user.players.map((p) => ({ contract: p.contract })), user.players.length, user.deadMoney ?? 0, season);
        const sellerSnap = capSnapshot(seller.players.map((p) => ({ contract: p.contract })), seller.players.length, seller.deadMoney ?? 0, season);
        const sellerSlack = Math.max(0, CBA.maxRosterSize - seller.players.length + 1);
        const userSlack = Math.max(0, user.players.length - CBA.minRosterSize + 1);
        // Up to 5 outgoing pieces — big multi-player deals are how real
        // deadline packages reach a star's salary band.
        const askCap = Math.min(5, sellerSlack, userSlack);
        // Min outgoing salary that legally matches `incoming` for the user,
        // and max incoming salary the seller can take back for `outgoing` —
        // both mirroring salaryMatching()'s bands. A deal needs
        // userFloor <= askTotal <= sellerCeiling.
        const minOutgoingFor = (incoming: number) => {
          if (userSnap.overSecondApron) return incoming - 0.1;
          const smallBand = (incoming - 0.1) / CBA.tradeBand1;
          if (!userSnap.overCap) {
            // Cap room route: incoming - outgoing <= capSpace + 0.1 — a
            // cap-rich user can answer a salary dump with minimal outgoing.
            return Math.min(smallBand, Math.max(0, incoming - Math.max(0, userSnap.capSpace) - 0.1));
          }
          if (smallBand <= 9.8) return smallBand;
          return (incoming - 0.1) / CBA.tradeBand2;
        };
        const maxIncomingFor = (outgoing: number) => {
          if (!sellerSnap.overCap) return Infinity;
          if (sellerSnap.overSecondApron) return outgoing + 0.1;
          return outgoing <= 9.8 ? outgoing * CBA.tradeBand1 + 0.1 : outgoing * CBA.tradeBand2 + 0.1;
        };
        // The richest vet whose salary the user's movable contracts can
        // possibly match — cheaper vets get tried in descending value order.
        const movableTotal = movable.slice(0, askCap).reduce((s, p) => s + salaryForSeason(p.contract, 0), 0);
        const maxAffordable = userSnap.overSecondApron
          ? movableTotal + 0.1
          : !userSnap.overCap
            ? Math.max(movableTotal * CBA.tradeBand1 + 0.1, movableTotal + Math.max(0, userSnap.capSpace) + 0.1)
            : movableTotal <= 9.8
              ? movableTotal * CBA.tradeBand1 + 0.1
              : movableTotal * CBA.tradeBand2 + 0.1;
        const affordable = sellerVets.filter((v) => {
          const vSal = salaryForSeason(v.contract, 0);
          return vSal <= maxAffordable && minOutgoingFor(vSal) <= maxIncomingFor(vSal);
        });
        if (!affordable.length) { bump("offer_unaffordable"); continue; }
        for (const vet of affordable.slice(0, 4)) {
        const vetSalary = salaryForSeason(vet.contract, 0);
        const bandFloor = minOutgoingFor(vetSalary);
        const bandCeiling = maxIncomingFor(vetSalary);
        // Fill the package inside [floor, ceiling]: expensive pieces that would
        // overshoot the seller's ceiling get skipped for cheaper ones.
        const asks: TradePlayer[] = [];
        let sal = 0;
        for (const p of movable) {
          if (asks.length >= askCap || sal >= bandFloor) break;
          const pSal = salaryForSeason(p.contract, 0);
          if (sal + pSal > bandCeiling) continue;
          asks.push(p);
          sal += pSal;
        }
        const userFirst = user.picks
          .filter((pk) => pk.status === "OWNED" && pk.round === 1 && pk.originalTeamId === user.id && pk.year > season && pk.year <= season + CBA.pickTradeYears && (!pk.protection || pk.protection.type === "NONE"))
          .sort((a, b) => a.year - b.year)[0];
        const parties: TradeParty[] = [
          { teamId: seller.id, gives: [{ kind: "PLAYER", id: vet.id }], receives: [...asks.map((p) => ({ kind: "PLAYER" as const, id: p.id })), ...(userFirst ? [{ kind: "PICK" as const, id: userFirst.id }] : [])] },
          { teamId: user.id, gives: [...asks.map((p) => ({ kind: "PLAYER" as const, id: p.id })), ...(userFirst ? [{ kind: "PICK" as const, id: userFirst.id }] : [])], receives: [{ kind: "PLAYER", id: vet.id }] },
        ];
        if (!asks.length || sal < bandFloor) { bump(`offer_no_asks:${sal.toFixed(0)}<${bandFloor.toFixed(0)}`); continue; }
        const validation = validateTrade({ saveId, parties }, [seller, user], season);
        if (!validation.legal) {
          bump("offer_illegal");
          for (const i of validation.issues.filter((x) => x.severity === "BLOCKER")) bump(`offer_illegal:${i.code}`);
          continue;
        }
        // The seller offered it — verify they'd actually accept their own ask.
        if (!aiEvaluateTrade(parties[0], { saveId, parties }, [seller, user], season).accept) { bump("offer_seller_reject"); continue; }
        bump("offer_created");
        const offer: InboundOffer = {
          id: uuid(),
          fromTeam: seller.abbr,
          gives: [{ kind: "PLAYER", id: vet.id }],
          wants: [...asks.map((p) => ({ kind: "PLAYER" as const, id: p.id })), ...(userFirst ? [{ kind: "PICK" as const, id: userFirst.id }] : [])],
          // A phone call doesn't stay open forever — the offer lapses.
          expiresOn: isoAddDays(save.currentDate, 4),
        };
        db.update(saves)
          .set({ phaseState: { ...getPhaseState(saveId), inboundOffers: [...((getPhaseState(saveId).inboundOffers as InboundOffer[] | undefined) ?? []), offer] } as never, updatedAt: now() })
          .where(eq(saves.id, saveId))
          .run();
        logEvent(saveId, "TRADE", `交易报价：${seller.abbr} 想用 ${vet.name} 换你的 ${asks.map((p) => p.name).join("、")}${userFirst ? " + 一枚首轮签" : ""}`, { offerId: offer.id });
        offerMade = true;
        break;
        }
      }
      // Second direction: when the USER is seller-profile (bad record or a
      // disgruntled star), a contender calls for the user's vet. Sell-high
      // judgment at the deadline is a real GM skill.
      if (!offerMade) {
        const userRow = db.select().from(teamsT).where(eq(teamsT.id, userFullId)).get();
        const userSellerProfile = !!userRow && (winPct(userRow) < 0.4 || disgruntledHosts.has(userFullId));
        const vet = user.players
          .filter((p) => !p.contract.noTrade && p.age >= 27 && p.ratings.overall >= 76 && contractEndSeason(p.contract) >= season)
          .sort((a, b) => playerValue(b, season).value - playerValue(a, season).value)[0];
        if (userSellerProfile && vet) {
          const vetSal = salaryForSeason(vet.contract, 0);
          for (const bRow of buyers) {
            if (used.has(bRow.id)) continue;
            const buyer = toTradeTeam(saveId, shortOf(bRow.id));
            const bSnap = capSnapshot(buyer.players.map((p) => ({ contract: p.contract })), buyer.players.length, buyer.deadMoney ?? 0, season);
            const ceiling = !bSnap.overCap ? Infinity : bSnap.overSecondApron ? vetSal + 0.1 : vetSal <= 9.8 ? vetSal * CBA.tradeBand1 + 0.1 : vetSal * CBA.tradeBand2 + 0.1;
            const floor = !bSnap.overCap ? 0 : bSnap.overSecondApron ? vetSal - 0.1 : vetSal / CBA.tradeBand2 - 0.1;
            const untouchable = new Set([...buyer.players].sort((a, b) => b.ratings.overall - a.ratings.overall).slice(0, 2).map((p) => p.id));
            const movable = buyer.players
              .filter((p) => !untouchable.has(p.id) && !p.contract.noTrade)
              .sort((a, b) => salaryForSeason(b.contract, 0) - salaryForSeason(a.contract, 0));
            const pkg: TradePlayer[] = [];
            let sal = 0;
            for (const p of movable) {
              if (pkg.length >= 4 || sal >= floor) break;
              if (sal + salaryForSeason(p.contract, 0) > ceiling) continue;
              pkg.push(p);
              sal += salaryForSeason(p.contract, 0);
            }
            const buyerFirst = buyer.picks
              .filter((pk) => pk.status === "OWNED" && pk.round === 1 && pk.originalTeamId === buyer.id && pk.year > season && pk.year <= season + CBA.pickTradeYears && (!pk.protection || pk.protection.type === "NONE"))
              .sort((a, b) => a.year - b.year)[0];
            const givesAssets = [...pkg.map((p) => ({ kind: "PLAYER" as const, id: p.id })), ...(buyerFirst ? [{ kind: "PICK" as const, id: buyerFirst.id }] : [])];
            const parties: TradeParty[] = [
              { teamId: buyer.id, gives: givesAssets, receives: [{ kind: "PLAYER", id: vet.id }] },
              { teamId: user.id, gives: [{ kind: "PLAYER", id: vet.id }], receives: givesAssets },
            ];
            if (sal < floor) { bump("buy_offer_no_salary"); continue; }
            // No serious buyer calls for a vet without a first or a real
            // young piece — insulting offers don't get made.
            if (!buyerFirst && !pkg.some((p) => p.age <= 25 && p.ratings.overall >= 70)) { bump("buy_offer_insulting"); continue; }
            const validation = validateTrade({ saveId, parties }, [buyer, user], season);
            if (!validation.legal) { bump("buy_offer_illegal"); continue; }
            if (!aiEvaluateTrade(parties[0], { saveId, parties }, [buyer, user], season).accept) { bump("buy_offer_buyer_reject"); continue; }
            bump("buy_offer_created");
            const offer: InboundOffer = {
              id: uuid(),
              fromTeam: buyer.abbr,
              gives: givesAssets,
              wants: [{ kind: "PLAYER", id: vet.id }],
              expiresOn: isoAddDays(save.currentDate, 4),
            };
            db.update(saves)
              .set({ phaseState: { ...getPhaseState(saveId), inboundOffers: [...((getPhaseState(saveId).inboundOffers as InboundOffer[] | undefined) ?? []), offer] } as never, updatedAt: now() })
              .where(eq(saves.id, saveId))
              .run();
            logEvent(saveId, "TRADE", `交易报价：${buyer.abbr} 想收购你的 ${vet.name}，出价 ${pkg.map((p) => p.name).join("、")}${buyerFirst ? " + 一枚首轮签" : ""}`, { offerId: offer.id });
            offerMade = true;
            break;
          }
        }
      }
    }
  }
  return trades;
}

interface InboundOffer {
  id: string;
  fromTeam: string;
  /** Assets the AI team sends the user (players + picks). */
  gives: { kind: "PLAYER" | "PICK"; id: string }[];
  /** Assets the AI team wants back from the user. */
  wants: { kind: "PLAYER" | "PICK"; id: string }[];
  expiresOn?: string;
  /** Legacy shape from before bidirectional offers. */
  playerId?: string;
  asks?: { kind: "PLAYER" | "PICK"; id: string }[];
}

export function listInboundOffers(saveId: string): (InboundOffer & { giveNames: string[]; wantNames: string[] })[] {
  const db = getDb();
  const ps = getPhaseState(saveId);
  const today = getSave(saveId)?.currentDate ?? "";
  const offers = ((ps.inboundOffers as InboundOffer[] | undefined) ?? [])
    .filter((o) => !o.expiresOn || o.expiresOn >= today)
    .map((o) => {
      // Normalize the legacy one-directional shape.
      if (!o.gives && o.playerId) return { ...o, gives: [{ kind: "PLAYER" as const, id: o.playerId }], wants: o.asks ?? [] };
      return { ...o, gives: o.gives ?? [], wants: o.wants ?? o.asks ?? [] };
    });
  const full = (id: string) => (id.includes(":") ? id : `${saveId}:${id}`);
  const nameOf = (a: { kind: "PLAYER" | "PICK"; id: string }) => {
    if (a.kind === "PICK") {
      const pk = db.select().from(picksT).where(eq(picksT.id, full(a.id))).get();
      return pk ? `${pk.year} 年${pk.round === 1 ? "首轮" : "次轮"}签` : "选秀权";
    }
    return db.select().from(playersT).where(eq(playersT.id, full(a.id))).get()?.name ?? a.id;
  };
  return offers.map((o) => ({ ...o, giveNames: o.gives.map(nameOf), wantNames: o.wants.map(nameOf) }));
}

/** The user answers an inbound AI offer. Accept → full validation + execution. */
export function respondInboundOffer(saveId: string, offerId: string, accept: boolean) {
  const db = getDb();
  const ps = getPhaseState(saveId);
  const offers = (ps.inboundOffers as InboundOffer[] | undefined) ?? [];
  const offer = offers.find((o) => o.id === offerId);
  if (!offer) throw new EngineError("NO_OFFER", "该报价不存在或已过期");
  const today = getSave(saveId)!.currentDate;
  if (offer.expiresOn && offer.expiresOn < today) {
    db.update(saves)
      .set({ phaseState: { ...ps, inboundOffers: offers.filter((o) => o.id !== offerId) } as never, updatedAt: now() })
      .where(eq(saves.id, saveId))
      .run();
    logEvent(saveId, "TRADE", `${offer.fromTeam} 撤回了交易报价（逾期未答复）`, { offerId });
    throw new EngineError("NO_OFFER", "该报价已过期——对方已撤回");
  }
  const userShort = String(ps.userTeamId ?? "").split(":").pop()!;
  const season = getSave(saveId)!.season;

  const clear = () =>
    db.update(saves)
      .set({ phaseState: { ...ps, inboundOffers: offers.filter((o) => o.id !== offerId) } as never, updatedAt: now() })
      .where(eq(saves.id, saveId))
      .run();

  if (!accept) {
    clear();
    logEvent(saveId, "TRADE", `拒绝了 ${offer.fromTeam} 的交易报价`, { offerId });
    return { accepted: false as const };
  }
  const aiTeam = toTradeTeam(saveId, offer.fromTeam);
  const user = toTradeTeam(saveId, userShort);
  // Normalize both shapes: gives = what the AI team sends, wants = what it
  // asks back. Works for either call direction (they sell / they buy).
  const gives = offer.gives ?? (offer.playerId ? [{ kind: "PLAYER" as const, id: offer.playerId }] : []);
  const wants = offer.wants ?? offer.asks ?? [];
  const parties: TradeParty[] = [
    { teamId: aiTeam.id, gives, receives: wants },
    { teamId: user.id, gives: wants, receives: gives },
  ];
  const saveNow = getSave(saveId)!;
  // The offer was struck at the deadline — validate it as-of that date so the
  // WINDOW rule doesn't retroactively kill a live offer the GM is answering.
  const validation = validateTrade({ saveId, parties }, [aiTeam, user], season, { phase: saveNow.phase, date: `${season}-02-06` });
  if (!validation.legal) {
    clear();
    const msg = validation.issues.find((i) => i.severity === "BLOCKER")?.message ?? "交易不再合法";
    logEvent(saveId, "TRADE", `接受报价失败：${msg}`, { offerId });
    return { accepted: false as const, reason: msg };
  }
  // The offer was legal when made at the deadline; the GM answers the call
  // after the sim has rolled past Feb 6, so the window check is bypassed —
  // rule validation above still gates the actual exchange.
  const exec = executeTrade(saveId, parties, { note: "接受 AI 报价", allowPostDeadline: true });
  clear();
  if (exec.executed) {
    return { accepted: true as const };
  }
  return { accepted: false as const, reason: "执行失败" };
}

// ---------------------------------------------------------------------------
// AI free-agency churn: while the user's FA window is open, the market moves.
// Stars get snapped up in the first days of July; waiting to lowball costs you
// the player. Deterministic per (seed, season, date).
// ---------------------------------------------------------------------------

const AI_ROSTER_TARGET = 15;
const AI_APRON_FILLER_MAX = 74; // above the second apron only low-tier players take the minimum

type FaRow = typeof playersT.$inferSelect;

/** Daily AI offers use the same apron, dead money and exception limits as live bids. */
function aiAffordableSalary(
  c: FaRow, snap: ReturnType<typeof capSnapshot>, offerSalary: number, asking: number,
  mleUsed: boolean, season: number, bird: boolean,
): number | null {
  const money = seasonMoney(season);
  const max = maxContractValue(c.yearsPro, 1, season).firstYear;
  const { mle } = availableExceptions(snap, season, mleUsed, true);
  const budget = bird ? max : Math.max(snap.capSpace, mle, money.minimumSalary);
  const salary = round2(Math.min(offerSalary, max, budget));
  if (salary < asking * 0.88 && (salary > money.minimumSalary || c.ratings.overall >= AI_APRON_FILLER_MAX)) return null;
  return salary;
}

interface FaOfferSheet {
  id: string;
  playerId: string;      // full id
  fromTeamId: string;    // full id of the AI team extending the sheet
  salary: number;
  years: number;
  mechanism?: SigningMechanism;
  expiresOn: string;     // date; incumbent has until then to match
}

function aiTrySignFreeAgent(
  q: Pick<ReturnType<typeof getDb>, "select" | "update">,
  saveId: string,
  season: number,
  teamFullId: string,
  c: FaRow,
  opts: { mleUsed: boolean; targetRoster: number },
): { usedMle: boolean } | null {
  const roster = q
    .select()
    .from(playersT)
    .where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, teamFullId)))
    .all()
    .filter((p) => p.status === "ACTIVE" || p.status === "INJURED");
  if (roster.length >= opts.targetRoster) return null;
  const asking = askingSalaryFor(c.contract, c.yearsPro, c.ratings.overall, c.age, season);
  const offer = suggestedContract(
    {
      id: c.id,
      name: c.name,
      position: c.position,
      age: c.age,
      ratings: { overall: c.ratings.overall, potential: c.ratings.potential },
      status: "FREE_AGENT",
      askingSalary: asking,
      askingYears: Math.max(1, Math.min(4, c.age >= 32 ? 2 : 4)),
      contract: c.contract,
    },
    season,
  );
  const money = seasonMoney(season);
  const bird = c.lastTeamId === teamFullId;
  const snap = capSnapshot(roster, roster.length, deadCapHit(saveId, shortId(teamFullId)), season);
  // Money floor (same rule the user's offers face): a player with a market
  // doesn't take <88% of his ask because it's all the room a team has left.
  const salary = aiAffordableSalary(c, snap, offer.avgSalary, asking, opts.mleUsed, season, bird);
  if (salary == null) return null;
  const years = Math.max(1, Math.min(CBA.maxContractYears, c.age >= 32 ? 2 : 3));
  signMarketPlayer(q, season, teamFullId, c, salary, years);
  return { usedMle: !bird && snap.capSpace <= 0 && salary > money.minimumSalary };
}

function signMarketPlayer(q: Pick<ReturnType<typeof getDb>, "update">, season: number, teamFullId: string, c: FaRow, salary: number, years: number) {
  const money = seasonMoney(season);
  q.update(playersT)
    .set({
      teamId: teamFullId,
      lastTeamId: teamFullId,
      status: "ACTIVE",
      role: "BENCH",
      contract: {
        type: salary >= money.salaryCap * 0.28 ? "MAX" : salary <= money.minimumSalary + 0.01 ? "MINIMUM" : "VETERAN",
        years: Array.from({ length: years }, (_, i) => ({ season: season + i, salary: round2(salary) })),
        birdRights: c.lastTeamId === teamFullId,
        noTrade: false,
        option: null,
        signedSeason: season,
      },
    })
    .where(eq(playersT.id, c.id))
    .run();
}

/** One day of AI free-agency signings while the user's window is open. */
function runAiFreeAgencyDay(saveId: string, date: string): number {
  const db = getDb();
  const save = getSave(saveId);
  if (!save || save.phase !== "FREE_AGENCY") return 0;
  const ps = getPhaseState(saveId);
  const userFull = (ps.userTeamId as string | undefined) ?? null;
  const mleKey = `faMleUsed:${save.season}`;
  const mleUsed = new Set<string>((ps[mleKey] as string[] | undefined) ?? []);
  const bids = activeBids(ps, save);
  const live = bids.filter(bid => bid.expiresOn > save.currentDate);
  if (live.length !== bids.length) saveBids(save, live);
  const negotiating = new Set(live.map(bid => `${saveId}:${bid.playerId}`));
  const rng = rngFor(save.seed, `fa-churn:${save.season}:${date}`);

  const aiTeamIds = db
    .select()
    .from(teamsT)
    .where(eq(teamsT.saveId, saveId))
    .all()
    .filter((t) => t.id !== userFull)
    .map((t) => t.id);
  const pool = db
    .select()
    .from(playersT)
    .where(and(eq(playersT.saveId, saveId), eq(playersT.status, "FREE_AGENT")))
    .all()
    .filter((p) => p.teamId === null)
    .sort((a, b) => b.ratings.overall - a.ratings.overall);

  // Offer sheets come due: unmatched sheets finalize to the offering team.
  const sheetKey = `offerSheets:${save.season}`;
  const sheets = [...((ps[sheetKey] as FaOfferSheet[] | undefined) ?? [])];
  const money = seasonMoney(save.season);
  let sheetsChanged = false;
  let signed = 0;
  const expiredSheets = sheets.filter(s => save.currentDate >= s.expiresOn);
  for (const sh of expiredSheets) {
    const p = db.select().from(playersT).where(eq(playersT.id, sh.playerId)).get();
    if (p && p.status === "FREE_AGENT") {
      signMarketPlayer(db, save.season, sh.fromTeamId, p, sh.salary, sh.years);
      consumeFaException(save, sh.fromTeamId, sh.mechanism);
      if (sh.mechanism === "MLE") mleUsed.add(sh.fromTeamId);
      signed++;
      logEvent(saveId, "FA", `报价单未被匹配：${p.name} 加盟 ${shortId(sh.fromTeamId)}（${sh.salary}M × ${sh.years} 年）`, { playerId: sh.playerId, teamId: sh.fromTeamId });
    }
    sheets.splice(sheets.indexOf(sh), 1);
    sheetsChanged = true;
  }
  if (sheetsChanged) {
    db.update(saves).set({ phaseState: { ...getPhaseState(saveId), [sheetKey]: sheets } as never, updatedAt: now() }).where(eq(saves.id, saveId)).run();
  }
  // Reserve each offering team's roster spot and budget through the matching window.
  const reservedTeams = new Set(sheets.map(sheet => sheet.fromTeamId));
  const pendingSheets = new Set(sheets.map((s) => s.playerId));
  const expiredPlayers = new Set(expiredSheets.map(sheet => sheet.playerId));

  if (!pool.length || !aiTeamIds.length) return signed;
  const MAX_SIGNINGS_PER_DAY = 4;
  for (const c of pool) {
    if (signed >= MAX_SIGNINGS_PER_DAY) break;
    if (negotiating.has(c.id) || pendingSheets.has(c.id) || expiredPlayers.has(c.id)) continue; // under an offer sheet — awaiting the match window
    // Signing speed scales with talent: stars go early in July, minimum-tier
    // bodies linger into camp — like the real market.
    const chance = Math.min(0.85, Math.max(0.03, (c.ratings.overall - 62) * 0.05));
    if (!rng.chance(chance)) continue;
    const asking = askingSalaryFor(c.contract, c.yearsPro, c.ratings.overall, c.age, save.season);
    const suggested = Math.min(maxContractValue(c.yearsPro, 1, save.season).firstYear, suggestedContract(
      { id: c.id, name: c.name, position: c.position, age: c.age, ratings: { overall: c.ratings.overall, potential: c.ratings.potential }, status: "FREE_AGENT", askingSalary: asking, askingYears: Math.max(1, Math.min(4, c.age >= 32 ? 2 : 4)), contract: c.contract },
      save.season,
    ).avgSalary);

    // Restricted FA on the USER's expired rookie: suitors extend an offer
    // sheet (3 days to match) instead of signing him outright. That's how a
    // GM learns his young core is being poached — and gets to respond.
    if (isRestrictedFa(c) && c.lastTeamId === userFull) {
      const suitors = rng.shuffle(aiTeamIds);
      for (const teamId of suitors) {
        if (reservedTeams.has(teamId)) continue;
        const roster = db.select().from(playersT).where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, teamId))).all()
          .filter((p) => p.status === "ACTIVE" || p.status === "INJURED");
        if (roster.length >= AI_ROSTER_TARGET) continue;
        const snap = capSnapshot(roster, roster.length, deadCapHit(saveId, shortId(teamId)), save.season);
        const sal = aiAffordableSalary(c, snap, suggested, asking, mleUsed.has(teamId), save.season, false);
        if (sal == null) continue;
        const sheet: FaOfferSheet = {
          id: `sheet:${c.id.split(":").slice(1).join(":")}`,
          playerId: c.id,
          fromTeamId: teamId,
          salary: sal,
          years: Math.max(1, Math.min(CBA.maxContractYears, c.age >= 32 ? 2 : 3)),
          expiresOn: isoAddDays(save.currentDate, 3),
          mechanism: snap.capSpace <= 0 && sal > money.minimumSalary ? "MLE" : "SPACE",
        };
        sheets.push(sheet);
        db.update(saves).set({ phaseState: { ...getPhaseState(saveId), [sheetKey]: sheets } as never, updatedAt: now() }).where(eq(saves.id, saveId)).run();
        logEvent(saveId, "FA", `报价单：${shortId(teamId)} 向你的受限自由球员 ${c.name} 开出 ${sal.toFixed(1)}M × ${sheet.years} 年——3 天内可匹配或放人`, { sheetId: sheet.id, playerId: c.id, teamId });
        reservedTeams.add(teamId);
        break;
      }
      continue;
    }

    // Restricted FA on an AI incumbent: the incumbent can match. Better
    // players get matched more often — that's the whole point of RFA.
    if (isRestrictedFa(c) && c.lastTeamId && c.lastTeamId !== userFull) {
      const matchProb = c.ratings.overall >= 85 ? 0.85 : c.ratings.overall >= 75 ? 0.7 : 0.5;
      if (!reservedTeams.has(c.lastTeamId) && rng.chance(matchProb) && toTradeTeam(saveId, shortId(c.lastTeamId)).players.length < CBA.offseasonRosterMax) {
        const inc = c.lastTeamId;
        const years = Math.max(1, Math.min(CBA.maxContractYears, c.age >= 32 ? 2 : 3));
        signMarketPlayer(db, save.season, inc, c, suggested, years);
        logEvent(saveId, "FA", `${shortId(inc)} 匹配报价留住受限自由球员 ${c.name}`, { playerId: c.id, teamId: inc });
        signed++;
        continue;
      }
      // unmatched → falls through to normal signing below
    }

    // Suitors in a deterministic shuffle; first affordable team lands him.
    // (Fisher-Yates via PRNG — a random-comparator sort isn't uniform and
    // depends on the engine's sort implementation.)
    const suitors = rng.shuffle(aiTeamIds);
    for (const teamId of suitors) {
      if (reservedTeams.has(teamId)) continue;
      const res = aiTrySignFreeAgent(db, saveId, save.season, teamId, c, {
        mleUsed: mleUsed.has(teamId),
        targetRoster: AI_ROSTER_TARGET,
      });
      if (!res) continue;
      if (res.usedMle) mleUsed.add(teamId);
      signed++;
      logEvent(saveId, "FA", `${c.name} 以 ${res.usedMle ? "中产" : "市场"}价签约（${shortId(teamId)}）`, { playerId: c.id, teamId });
      break;
    }
  }
  if (signed > 0) {
    db.update(saves)
      .set({ phaseState: { ...getPhaseState(saveId), [mleKey]: [...mleUsed] } as never, updatedAt: now() })
      .where(eq(saves.id, saveId))
      .run();
  }
  return signed;
}

/** Start the next regular season. */
export function startNewSeason(saveId: string) {
  const db = getDb();
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  if (save.phase !== "FREE_AGENCY") throw new EngineError("WRONG_PHASE", "自由市场尚未结束");

  const ps = getPhaseState(saveId);
  const userTeamFullId = (ps.userTeamId as string | undefined) ?? null;

  // Cut-down day: the offseason allows 20, but opening night requires the
  // regulation 18. An over-limit roster is the GM's problem — refuse to start.
  if (userTeamFullId) {
    const userCount = db
      .select()
      .from(playersT)
      .where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, userTeamFullId)))
      .all()
      .filter((p) => p.status === "ACTIVE" || p.status === "INJURED").length;
    if (userCount > CBA.maxRosterSize) {
      throw new EngineError("ROSTER_MAX", `常规赛名单最多 ${CBA.maxRosterSize} 人（当前 ${userCount} 人）——先裁掉 ${userCount - CBA.maxRosterSize} 名球员`);
    }
  }

  // Closing the FA window forfeits any unmatched offer sheets — silence is a
  // decision. Each pending sheet finalizes to the offering team.
  const sheetKey = `offerSheets:${save.season}`;
  const pendingSheets = [...((getPhaseState(saveId)[sheetKey] as FaOfferSheet[] | undefined) ?? [])];
  if (pendingSheets.length) {
    for (const sh of pendingSheets) {
      const p = db.select().from(playersT).where(eq(playersT.id, sh.playerId)).get();
      if (p?.status === "FREE_AGENT") {
        signMarketPlayer(db, save.season, sh.fromTeamId, p, sh.salary, sh.years);
        consumeFaException(save, sh.fromTeamId, sh.mechanism);
        logEvent(saveId, "FA", `报价单到期未匹配：${p.name} 加盟 ${shortId(sh.fromTeamId)}`, { sheetId: sh.id, playerId: sh.playerId });
      }
    }
    db.update(saves).set({ phaseState: { ...getPhaseState(saveId), [sheetKey]: [] } as never, updatedAt: now() }).where(eq(saves.id, saveId)).run();
  }

  // AI teams' competitive phase is re-evaluated from last season's standings
  // every year — a tanking team stops behaving like a contender. Must run
  // before the transaction resets wins/losses.
  updateAiPhases(saveId);
  // Offseason trade market between AI teams: rebuilders shop veterans to
  // contenders for youth + picks. Keeps the league dynamic between seasons.
  runAiTradeMarket(saveId);

  db.transaction((tx) => {
    // archive career stats
    const players = tx.select().from(playersT).where(eq(playersT.saveId, saveId)).all();
    for (const p of players) {
      const seasonStat = p.seasonStats.find((s) => s.season === save.season);
      const career = [...p.careerStats];
      if (seasonStat && seasonStat.g > 0) {
        const idx = career.findIndex((c) => c.season === save.season);
        if (idx >= 0) career[idx] = seasonStat;
        else career.push(seasonStat);
      }
      tx.update(playersT).set({ careerStats: career.slice(-10) }).where(eq(playersT.id, p.id)).run();
    }

    // reset team records
    tx.update(teamsT).set({ wins: 0, losses: 0 }).where(eq(teamsT.saveId, saveId)).run();

    // Under-manned user roster gets league-minimum bodies so the season can
    // start — the GM pays for neglect in quality, not in a deadlock.
    if (userTeamFullId) {
      for (;;) {
        const roster = tx.select().from(playersT).where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, userTeamFullId))).all()
          .filter((p) => p.status === "ACTIVE" || p.status === "INJURED");
        if (roster.length >= CBA.minRosterSize) break;
        const pool = tx
          .select()
          .from(playersT)
          .where(and(eq(playersT.saveId, saveId), eq(playersT.status, "FREE_AGENT")))
          .all()
          .filter((p) => p.teamId === null)
          .sort((a, b) => a.ratings.overall - b.ratings.overall); // cheapest bodies first
        if (!pool.length) break;
        const pick = pool[0];
        tx.update(playersT)
          .set({
            teamId: userTeamFullId,
            lastTeamId: userTeamFullId,
            status: "ACTIVE",
            role: "BENCH",
            contract: {
              type: "MINIMUM",
              years: [{ season: save.season, salary: seasonMoney(save.season).minimumSalary }],
              birdRights: false,
              noTrade: false,
              option: null,
              signedSeason: save.season,
            },
          })
          .where(eq(playersT.id, pick.id))
          .run();
        logEvent(saveId, "FA", `阵容不足 ${CBA.minRosterSize} 人，自动底薪签下 ${pick.name}`, { playerId: pick.id });
      }
    }

    // AI cut-down day: the same rule the user faces — opening-night rosters
    // can't exceed the max. Deep-bench bodies get waived into the pool;
    // their remaining guarantees become dead money on the AI team's books.
    const deadCap = { ...((getPhaseState(saveId).deadCap as Record<string, { season: number; salary: number }[]>) ?? {}) };
    let aiCut = 0;
    for (const t of tx.select().from(teamsT).where(eq(teamsT.saveId, saveId)).all().filter((x) => x.id !== userTeamFullId)) {
      for (;;) {
        const roster = tx.select().from(playersT).where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, t.id))).all()
          .filter((p) => p.status === "ACTIVE" || p.status === "INJURED");
        if (roster.length <= CBA.maxRosterSize) break;
        const victim = roster.sort((a, b) => a.ratings.overall - b.ratings.overall || (a.contract.years[0]?.salary ?? 0) - (b.contract.years[0]?.salary ?? 0))[0];
        const short = shortId(t.id);
        const owed = victim.contract.years.filter((y) => y.season >= save.season);
        if (owed.length) deadCap[short] = [...(deadCap[short] ?? []), ...owed];
        tx.update(playersT).set({ teamId: null, status: "FREE_AGENT", role: "BENCH" }).where(eq(playersT.id, victim.id)).run();
        aiCut++;
      }
    }
    if (aiCut > 0) {
      tx.update(saves)
        .set({ phaseState: { ...getPhaseState(saveId), deadCap } as never, updatedAt: now() })
        .where(eq(saves.id, saveId))
        .run();
      logEvent(saveId, "FA", `裁员日：AI 球队裁掉 ${aiCut} 人至名单上限`, { cuts: aiCut });
    }

    // AI roster completion: once the user's free-agency window closes, AI
    // teams fill up to the target roster size at honest market value — cap
    // space first, then the mid-level, and only low-tier players take the
    // minimum. Stars that nobody can afford stay unsigned instead of being
    // sniped for 1.2M. 15-man rosters also keep the trade market fluid.
    // MLE usage from the daily churn carries over — it's one per offseason.
    const faMleKey = `faMleUsed:${save.season}`;
    const faMleUsed = new Set<string>((getPhaseState(saveId)[faMleKey] as string[] | undefined) ?? []);
    const aiTeams = tx.select().from(teamsT).where(eq(teamsT.saveId, saveId)).all().filter((t) => t.id !== userTeamFullId);
    let aiSigned = 0;
    for (const t of aiTeams) {
      for (;;) {
        const pool = tx
          .select()
          .from(playersT)
          .where(and(eq(playersT.saveId, saveId), eq(playersT.status, "FREE_AGENT")))
          .all()
          .filter((p) => p.teamId === null)
          .sort((a, b) => b.ratings.overall - a.ratings.overall);
        if (!pool.length) break;
        let signed = false;
        for (const c of pool) {
          const res = aiTrySignFreeAgent(tx, saveId, save.season, t.id, c, {
            mleUsed: faMleUsed.has(t.id),
            targetRoster: AI_ROSTER_TARGET,
          });
          if (!res) continue;
          if (res.usedMle) faMleUsed.add(t.id);
          signed = true;
          aiSigned++;
          break;
        }
        if (!signed) break;
      }
    }
    if (aiSigned > 0) {
      tx.update(saves)
        .set({ phaseState: { ...getPhaseState(saveId), [faMleKey]: [...faMleUsed] } as never, updatedAt: now() })
        .where(eq(saves.id, saveId))
        .run();
      logEvent(saveId, "FA", `自由市场收官：AI 球队按市场价补强 ${aiSigned} 人次`, { signings: aiSigned });
    }

    // Opening-night depth chart: every signing/waiver/development path above
    // stamps role=BENCH or leaves stale roles — recompute from current overalls
    // so a re-signed star doesn't start the year as a "bench" player.
    for (const t of tx.select().from(teamsT).where(eq(teamsT.saveId, saveId)).all()) {
      recomputeTeamRoles(tx, saveId, t.id);
    }

    // generate schedule for the new season（prepareDraft 已滚动 label：此处不再 +1）
    const state = loadLeagueState(saveId, { includeGames: false });
    state.season = save.season;
    const schedule = createSchedule(state);
    for (const g of schedule) {
      tx.insert(gamesT)
        .values({
          id: `${saveId}:${g.id}`,
          saveId,
          date: g.date,
          season: g.season,
          type: g.type,
          homeTeamId: `${saveId}:${g.homeTeamId}`,
          awayTeamId: `${saveId}:${g.awayTeamId}`,
          homeScore: null,
          awayScore: null,
          status: "SCHEDULED",
          box: null,
        })
        .run();
    }

    // clear FA offers
    tx.delete(faOffersT).where(eq(faOffersT.saveId, saveId)).run();

    // phaseState 里存着 userTeamId/rotation 等用户配置，不能整体清空——
    // 只丢弃与旧赛季推进相关的瞬时状态（playoffs/draft 等）。
    const prevPs = getPhaseState(saveId);
    const carried: Record<string, unknown> = {};
    if (prevPs.userTeamId) carried.userTeamId = prevPs.userTeamId;
    // The manager's rotation is multi-season intent — keep it. Stale starter
    // ids are validated per game in buildRotation and fall back to auto.
    if (prevPs.rotation) carried.rotation = prevPs.rotation;
    const baeKey = `faBaeUsed:${save.season}`;
    if (prevPs[baeKey]) carried[baeKey] = prevPs[baeKey];
    if (prevPs.franchise) carried.franchise = prevPs.franchise;
    if (prevPs.workouts) carried.workouts = prevPs.workouts;
    if (prevPs.gm && userTeamFullId) {
      // Grade the opening roster after the draft, signings and cuts, independent of when the GM last visited the market.
      refreshAiPhases(saveId);
      const team = tx.select().from(teamsT).where(eq(teamsT.id, userTeamFullId)).get();
      if (team) carried.gm = newCareer(team.aiPhase, prevPs.gm as GmCareer);
    }
    // League-wide toggle set via tools/console — same multi-season intent.
    if (typeof prevPs.injuriesDisabled === "boolean") carried.injuriesDisabled = prevPs.injuriesDisabled;
    if (prevPs.draftClassTiers) carried.draftClassTiers = prevPs.draftClassTiers;
    // Dead money survives the season rollover — prune only fully-expired
    // entries (those below the new season), keep the rest on the books.
    if (prevPs.deadCap) {
      const live: Record<string, { season: number; salary: number }[]> = {};
      for (const [tid, entries] of Object.entries(prevPs.deadCap as Record<string, { season: number; salary: number }[]>)) {
        const kept = (entries ?? []).filter((e) => e.season >= save.season);
        if (kept.length) live[tid] = kept;
      }
      if (Object.keys(live).length) carried.deadCap = live;
    }

    tx.update(saves)
      .set({ season: save.season, phase: "REGULAR_SEASON", currentDate: `${save.season - 1}-10-21`, phaseState: carried as never, updatedAt: now() })
      .where(eq(saves.id, saveId))
      .run();
  });
  logEvent(saveId, "SYSTEM", `新赛季 ${save.season - 1}-${String(save.season).slice(2)} 开始`, {});
}

// ---------------------------------------------------------------------------
// Free agency offers
// ---------------------------------------------------------------------------

function faUsage(ps: Record<string, unknown>, season: number, fullId: string) {
  const used = (key: string) => (ps[key] as string[] | undefined)?.includes(fullId) ?? false;
  return {
    mleUsed: used(`faMleUsed:${season}`) || (fullId === ps.userTeamId && !!ps[`mleUsed:${season}`]),
    baeUsed: used(`faBaeUsed:${season}`) || used(`faBaeUsed:${season - 1}`),
  };
}

function faLimits(ps: Record<string, unknown>, season: number, fullId: string, cap: ReturnType<typeof capSnapshot>) {
  const usage = faUsage(ps, season, fullId);
  return availableExceptions(cap, season, usage.mleUsed, usage.baeUsed);
}

function consumeFaException(save: SaveRow, fullId: string, mechanism?: SigningMechanism) {
  if (mechanism !== "MLE" && mechanism !== "BAE") return;
  const ps = getPhaseState(save.id);
  const key = `${mechanism === "MLE" ? "faMleUsed" : "faBaeUsed"}:${save.season}`;
  ps[key] = [...new Set([...(ps[key] as string[] ?? []), fullId])];
  if (mechanism === "MLE" && fullId === ps.userTeamId) ps[`mleUsed:${save.season}`] = true;
  getDb().update(saves).set({ phaseState: ps as never, updatedAt: now() }).where(eq(saves.id, save.id)).run();
}

function signingRoom(save: SaveRow, ps: Record<string, unknown>, team: TradeTeam, player: FaRow, years: number, salary: number) {
  const fullId = `${save.id}:${team.id}`;
  const usage = faUsage(ps, save.season, fullId);
  return canAfford(team, salary, team.players.length + 1, team.deadMoney, usage.mleUsed, save.season, usage.baeUsed, years, player.lastTeamId === fullId);
}

function assessFaOffer(save: SaveRow, team: TradeTeam, player: FaRow, years: number, avgSalary: number,
  option: "TO" | "PO" | null, core = false, contested?: boolean) {
  const fa = {
    ...player, status: "FREE_AGENT" as const,
    askingSalary: askingSalaryFor(player.contract, player.yearsPro, player.ratings.overall, player.age, save.season),
    askingYears: player.age >= 32 ? 2 : 4,
  };
  const competition = contested === undefined ? aiCompetitionLevel(fa, save.seed, save.season) : contested ? 25 : 0;
  const chemistry = contested === undefined ? undefined : getChemistry(save.id, team.id).overall;
  return evaluateOffer(fa, { years, avgSalary, option, core, chemistry }, team, save.seed,
    `fa:${save.season}:${shortId(player.id)}`, competition, save.season, player.lastTeamId === `${save.id}:${team.id}`);
}

function commitCoreRole(saveId: string, team: TradeTeam, playerId: string) {
  const ps = getPhaseState(saveId);
  const rotation = ps.rotation as Record<string, { starters: string[]; minutes: Record<string, number> }> | undefined;
  const previous = rotation?.[team.id];
  const available = getDb().select().from(playersT).where(eq(playersT.teamId, `${saveId}:${team.id}`)).all()
    .filter(p => p.status === "ACTIVE" && !p.injury?.weeksRemaining)
    .sort((a, b) => b.ratings.overall - a.ratings.overall)
    .map(p => shortId(p.id));
  const starters = new Set([playerId]);
  for (const id of [...(previous?.starters ?? []), ...available]) {
    if (starters.size === 5) break;
    if (available.includes(id)) starters.add(id);
  }
  if (starters.size === 5) setRotation(saveId, team.id, [...starters], { ...previous?.minutes, [playerId]: 36 }, playerId);
}

function activeBids(ps: Record<string, unknown>, save: SaveRow): FaBid[] {
  if (save.phase !== "FREE_AGENCY") return [];
  return (ps[`faBids:${save.season}`] as FaBid[] | undefined) ?? [];
}

function saveBids(save: SaveRow, bids: FaBid[]) {
  const phaseState = { ...getPhaseState(save.id), [`faBids:${save.season}`]: bids };
  getDb().update(saves).set({ phaseState: phaseState as never, updatedAt: now() }).where(eq(saves.id, save.id)).run();
}

function bestRival(save: SaveRow, ps: Record<string, unknown>, player: FaRow, bid: FaBid) {
  const ask = askingSalaryFor(player.contract, player.yearsPro, player.ratings.overall, player.age, save.season);
  const max = maxContractValue(player.yearsPro, 1, save.season).firstYear;
  const money = seasonMoney(save.season);
  const years = player.age >= 32 ? 2 : 3;
  let best: { team: TradeTeam; salary: number; years: number; score: number; mechanism: SigningMechanism } | null = null;
  const teams = getDb().select().from(teamsT).where(eq(teamsT.saveId, save.id)).all();
  const pending = new Set(listOfferSheets(save.id).map(sheet => sheet.fromTeamId));
  for (const row of teams) {
    if (row.id === ps.userTeamId || pending.has(row.id)) continue;
    const team = toTradeTeam(save.id, shortId(row.id));
    const cap = capSnapshot(team.players, team.players.length, team.deadMoney, save.season);
    const { mle, bae } = faLimits(ps, save.season, row.id, cap);
    const budget = player.lastTeamId === row.id ? max : Math.max(cap.capSpace, mle, years <= 2 ? bae : 0, money.minimumSalary);
    const rng = rngFor(save.seed, `fa-rival:${save.season}:${bid.playerId}:${team.id}`);
    const ceiling = ask * rng.float(1.04, 1.17);
    const target = bid.round === 1 ? ask * rng.float(0.95, 1.02)
      : Math.min(ceiling, Math.max(ask * (0.97 + bid.round * 0.04), bid.salary * 1.03));
    const salary = round2(Math.min(max, budget, Math.max(money.minimumSalary, target)));
    const room = signingRoom(save, ps, team, player, years, salary);
    if (!room.ok || salary < ask * 0.88) continue;
    const result = assessFaOffer(save, team, player, years, salary, null, false, true);
    if (result.accept && (!best || result.score > best.score)) {
      best = { team, salary, years, score: result.score, mechanism: room.mechanism };
    }
  }
  return best;
}

function playFaRound(save: SaveRow, bid: FaBid, action: BidAction | null): BidResult {
  const db = getDb();
  const ps = getPhaseState(save.id);
  if (save.phase !== "FREE_AGENCY") return { message: "自由市场已关闭" };
  const bids = activeBids(ps, save);
  const others = bids.filter(item => item.id !== bid.id && item.expiresOn > save.currentDate);
  if (action === null) {
    const existing = bids.find(item => item.playerId === bid.playerId && item.expiresOn > save.currentDate);
    if (existing) return { message: "该球员已有竞价，请继续当前轮次", bid: existing };
  }
  if (action === "withdraw") {
    saveBids(save, others);
    return { message: "已撤回报价" };
  }
  const player = db.select().from(playersT).where(eq(playersT.id, `${save.id}:${bid.playerId}`)).get();
  if (!player || player.status !== "FREE_AGENT" || player.teamId || listOfferSheets(save.id).some(sheet => sheet.playerId === player.id)) {
    if (action) saveBids(save, others);
    return { message: "球员已签约或正在等待匹配报价单" };
  }
  if ((ps[`waived:${save.season}`] as string[] | undefined)?.includes(bid.playerId)) return { message: "本赛季裁掉的球员不可回签" };
  const user = toTradeTeam(save.id, stripId(String(ps.userTeamId)));
  const max = maxContractValue(player.yearsPro, 1, save.season).firstYear;
  if (!Number.isInteger(bid.years) || bid.years < 1 || bid.years > CBA.maxContractYears || bid.salary > max || (bid.teamOption && bid.years < 2)) {
    return { message: `合同年限或金额不合法，顶薪 ${max}M，选项合同至少两年` };
  }
  const previous = { ...bid };
  if (action === "raise") {
    const cap = capSnapshot(user.players, user.players.length, user.deadMoney, save.season);
    const { mle, bae } = faLimits(ps, save.season, String(ps.userTeamId), cap);
    const budget = player.lastTeamId === ps.userTeamId ? max : Math.max(cap.capSpace, bid.years <= 4 ? mle : 0, bid.years <= 2 ? bae : 0);
    bid.salary = round2(Math.min(max, budget, Math.max(bid.salary * 1.08, bid.rivalSalary * 1.02)));
    if (bid.salary <= previous.salary && signingRoom(save, ps, user, player, previous.years, previous.salary).ok) {
      return { message: "报价已达可用上限", bid: previous };
    }
  } else if (action === "option") {
    if (bid.years < 2 || bid.playerOption) return { message: "球员选项至少需要两年且只能添加一次", bid: previous };
    bid.playerOption = true;
    bid.teamOption = false;
  } else if (action === "core") {
    if (bid.core) return { message: "已承诺首发及核心球权", bid: previous };
    bid.core = true;
  } else if (action !== null && action !== "hold") {
    return { message: "无效竞价操作", bid: previous };
  }
  const room = signingRoom(save, ps, user, player, bid.years, bid.salary);
  if (!room.ok) {
    if (action) saveBids(save, others);
    return { message: room.reason };
  }
  if (action) bid.round++;
  const rival = bestRival(save, ps, player, bid);
  bid.rival = rival?.team.abbr ?? null;
  bid.rivalSalary = rival?.salary ?? 0;
  const option = bid.teamOption ? "TO" : null;
  const result = assessFaOffer(save, user, player, bid.years, bid.salary, bid.playerOption ? "PO" : option, bid.core, !!rival);
  bid.leading = result.accept && (!rival || result.score >= rival.score);
  if (bid.round < 3) {
    saveBids(save, [...others, bid]);
    return { message: `${player.name} 第 ${bid.round} 轮，意愿 ${result.interest}/100。${result.blockers.join("；")}`, bid };
  }
  saveBids(save, others);
  if (rival && !bid.leading) {
    const fullId = `${save.id}:${rival.team.id}`;
    const message = `${rival.team.abbr} 以 ${rival.salary}M × ${rival.years} 年截胡 ${player.name}`;
    if (isRestrictedFa(player) && player.lastTeamId === ps.userTeamId) {
      const sheet: FaOfferSheet = { mechanism: rival.mechanism, id: `sheet:${bid.id}`, playerId: player.id, fromTeamId: fullId, salary: rival.salary, years: rival.years, expiresOn: isoAddDays(save.currentDate, 3) };
      const phaseState = { ...getPhaseState(save.id), [`offerSheets:${save.season}`]: [...listOfferSheets(save.id), sheet] };
      db.update(saves).set({ phaseState: phaseState as never }).where(eq(saves.id, save.id)).run();
      logEvent(save.id, "FA", message + "，3 天内可匹配", { sheetId: sheet.id });
      return { message: message + "，3 天内可匹配报价单" };
    }
    signMarketPlayer(db, save.season, fullId, player, rival.salary, rival.years);
    consumeFaException(save, fullId, rival.mechanism);
    recomputeTeamRoles(db, save.id, fullId);
    logEvent(save.id, "FA", message, { playerId: player.id, teamId: fullId });
    return { message };
  }
  const signed = applyFaOffer(save.id, bid.playerId, bid.years, bid.salary, option, false, bid);
  if (!signed.accepted) return { message: signed.reason ?? "球员拒绝报价" };
  const terms = [room.reason, bid.playerOption && "末年球员选项", bid.teamOption && "末年球队选项", bid.core && "首发核心"];
  return { message: `签约成功：${player.name} ${bid.salary}M × ${bid.years} 年，${terms.filter(Boolean).join("，")}` };
}

export interface FaBid {
  id: string;
  playerId: string;
  round: number;
  years: number;
  salary: number;
  playerOption: boolean;
  teamOption: boolean;
  core: boolean;
  rival: string | null;
  rivalSalary: number;
  leading: boolean;
  expiresOn: string;
}

type BidAction = "raise" | "option" | "core" | "hold" | "withdraw";
type BidResult = { message: string; bid?: FaBid };

export function getFaMarket(saveId: string): { mle: number; bae: number; bids: FaBid[] } {
  const save = gmSave(saveId);
  if (save.phase !== "FREE_AGENCY") return { mle: 0, bae: 0, bids: [] };
  const ps = getPhaseState(saveId);
  const team = toTradeTeam(saveId, stripId(String(ps.userTeamId)));
  const cap = capSnapshot(team.players, team.players.length, team.deadMoney, save.season);
  const limits = faLimits(ps, save.season, String(ps.userTeamId), cap);
  return { ...limits, bids: activeBids(ps, save).filter(bid => bid.expiresOn > save.currentDate) };
}

export function openFaBid(saveId: string, playerId: string, years: number, salary: number, option: "TO" | null = null): BidResult {
  return getDb().transaction(() => {
    const save = gmSave(saveId);
    if (option !== null && option !== "TO") return { message: "签约选项只支持 TO" };
    if (!Number.isFinite(salary) || salary < seasonMoney(save.season).minimumSalary) return { message: "报价须为不低于联盟底薪的有效年薪" };
    const bid: FaBid = {
      id: uuid().slice(0, 12), playerId, years, salary: round2(salary), round: 1,
      playerOption: false, teamOption: option === "TO", core: false,
      rival: null, rivalSalary: 0, leading: false, expiresOn: isoAddDays(save.currentDate, 3),
    };
    return playFaRound(save, bid, null);
  });
}

export function respondFaBid(saveId: string, id: string, round: number, action: BidAction): BidResult {
  return getDb().transaction(() => {
    const save = gmSave(saveId);
    const bid = activeBids(getPhaseState(saveId), save).find(item => item.id === id);
    if (!bid || bid.round !== round || bid.expiresOn <= save.currentDate) return { message: "竞价已过期或该轮已处理" };
    return playFaRound(save, bid, action);
  });
}

export interface FaOfferResult {
  accepted: boolean;
  mechanism?: SigningMechanism;
  interest: number;
  reason?: string;
  reasons?: string[];
  minimumYears?: number;
  requiredInterest?: number;
  restricted?: boolean;
}

export function submitFaOffer(saveId: string, playerId: string, years: number, avgSalary: number, option: "TO" | null = null) {
  return getDb().transaction(() => applyFaOffer(saveId, playerId, years, avgSalary, option, false));
}

export function previewFaOffer(saveId: string, playerId: string, years: number, avgSalary: number, option: "TO" | null = null,
  limits: { maxYears?: number; maxSalary?: number } = {}) {
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  const player = getDb().select().from(playersT).where(eq(playersT.id, `${saveId}:${playerId}`)).get();
  if (!player) throw new EngineError("NO_PLAYER", "球员不存在");
  const result = applyFaOffer(saveId, playerId, years, avgSalary, option, true);
  const maxSalary = Math.min(limits.maxSalary ?? avgSalary, maxContractValue(player.yearsPro, 1, save.season).firstYear);
  const maxYears = Math.min(limits.maxYears ?? years, CBA.maxContractYears);
  const team = toTradeTeam(saveId, stripId(getPhaseState(saveId).userTeamId as string));
  const money = seasonMoney(save.season);
  const cap = capSnapshot(team.players.map((p) => ({ contract: p.contract })), team.players.length, team.deadMoney ?? 0, save.season);
  const { mle, bae } = getFaMarket(saveId);
  const ceilings = [...new Set([maxSalary, cap.capSpace, mle, bae, money.minimumSalary])]
    .filter((salary) => salary >= money.minimumSalary && salary <= maxSalary).sort((a, b) => b - a);
  let alternative: { years: number; avgSalary: number; option: "TO" | null; interest: number } | null = null;
  for (let term = option ? 2 : 1; term <= maxYears; term++) {
    const ceiling = ceilings.find((salary) => applyFaOffer(saveId, playerId, term, salary, option, true).accepted);
    if (ceiling === undefined) continue;
    let low = seasonMoney(save.season).minimumSalary;
    let high = ceiling;
    for (let step = 0; step < 18; step++) {
      const mid = (low + high) / 2;
      if (applyFaOffer(saveId, playerId, term, mid, option, true).accepted) high = mid;
      else low = mid;
    }
    const salary = Math.ceil(high * 100) / 100;
    const checked = applyFaOffer(saveId, playerId, term, salary, option, true);
    if (salary <= maxSalary + 0.000001 && checked.accepted) {
      alternative = { years: term, avgSalary: salary, option, interest: checked.interest };
      break;
    }
  }
  return { ...result, player: player.name, terms: { years, avgSalary, option },
    limits: { maxYears, maxSalary }, alternative,
    guidance: alternative ? "预算内存在可接受方案，预演不会签约" : "当前年限、预算与选项条件下没有可接受方案；不要自行放宽条件" };
}

function applyFaOffer(saveId: string, playerId: string, years: number, avgSalary: number, option: "TO" | null, preview: boolean, bid?: FaBid): FaOfferResult {
  if (!Number.isInteger(years) || years < 1 || years > CBA.maxContractYears || !Number.isFinite(avgSalary) || avgSalary < 0) {
    throw new EngineError("CONTRACT", "需要合法的合同年限和年薪");
  }
  if (option !== null && option !== "TO") throw new EngineError("CONTRACT", "签约选项只支持 TO（末年球队选项）");
  if (option === "TO" && years < 2) throw new EngineError("CONTRACT", "球队选项合同至少两年，选项在最后一年");
  const db = getDb();
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  if (save.phase !== "FREE_AGENCY" && save.phase !== "REGULAR_SEASON") {
    throw new EngineError("WRONG_PHASE", "只能在自由市场或常规赛期间签约");
  }
  const inSeason = save.phase === "REGULAR_SEASON";
  const player = db.select().from(playersT).where(eq(playersT.id, `${saveId}:${playerId}`)).get();
  if (!player || player.status !== "FREE_AGENT") throw new EngineError("NOT_FA", "该球员不是自由球员");

  // Determine user's team (single-GM game: the save's chosen team = first team? Store in phaseState.userTeamId)
  const ps = getPhaseState(saveId);
  const userTeamId = (ps.userTeamId as string) ?? null;
  if (!userTeamId) throw new EngineError("NO_USER_TEAM", "存档未选择球队");
  const userShort = userTeamId.includes(":") ? userTeamId.split(":").pop()! : userTeamId;

  // Reacquisition bar: a player you waived this season can't come back until
  // next league year — otherwise waive-and-resign launders salary into dead
  // money plus a minimum deal.
  const waivedThisSeason = new Set<string>((ps[`waived:${save.season}`] as string[] | undefined) ?? []);
  if (waivedThisSeason.has(playerId)) {
    return { accepted: false as const, reason: "本赛季被你裁掉的球员不可回签（CBA 回签禁令）", interest: 0 };
  }

  const team = toTradeTeam(saveId, userShort);

  // The simulation simplifies in-season signings to rest-of-season minimum
  // deals. Actual NBA teams have additional contract and exception options.
  if (inSeason) {
    if (option || years !== 1 || Math.abs(avgSalary - seasonMoney(save.season).minimumSalary) > 0.01) {
      return { accepted: false, interest: 0, reason: "常规赛只能签 1 年剩余赛季底薪，不能附球队选项" };
    }
    const rosterAfterInSeason = team.players.length + 1;
    if (rosterAfterInSeason > CBA.maxRosterSize) {
      return { accepted: false as const, reason: `签约后人数超过常规赛上限 ${CBA.maxRosterSize}`, interest: 0 };
    }
    // Unsigned-by-December players have no leverage — they take the minimum.
    // Interest still varies: ring-chasers prefer contenders, warm bodies sign
    // with anyone offering a roster spot.
    const teamQuality = team.players.reduce((a, p) => a + p.ratings.overall, 0) / Math.max(1, team.players.length);
    const rng = rngFor(save.seed, `fa-inseason:${save.season}:${playerId}`);
    const interest = Math.round(Math.max(0, Math.min(100, 52 + (teamQuality - 74) * 1.6 + rng.float(-10, 10))));
    if (preview) return { accepted: interest >= 45, interest, requiredInterest: 45, minimumYears: 1,
      reason: interest < 45 ? "球员兴趣不足，不愿底薪加盟" : undefined, reasons: ["常规赛剩余赛季底薪合同"] };
    db.insert(faOffersT)
      .values({ id: uuid(), saveId, playerId: `${saveId}:${playerId}`, teamId: `${saveId}:${userShort}`, years, avgSalary, status: interest >= 45 ? "ACCEPTED" : "REJECTED", createdAt: now(), note: interest >= 45 ? "赛季中底薪签约" : "兴趣不足，拒绝底薪" })
      .run();
    if (interest < 45) {
      logEvent(saveId, "FA", `底薪报价被拒：${player.name}（兴趣度 ${interest}/100）`, { playerId });
      return { accepted: false as const, reason: `球员兴趣不足（${interest}/100），不愿底薪加盟`, interest };
    }
    db.update(playersT)
      .set({
        teamId: `${saveId}:${userShort}`,
        lastTeamId: `${saveId}:${userShort}`,
        status: "ACTIVE",
        role: "BENCH",
        contract: {
          type: "MINIMUM",
          years: [{ season: save.season, salary: avgSalary }],
          birdRights: false,
          noTrade: false,
          option: null,
          signedSeason: save.season,
        },
      })
      .where(eq(playersT.id, `${saveId}:${playerId}`))
      .run();
    logEvent(saveId, "FA", `赛季中底薪签约：${player.name} 加盟 ${userShort}`, { playerId, teamId: userShort });
    return { accepted: true as const, interest, reasons: ["赛季中底薪签约（剩余赛季）"] };
  }

  if (!preview && !bid && activeBids(ps, save).some(item => item.playerId === playerId && item.expiresOn > save.currentDate)) {
    return { accepted: false, reason: "该球员正在竞价，请先处理当前报价", interest: 0 };
  }
  if (listOfferSheets(saveId).some(sheet => sheet.playerId === player.id)) {
    return { accepted: false, reason: "该球员已有受限报价单，请先处理匹配权", interest: 0 };
  }

  // CBA contract bounds: nothing below the league minimum, nothing above the
  // player's service-tier max. Sub-minimum deals are free money; over-max is
  // cap fraud.
  const money = seasonMoney(save.season);
  if (avgSalary < money.minimumSalary) {
    return { accepted: false as const, reason: `报价低于联盟底薪 ${money.minimumSalary.toFixed(2)}M`, interest: 0 };
  }
  const playerMax = maxContractValue(player.yearsPro, 1, save.season).firstYear;
  if (avgSalary > playerMax) {
    return { accepted: false as const, reason: `报价超过顶薪上限 ${playerMax.toFixed(2)}M/年`, interest: 0 };
  }
  // Bird rights: re-signing a player who finished his contract with us is
  // allowed over the cap (and aprons), up to his max-contract tier. Roster
  // size limits still apply.
  const isBird = player.lastTeamId === `${saveId}:${userShort}`;
  const afford = signingRoom(save, ps, team, player, years, avgSalary);
  const contractOption = bid?.playerOption ? "PO" : option;
  const evalResult = assessFaOffer(save, team, player, years, avgSalary, contractOption, bid?.core, bid ? !!bid.rival : undefined);

  const recordOffer = (status: "ACCEPTED" | "REJECTED", note?: string) =>
    !preview && db
      .insert(faOffersT)
      .values({ id: uuid(), saveId, playerId: `${saveId}:${playerId}`, teamId: `${saveId}:${userShort}`, years, avgSalary, status, createdAt: now(), note: note ?? null })
      .run();

  if (!afford.ok) {
    recordOffer("REJECTED", afford.reason);
    return { accepted: false, reason: afford.reason, interest: evalResult.interest, minimumYears: evalResult.minimumYears, requiredInterest: evalResult.requiredInterest };
  }
  if (!evalResult.accept) {
    recordOffer("REJECTED", evalResult.reasons.join("；").slice(0, 200));
    if (!preview) logEvent(saveId, "FA", `报价被拒：${player.name}（${avgSalary.toFixed(1)}M × ${years} 年，兴趣度 ${evalResult.interest}/100）`, { playerId, years, avgSalary, reasons: evalResult.reasons });
    return { accepted: false, mechanism: afford.mechanism, reason: evalResult.blockers.join("；"), reasons: evalResult.reasons, interest: evalResult.interest, minimumYears: evalResult.minimumYears, requiredInterest: evalResult.requiredInterest };
  }

  if (preview) return { accepted: true, mechanism: afford.mechanism, interest: evalResult.interest, reasons: evalResult.reasons,
    minimumYears: evalResult.minimumYears, requiredInterest: evalResult.requiredInterest,
    restricted: isRestrictedFa(player) && player.lastTeamId !== userTeamId };

  // Restricted free agency: poaching another team's expired rookie is never
  // instant — the incumbent holds matching rights and usually keeps a good
  // young player. Matched = the offer sheet just re-signed him for them.
  if (isRestrictedFa(player) && player.lastTeamId && player.lastTeamId !== `${saveId}:${userShort}`) {
    const matchProb = player.ratings.overall >= 85 ? 0.85 : player.ratings.overall >= 75 ? 0.7 : 0.5;
    const rfaRng = rngFor(save.seed, `rfa-match:${save.season}:${playerId}`);
    if (rfaRng.chance(matchProb) && toTradeTeam(saveId, stripId(player.lastTeamId)).players.length < CBA.offseasonRosterMax) {
      const inc = player.lastTeamId;
      db.update(playersT)
        .set({
          teamId: inc,
          status: "ACTIVE",
          role: "BENCH",
          contract: {
            type: avgSalary >= money.salaryCap * 0.28 ? "MAX" : "VETERAN",
            years: Array.from({ length: years }, (_, i) => ({ season: save.season + i, salary: Math.round(avgSalary * 100) / 100 })),
            birdRights: true,
            noTrade: false,
            option: contractOption,
            signedSeason: save.season,
          },
        })
        .where(eq(playersT.id, `${saveId}:${playerId}`))
        .run();
      recomputeTeamRoles(db, saveId, inc);
      recordOffer("REJECTED", "母队匹配报价");
      logEvent(saveId, "FA", `${shortId(inc)} 匹配报价单，受限自由球员 ${player.name} 留队`, { playerId, teamId: inc, avgSalary });
      return { accepted: false as const, reason: `受限自由球员：母队 ${shortId(inc)} 匹配了你的报价，球员留队`, interest: evalResult.interest };
    }
  }

  db.transaction((tx) => {
    recordOffer("ACCEPTED");
    tx.update(playersT)
      .set({
        teamId: `${saveId}:${userShort}`,
        lastTeamId: `${saveId}:${userShort}`,
        status: "ACTIVE",
        role: "BENCH",
        contract: {
          type: avgSalary >= money.salaryCap * 0.28 ? "MAX" : "VETERAN",
          years: Array.from({ length: years }, (_, i) => ({ season: save.season + i, salary: Math.round(avgSalary * 100) / 100 })),
          birdRights: isBird,
          noTrade: false,
          option: contractOption,
          signedSeason: save.season,
        },
      })
      .where(eq(playersT.id, `${saveId}:${playerId}`))
      .run();
    // The new arrival changes the pecking order immediately — a re-signed
    // star shouldn't sit behind the rotation players he replaced.
    recomputeTeamRoles(tx, saveId, `${saveId}:${userShort}`);
  });
  consumeFaException(save, `${saveId}:${userShort}`, afford.mechanism);
  if (bid?.core) commitCoreRole(saveId, team, playerId);
  const extras = [contractOption === "PO" ? "末年球员选项" : option ? "末年球队选项" : "", bid?.core ? "首发及核心球权" : ""].filter(Boolean);
  logEvent(saveId, "FA", `签约成功：${player.name} ${avgSalary.toFixed(1)}M × ${years} 年（${[afford.reason, ...extras].join("，")}）`, { playerId, years, avgSalary, reasons: evalResult.reasons });
  return { accepted: true as const, interest: evalResult.interest, reasons: evalResult.reasons };
}

// ---------------------------------------------------------------------------
// Waivers & dead money
// ---------------------------------------------------------------------------

type DeadCapEntry = { season: number; salary: number };

function deadCapTable(saveId: string): Record<string, DeadCapEntry[]> {
  const ps = getPhaseState(saveId);
  return ((ps.deadCap as Record<string, DeadCapEntry[]>) ?? {}) as Record<string, DeadCapEntry[]>;
}

/** Dead-money cap hit for a team in the save's current season (short team id). */
export function deadCapHit(saveId: string, teamShortId: string): number {
  const save = getSave(saveId);
  if (!save) return 0;
  const entries = deadCapTable(saveId)[teamShortId] ?? [];
  return round2(entries.filter((e) => e.season === save.season).reduce((a, e) => a + e.salary, 0));
}

/** All remaining dead-cap obligations for a team (short team id). */
export function deadCapEntries(saveId: string, teamShortId: string): DeadCapEntry[] {
  return deadCapTable(saveId)[teamShortId] ?? [];
}

/**
 * Waive a player from the user's roster. The player becomes a free agent and
 * every remaining guaranteed year stays on the books as dead money — the cap
 * snapshot counts it via deadCapHit, so waiving a big contract frees a roster
 * spot but never frees the money.
 */
export function waivePlayer(saveId: string, playerId: string, opts: { stretch?: boolean } = {}) {
  const db = getDb();
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  const ps = getPhaseState(saveId);
  const userTeamId = (ps.userTeamId as string) ?? null;
  if (!userTeamId) throw new EngineError("NO_USER_TEAM", "存档未选择球队");
  const userShort = userTeamId.includes(":") ? userTeamId.split(":").pop()! : userTeamId;

  const player = db.select().from(playersT).where(eq(playersT.id, `${saveId}:${playerId}`)).get();
  if (!player || player.teamId !== `${saveId}:${userShort}`) {
    throw new EngineError("NOT_OWNED", "该球员不在你的阵容中");
  }
  const roster = db
    .select()
    .from(playersT)
    .where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, `${saveId}:${userShort}`)))
    .all();
  if (roster.length - 1 < CBA.minRosterSize) {
    throw new EngineError("ROSTER_MIN", `裁员后人数将低于下限 ${CBA.minRosterSize} 人`);
  }

  const remaining = player.contract.years.filter((y) => y.season >= save.season);
  // Stretch provision (real CBA): remaining money spreads evenly over
  // 2×remainingYears+1 seasons — less dead money now, more of it later.
  const deadEntries: DeadCapEntry[] = opts.stretch && remaining.length
    ? (() => {
        const span = remaining.length * 2 + 1;
        const per = round2(remaining.reduce((a, y) => a + y.salary, 0) / span);
        return Array.from({ length: span }, (_, i) => ({ season: save.season + i, salary: per }));
      })()
    : remaining.map((y) => ({ season: y.season, salary: y.salary }));
  const total = round2(deadEntries.reduce((a, e) => a + e.salary, 0));

  db.transaction((tx) => {
    tx.update(playersT).set({ teamId: null, lastTeamId: null, status: "FREE_AGENT", role: "BENCH" }).where(eq(playersT.id, player.id)).run();
    const cur = deadCapTable(saveId);
    cur[userShort] = [...(cur[userShort] ?? []), ...deadEntries];
    // Reacquisition bar: you can't re-sign a player you waived this season —
    // otherwise waive-and-resign at the minimum is free cap laundering.
    const waivedKey = `waived:${save.season}`;
    const waived = new Set<string>((getPhaseState(saveId)[waivedKey] as string[] | undefined) ?? []);
    waived.add(playerId);
    tx.update(saves).set({ phaseState: { ...ps, deadCap: cur, [waivedKey]: [...waived] } as never, updatedAt: now() }).where(eq(saves.id, saveId)).run();
  });
  logEvent(saveId, "ROSTER", `裁掉 ${player.name}：${opts.stretch ? "延伸支付 " : ""}剩余合同共 ${total.toFixed(1)}M 分 ${deadEntries.length} 年计入死钱`, { playerId, deadEntries, total, stretch: !!opts.stretch });
  return { waived: player.name, deadMoney: deadEntries, total };
}

/**
 * Decline a team option that was auto-exercised at the season rollover.
 * Unlike waiving, declining an option year is FREE — unguaranteed money
 * never hits the books. Only available during the offseason window.
 */
export function declineOption(saveId: string, playerId: string) {
  const db = getDb();
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  if (save.phase !== "DRAFT" && save.phase !== "FREE_AGENCY") {
    throw new EngineError("WRONG_PHASE", "球队选项只能在休赛期（选秀/自由市场阶段）决定是否执行");
  }
  const ps = getPhaseState(saveId);
  const key = `toPending:${save.season}`;
  const pending = new Set<string>((ps[key] as string[] | undefined) ?? []);
  if (!pending.has(playerId)) {
    throw new EngineError("NO_OPTION", "该球员没有待决定的球队选项");
  }
  const userTeamId = String(ps.userTeamId ?? "");
  const player = db.select().from(playersT).where(eq(playersT.id, `${saveId}:${playerId}`)).get();
  if (!player || player.teamId !== userTeamId) {
    throw new EngineError("NOT_OWNED", "该球员不在你的阵容中");
  }
  pending.delete(playerId);
  db.transaction((tx) => {
    tx.update(playersT)
      // Declined option → unrestricted FA (flip off ROOKIE so isRestrictedFa
      // doesn't hand the incumbent matching rights it no longer holds).
      .set({ teamId: null, lastTeamId: userTeamId, status: "FREE_AGENT", role: "BENCH", contract: { ...player.contract, years: [], type: "VETERAN" } })
      .where(eq(playersT.id, player.id))
      .run();
    tx.update(saves).set({ phaseState: { ...ps, [key]: [...pending] } as never, updatedAt: now() }).where(eq(saves.id, saveId)).run();
  });
  logEvent(saveId, "ROSTER", `拒绝执行 ${player.name} 的球队选项（${player.contract.years[0]?.salary.toFixed(1) ?? "?"}M）——成为自由球员，无死钱`, { playerId });
  return { declined: player.name };
}

/**
 * Finalize a pending team option. The option year's salary is already on the
 * books (set during the offseason transition); "exercising" simply removes the
 * GM's right to decline, so the player counts as committed roster going forward.
 */
export function exerciseOption(saveId: string, playerId: string) {
  const db = getDb();
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  if (save.phase !== "DRAFT" && save.phase !== "FREE_AGENCY") {
    throw new EngineError("WRONG_PHASE", "球队选项只能在休赛期（选秀/自由市场阶段）决定是否执行");
  }
  const ps = getPhaseState(saveId);
  const key = `toPending:${save.season}`;
  const pending = new Set<string>((ps[key] as string[] | undefined) ?? []);
  if (!pending.has(playerId)) {
    throw new EngineError("NO_OPTION", "该球员没有待决定的球队选项");
  }
  const userTeamId = String(ps.userTeamId ?? "");
  const player = db.select().from(playersT).where(eq(playersT.id, `${saveId}:${playerId}`)).get();
  if (!player || player.teamId !== userTeamId) {
    throw new EngineError("NOT_OWNED", "该球员不在你的阵容中");
  }
  pending.delete(playerId);
  db.update(saves).set({ phaseState: { ...ps, [key]: [...pending] } as never, updatedAt: now() }).where(eq(saves.id, saveId)).run();
  logEvent(saveId, "ROSTER", `执行 ${player.name} 的球队选项（${player.contract.years[0]?.salary.toFixed(1) ?? "?"}M）`, { playerId });
  return { exercised: player.name };
}

/**
 * In-season AI signings: teams thin on healthy bodies — or with a star on
 * the shelf for weeks — dip into the minimum-salary market. Contenders
 * shop; tankers don't bother. Mirrors the user's in-season signing lever.
 */
function runAiInSeasonSignings(saveId: string, date: string): number {
  const db = getDb();
  const save = getSave(saveId);
  if (!save || save.phase !== "REGULAR_SEASON") return 0;
  const ps = getPhaseState(saveId);
  const userFull = (ps.userTeamId as string | undefined) ?? null;
  const rng = rngFor(save.seed, `inszn-fa:${save.season}:${date}`);
  const money = seasonMoney(save.season);

  const pool = db
    .select()
    .from(playersT)
    .where(and(eq(playersT.saveId, saveId), eq(playersT.status, "FREE_AGENT")))
    .all()
    .filter((p) => p.teamId === null)
    .sort((a, b) => b.ratings.overall - a.ratings.overall);
  if (!pool.length) return 0;

  const teams = db
    .select()
    .from(teamsT)
    .where(eq(teamsT.saveId, saveId))
    .all()
    .filter((t) => t.id !== userFull)
    .sort(() => rng.float(0, 1) - rng.float(0, 1));

  let signed = 0;
  const signedIds = new Set<string>();
  for (const t of teams) {
    if (signed >= 2) break;
    const roster = db
      .select()
      .from(playersT)
      .where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, t.id)))
      .all()
      .filter((p) => p.status === "ACTIVE" || p.status === "INJURED");
    const healthy = roster.filter((p) => p.status === "ACTIVE" && !(p.injury && p.injury.weeksRemaining > 0));
    const starOut = roster.some((p) => p.ratings.overall >= 82 && p.injury && p.injury.weeksRemaining >= 4);
    const thin = healthy.length < 13;
    if (!thin && !starOut) continue;
    // Full roster but a star is shelved: waive the cheapest end-of-bench body
    // to open a spot — real contenders churn the 15th man for injury cover.
    if (roster.length >= CBA.maxRosterSize) {
      if (!starOut || !rng.chance(0.7)) continue;
      const cut = roster
        .filter((p) => p.status === "ACTIVE" && !(p.injury && p.injury.weeksRemaining > 0))
        .sort((a, b) => (a.contract.years[0]?.salary ?? 0) - (b.contract.years[0]?.salary ?? 0) || a.ratings.overall - b.ratings.overall)[0];
      if (!cut || (cut.contract.years[0]?.salary ?? 99) > money.minimumSalary + 2) continue;
      const deadEntries = cut.contract.years.filter((y) => y.season >= save.season).map((y) => ({ season: y.season, salary: y.salary }));
      const cur = deadCapTable(saveId);
      const tShort = shortId(t.id);
      cur[tShort] = [...(cur[tShort] ?? []), ...deadEntries];
      db.update(playersT).set({ teamId: null, lastTeamId: t.id, status: "FREE_AGENT" }).where(eq(playersT.id, cut.id)).run();
      db.update(saves).set({ phaseState: { ...ps, deadCap: cur } as never, updatedAt: now() }).where(eq(saves.id, saveId)).run();
      logEvent(saveId, "ROSTER", `${tShort} 裁掉 ${cut.name} 腾位补伤病（死钱 ${deadEntries.reduce((a, e) => a + e.salary, 0).toFixed(1)}M）`, { playerId: cut.id, teamId: t.id });
      roster.splice(roster.indexOf(cut), 1);
    }
    // Rebuilders let it ride — the shopping list is a contender thing.
    // A genuine 8+ week star absence is an immediate roster problem. Do not
    // let the random shopping roll make an AI team ignore an obvious vacancy;
    // randomness still applies to thin-roster and ordinary depth signings.
    const urgency = starOut ? 1 : t.aiPhase === "REBUILD" ? 0.25 : thin ? 0.85 : 0.6;
    if (!rng.chance(urgency)) continue;
    const c = pool.find((p) => !signedIds.has(p.id));
    if (!c) break;
    db.update(playersT)
      .set({
        teamId: t.id,
        lastTeamId: t.id,
        status: "ACTIVE",
        role: "BENCH",
        contract: {
          type: "MINIMUM",
          years: [{ season: save.season, salary: money.minimumSalary }],
          birdRights: false,
          noTrade: false,
          option: null,
          signedSeason: save.season,
        },
      })
      .where(eq(playersT.id, c.id))
      .run();
    signedIds.add(c.id);
    signed++;
    logEvent(saveId, "FA", `${shortId(t.id)} 底薪签下 ${c.name}（赛季中补强）`, { playerId: c.id, teamId: t.id });
  }
  return signed;
}

/**
 * Contract extension — lock up a player BEFORE he reaches free agency.
 * Real CBA flavor: veterans are extendable with ≤2 seasons left; new money
 * is appended after existing years (existing salary can't be renegotiated);
 * the first extension year is capped at 140% of the final year's salary;
 * stars take a small security discount (~5%) but young upside players bet
 * on themselves and demand full asking. One extension window per player
 * per season.
 */
export function extendContract(saveId: string, playerId: string, extraYears: number, avgSalary: number) {
  const db = getDb();
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  if (save.phase !== "REGULAR_SEASON" && save.phase !== "DRAFT" && save.phase !== "PLAYOFFS") {
    throw new EngineError("WRONG_PHASE", "续约窗口在赛季中/选秀前（进入自由市场后请用签约）");
  }
  const ps = getPhaseState(saveId);
  const userFull = (ps.userTeamId as string | undefined) ?? null;
  const player = db.select().from(playersT).where(eq(playersT.id, `${saveId}:${playerId}`)).get();
  if (!player || player.teamId !== userFull) throw new EngineError("NO_PLAYER", "球员不在你的阵容中");
  const yearsLeft = player.contract.years.length;
  if (yearsLeft < 1) throw new EngineError("NO_CONTRACT", "球员合同已到期——请走自由市场签约");
  if (yearsLeft > 2) throw new EngineError("NOT_EXTENDABLE", `合同还剩 ${yearsLeft} 年——还剩 ≤2 年时才可提前续约`);
  if (!Number.isInteger(extraYears) || extraYears < 1 || extraYears > CBA.maxContractYears) {
    throw new EngineError("BAD_TERMS", `续约年限须为 1-${CBA.maxContractYears} 的整数（收到 ${extraYears}）`);
  }
  if (yearsLeft + extraYears > CBA.maxContractYears + 1) {
    throw new EngineError("BAD_TERMS", `续约后总长 ${yearsLeft + extraYears} 年超过上限 ${CBA.maxContractYears + 1} 年`);
  }
  const money = seasonMoney(save.season);
  if (!Number.isFinite(avgSalary) || avgSalary < money.minimumSalary - 0.001) {
    throw new EngineError("BAD_TERMS", `平均年薪须为不低于本赛季底薪 ${money.minimumSalary.toFixed(1)}M 的数值（收到 ${avgSalary}）`);
  }
  const playerMax = maxContractValue(player.yearsPro, 1, save.season).firstYear;
  if (avgSalary > playerMax + 0.001) {
    throw new EngineError("BAD_TERMS", `超过顶薪上限 ${playerMax.toFixed(1)}M/年`);
  }
  // CBA: the first extension year can't exceed 140% of the final contract
  // year OR 140% of the league-average salary, whichever is HIGHER — the
  // second leg is what lets a star on a cheap expiring deal extend at
  // something resembling market value instead of being capped by his
  // below-market final year.
  const lastYearSalary = player.contract.years[yearsLeft - 1].salary;
  const leagueAvgSalary = money.salaryCap / 15;
  const extensionCap = Math.max(lastYearSalary, leagueAvgSalary) * 1.4;
  if (avgSalary > extensionCap + 0.001) {
    throw new EngineError("BAD_TERMS", `续约首年上限 ${(extensionCap).toFixed(1)}M/年（max(末年 ${lastYearSalary.toFixed(1)}M, 联盟均薪 ${leagueAvgSalary.toFixed(1)}M) × 140%）`);
  }
  const extKey = `extended:${save.season}`;
  const extended = new Set((ps[extKey] as string[] | undefined) ?? []);
  if (extended.has(player.id)) throw new EngineError("ALREADY_EXTENDED", "本赛季已与其续约过——谈判不能反复");

  // The player's price: market asking with a security discount — unless he's
  // a young riser betting on himself, in which case it's full price.
  const { asking, risingStar, floor } = extensionTerms(player, save.season);
  const askingYears = Math.max(1, Math.min(4, player.age >= 32 ? 2 : 4));
  if (avgSalary < floor - 0.001 || extraYears < Math.min(askingYears, 2)) {
    logEvent(saveId, "FA", `续约谈判破裂：${player.name} 方要 ${floor.toFixed(1)}M/年起、至少 ${Math.min(askingYears, 2)} 年`, { playerId });
    return {
      extended: false as const,
      reason: `${player.name} 拒绝了续约报价——要价约 ${asking.toFixed(1)}M/年${risingStar ? "（新星不打折）" : "（可接受约 95% 要价）"}、至少 ${Math.min(askingYears, 2)} 年`,
      asking,
    };
  }

  db.transaction((tx) => {
    const lastSeason = player.contract.years[yearsLeft - 1].season;
    const newYears = Array.from({ length: extraYears }, (_, i) => ({ season: lastSeason + 1 + i, salary: Math.round(avgSalary * 100) / 100 }));
    tx.update(playersT)
      .set({
        contract: { ...player.contract, years: [...player.contract.years, ...newYears] },
        satisfaction: Math.min(100, player.satisfaction + 5),
      })
      .where(eq(playersT.id, player.id))
      .run();
    extended.add(player.id);
    tx.update(saves).set({ phaseState: { ...getPhaseState(saveId), [extKey]: [...extended] } as never, updatedAt: now() }).where(eq(saves.id, saveId)).run();
  });
  logEvent(saveId, "FA", `提前续约：${player.name} 续签 ${extraYears} 年 ${avgSalary.toFixed(1)}M/年（原合同剩 ${yearsLeft} 年）`, { playerId, extraYears, avgSalary });
  return { extended: true as const, asking };
}

/** Respond to an offer sheet on your restricted free agent: match keeps him
 * at the sheet's terms (Bird-style, may exceed the cap); declining or letting
 * it expire sends him to the offering team. */
export function respondOfferSheet(saveId: string, sheetId: string, match: boolean) {
  const db = getDb();
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  const sheetKey = `offerSheets:${save.season}`;
  const ps = getPhaseState(saveId);
  const sheets = [...((ps[sheetKey] as FaOfferSheet[] | undefined) ?? [])];
  const sheet = sheets.find((s) => s.id === sheetId);
  if (!sheet || save.phase !== "FREE_AGENCY" || save.currentDate >= sheet.expiresOn) throw new EngineError("NO_SHEET", "报价单不存在或已处理");
  const userFull = (ps.userTeamId as string | undefined) ?? null;
  const player = db.select().from(playersT).where(eq(playersT.id, sheet.playerId)).get();
  if (!player || player.status !== "FREE_AGENT" || player.lastTeamId !== userFull) throw new EngineError("NOT_FA", "球员已不在受限自由市场");

  const targetTeam = match ? userFull : sheet.fromTeamId;
  if (!targetTeam) throw new EngineError("NO_TEAM", "球队不存在");
  if (match && userFull) {
    const rosterCount = db.select().from(playersT).where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, userFull))).all()
      .filter((p) => p.status === "ACTIVE" || p.status === "INJURED").length;
    if (rosterCount + 1 > CBA.offseasonRosterMax) {
      throw new EngineError("ROSTER_MAX", `匹配后人数超过上限 ${CBA.offseasonRosterMax}`);
    }
  }
  db.transaction((tx) => {
    signMarketPlayer(tx, save.season, targetTeam, player, sheet.salary, sheet.years);
    if (!match) consumeFaException(save, targetTeam, sheet.mechanism);
    recomputeTeamRoles(tx, saveId, targetTeam);
    sheets.splice(sheets.indexOf(sheet), 1);
    tx.update(saves).set({ phaseState: { ...getPhaseState(saveId), [sheetKey]: sheets } as never, updatedAt: now() }).where(eq(saves.id, saveId)).run();
  });
  logEvent(saveId, "FA", match ? `匹配报价单：${player.name} 留队（${sheet.salary}M × ${sheet.years} 年）` : `放弃匹配：${player.name} 加盟 ${shortId(sheet.fromTeamId)}`, { sheetId, playerId: sheet.playerId });
  return { matched: match, player: player.name };
}

export function listOfferSheets(saveId: string): FaOfferSheet[] {
  const save = getSave(saveId);
  if (!save) return [];
  return ((getPhaseState(saveId)[`offerSheets:${save.season}`] as FaOfferSheet[] | undefined) ?? []);
}

/**
 * Manager-set rotation: 5 starters + optional per-player minute targets,
 * stored in phaseState.rotation[teamShort]. Same validation the API route
 * enforces — starters must be owned, distinct, and available.
 */
export function setRotation(saveId: string, teamShortId: string, starters: string[], minutes?: Record<string, number>, newCore?: string) {
  const db = getDb();
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  const teamShort = teamShortId.includes(":") ? teamShortId.split(":").pop()! : teamShortId;
  const roster = db
    .select()
    .from(playersT)
    .where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, `${saveId}:${teamShort}`)))
    .all();
  if (new Set(starters).size !== 5) throw new EngineError("DUP_STARTERS", "首发必须是 5 名不同球员");
  const byShort = new Map(roster.map((p) => [p.id.split(":").slice(1).join(":"), p]));
  for (const pid of starters) {
    const p = byShort.get(pid);
    if (!p) throw new EngineError("NOT_OWNED", `球员 ${pid} 不在该队阵容中`);
    if (p.status === "INJURED" || (p.injury && p.injury.weeksRemaining > 0)) {
      throw new EngineError("STARTER_UNAVAILABLE", `${p.name} 伤停中，不能首发`);
    }
  }
  const ps = getPhaseState(saveId);
  const rotation = { ...(ps.rotation as LeagueState["rotation"]) };
  const cores = new Set(rotation[teamShort]?.coreIds);
  if (newCore) cores.add(newCore);
  const coreIds = starters.filter(id => cores.has(id));
  rotation[teamShort] = { starters, minutes: minutes ?? {}, ...(coreIds.length ? { coreIds } : {}) };
  db.update(saves).set({ phaseState: { ...ps, rotation } as never, updatedAt: now() }).where(eq(saves.id, saveId)).run();
  const nameOf = (pid: string) => byShort.get(pid)?.name ?? pid;
  logEvent(saveId, "SYSTEM", `更新轮换：${teamShort} 首发 ${starters.map(nameOf).join("、")}`, { teamId: teamShort });
  return { rotation: rotation[teamShort] };
}

// ---------------------------------------------------------------------------
// God Mode
// ---------------------------------------------------------------------------

type GodRatingField =
  | "overall"
  | "inside"
  | "finishing"
  | "shooting"
  | "threePoint"
  | "freeThrow"
  | "playmaking"
  | "rebounding"
  | "perimeterD"
  | "interiorD"
  | "usageTendency"
  | "potential"
  | "potentialLow"
  | "potentialHigh";

const GOD_RATING_FIELDS = new Set<GodRatingField>([
  "overall",
  "inside",
  "finishing",
  "shooting",
  "threePoint",
  "freeThrow",
  "playmaking",
  "rebounding",
  "perimeterD",
  "interiorD",
  "usageTendency",
  "potential",
  "potentialLow",
  "potentialHigh",
]);

function normaliseGodRating(fieldInput: unknown, valueInput: unknown) {
  const field = String(fieldInput) as GodRatingField;
  if (!GOD_RATING_FIELDS.has(field)) throw new EngineError("BAD_RATING", `不支持修改球员数值：${String(fieldInput)}`);
  const value = Number(valueInput);
  if (!Number.isFinite(value)) throw new EngineError("BAD_RATING", `${field} 必须是有效数字`);
  if (field === "usageTendency") return { field, value: Math.round(Math.max(0, Math.min(1, value)) * 100) / 100 };
  return { field, value: Math.round(Math.max(25, Math.min(99, value))) };
}

function applyGodRating(ratings: PlayerRatings, fieldInput: unknown, valueInput: unknown) {
  const { field, value } = normaliseGodRating(fieldInput, valueInput);
  const next = { ...ratings };

  if (field === "shooting" || field === "threePoint") {
    // The model keeps both names for compatibility; simulation and UI use
    // threePoint, while older imports may still read shooting.
    next.shooting = value;
    next.threePoint = value;
  } else if (field === "potential") {
    next.potential = value;
    const width = next.potentialLow != null && next.potentialHigh != null
      ? Math.max(0, next.potentialHigh - next.potentialLow)
      : 0;
    const low = Math.max(25, Math.min(99 - width, value - Math.round(width / 2)));
    next.potentialLow = low;
    next.potentialHigh = low + width;
  } else if (field === "potentialLow") {
    next.potentialLow = Math.min(value, next.potentialHigh ?? 99);
    if (next.potential != null) next.potential = Math.max(next.potentialLow, next.potential);
  } else if (field === "potentialHigh") {
    next.potentialHigh = Math.max(value, next.potentialLow ?? 25);
    if (next.potential != null) next.potential = Math.min(next.potentialHigh, next.potential);
  } else {
    (next as unknown as Record<GodRatingField, number>)[field] = value;
  }

  return { ratings: next, field, value };
}

export function setGodMode(saveId: string, enabled: boolean) {
  const db = getDb();
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  db.update(saves).set({ godMode: enabled, updatedAt: now() }).where(eq(saves.id, saveId)).run();
  logEvent(saveId, "GOD", enabled ? "GOD MODE 已开启：所有上帝操作将被记录并可撤销" : "GOD MODE 已关闭", {}, { godMode: true });
  return { godMode: enabled };
}

function snapshotForUndo(saveId: string, label: string) {
  const db = getDb();
  const state = {
    teams: db.select().from(teamsT).where(eq(teamsT.saveId, saveId)).all(),
    players: db.select().from(playersT).where(eq(playersT.saveId, saveId)).all(),
    picks: db.select().from(picksT).where(eq(picksT.saveId, saveId)).all(),
    save: getSave(saveId),
  };
  db.insert(godSnapshotsT).values({ id: uuid(), saveId, at: now(), label, snapshot: state as never }).run();
  // keep last 5
  const all = db.select().from(godSnapshotsT).where(eq(godSnapshotsT.saveId, saveId)).orderBy(desc(godSnapshotsT.at), desc(sql`rowid`)).all();
  for (const old of all.slice(5)) db.delete(godSnapshotsT).where(eq(godSnapshotsT.id, old.id)).run();
}

/** Execute a God Mode trade and make it the latest undoable God operation. */
export function godForceTrade(saveId: string, parties: TradeParty[]) {
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  if (!save.godMode) throw new EngineError("GOD_OFF", "GOD MODE 未开启");
  snapshotForUndo(saveId, "forceTrade");
  return executeTrade(saveId, parties, { godMode: true, force: true, note: "Telegram/微信上帝模式强制交易" });
}

export function godOp(saveId: string, op: string, params: Record<string, unknown>) {
  const db = getDb();
  const save = getSave(saveId);
  if (!save) throw new EngineError("NO_SAVE", "存档不存在");
  if (!save.godMode) throw new EngineError("GOD_OFF", "GOD MODE 未开启");

  // "undo" reads its target snapshot below; snapshotting first would make the
  // undo op see its own snapshot as the latest one.
  if (op !== "undo") snapshotForUndo(saveId, op);

  switch (op) {
    case "setRating": {
      const playerId = String(params.playerId);
      const p = db.select().from(playersT).where(eq(playersT.id, `${saveId}:${playerId}`)).get();
      if (!p) throw new EngineError("NO_PLAYER", "球员不存在");
      const applied = applyGodRating(p.ratings, params.field, params.value);
      db.update(playersT).set({ ratings: applied.ratings }).where(eq(playersT.id, p.id)).run();
      if (p.teamId) recomputeTeamRoles(db, saveId, p.teamId);
      logEvent(saveId, "GOD", `GOD MODE：修改 ${p.name} 的 ${applied.field} → ${applied.value}`, { playerId, field: applied.field, value: applied.value }, { godMode: true });
      return { ok: true, field: applied.field, value: applied.value };
    }
    case "setRatings": {
      const playerId = String(params.playerId);
      const values = params.values;
      if (!values || typeof values !== "object" || Array.isArray(values)) throw new EngineError("BAD_RATING", "批量能力值必须是对象");
      const p = db.select().from(playersT).where(eq(playersT.id, `${saveId}:${playerId}`)).get();
      if (!p) throw new EngineError("NO_PLAYER", "球员不存在");
      let ratings = p.ratings;
      const changed: Record<string, number> = {};
      for (const [field, value] of Object.entries(values as Record<string, unknown>)) {
        const applied = applyGodRating(ratings, field, value);
        ratings = applied.ratings;
        changed[applied.field] = applied.value;
      }
      if (!Object.keys(changed).length) throw new EngineError("BAD_RATING", "至少需要修改一项能力值");
      db.update(playersT).set({ ratings }).where(eq(playersT.id, p.id)).run();
      if (p.teamId) recomputeTeamRoles(db, saveId, p.teamId);
      logEvent(saveId, "GOD", `GOD MODE：批量修改 ${p.name} 能力值（${Object.entries(changed).map(([field, value]) => `${field}=${value}`).join("，")}）`, { playerId, values: changed }, { godMode: true });
      return { ok: true, fields: Object.keys(changed), ratings };
    }
    case "setAge":
    case "setSatisfaction": {
      const playerId = String(params.playerId);
      const value = Number(params.value);
      const p = db.select().from(playersT).where(eq(playersT.id, `${saveId}:${playerId}`)).get();
      if (!p) throw new EngineError("NO_PLAYER", "球员不存在");
      if (op === "setAge") db.update(playersT).set({ age: Math.max(18, Math.min(45, value)) }).where(eq(playersT.id, `${saveId}:${playerId}`)).run();
      else db.update(playersT).set({ satisfaction: Math.max(0, Math.min(100, value)) }).where(eq(playersT.id, `${saveId}:${playerId}`)).run();
      logEvent(saveId, "GOD", `GOD MODE：修改 ${p.name} 的 ${op === "setAge" ? "年龄" : "满意度"} → ${value}`, { playerId, value }, { godMode: true });
      return { ok: true };
    }
    case "setContract": {
      const playerId = String(params.playerId);
      const years = Math.max(0, Math.min(6, Number(params.years)));
      const salary = Math.max(0, Number(params.salary));
      const p = db.select().from(playersT).where(eq(playersT.id, `${saveId}:${playerId}`)).get();
      if (!p) throw new EngineError("NO_PLAYER", "球员不存在");
      db.update(playersT)
        .set({
          contract: {
            type: "VETERAN",
            years: Array.from({ length: years }, (_, i) => ({ season: save.season + i, salary })),
            birdRights: false,
            noTrade: false,
            option: null,
            signedSeason: save.season,
          },
        })
        .where(eq(playersT.id, `${saveId}:${playerId}`))
        .run();
      logEvent(saveId, "GOD", `GOD MODE：修改 ${p.name} 合同 → ${salary}M × ${years} 年`, { playerId, years, salary }, { godMode: true });
      return { ok: true };
    }
    case "setInjury": {
      const playerId = String(params.playerId);
      const weeks = Math.max(0, Math.min(52, Number(params.weeks)));
      const p = db.select().from(playersT).where(eq(playersT.id, `${saveId}:${playerId}`)).get();
      if (!p) throw new EngineError("NO_PLAYER", "球员不存在");
      db.update(playersT)
        .set({
          injury: weeks > 0 ? { description: String(params.description ?? "强制伤停"), weeksRemaining: weeks, severity: weeks > 6 ? "SEVERE" : weeks > 2 ? "MODERATE" : "MINOR" } : null,
          status: weeks > 0 ? "INJURED" : "ACTIVE",
        })
        .where(eq(playersT.id, `${saveId}:${playerId}`))
        .run();
      logEvent(saveId, "GOD", `GOD MODE：设置 ${p.name} 伤情 → ${weeks} 周`, { playerId, weeks }, { godMode: true });
      return { ok: true };
    }
    case "transferPlayer": {
      const playerId = String(params.playerId);
      const toTeamId = String(params.teamId);
      const p = db.select().from(playersT).where(eq(playersT.id, `${saveId}:${playerId}`)).get();
      if (!p) throw new EngineError("NO_PLAYER", "球员不存在");
      db.update(playersT).set({ teamId: `${saveId}:${toTeamId}` }).where(eq(playersT.id, `${saveId}:${playerId}`)).run();
      logEvent(saveId, "GOD", `GOD MODE：强制转移 ${p.name} → ${toTeamId}`, { playerId, toTeamId }, { godMode: true });
      return { ok: true };
    }
    case "grantPick": {
      const toTeamId = String(params.teamId);
      const year = Number(params.year);
      const round = Number(params.round) === 2 ? 2 : 1;
      db.insert(picksT)
        .values({ id: `${saveId}:pk-god-${year}-${round}-${Date.now()}`, saveId, year, round, originalTeamId: `${saveId}:${toTeamId}`, holderTeamId: `${saveId}:${toTeamId}`, status: "OWNED", protection: null, resolved: null })
        .run();
      logEvent(saveId, "GOD", `GOD MODE：授予 ${toTeamId} ${year} 年首轮签`, params, { godMode: true });
      return { ok: true };
    }
    case "skipToPhase": {
      const target = String(params.phase);
      const allowed = ["REGULAR_SEASON", "PLAYOFFS", "OFFSEASON", "DRAFT", "FREE_AGENCY"];
      if (!allowed.includes(target)) throw new EngineError("BAD_PHASE", "未知阶段");
      // Fast path: run advanceSim until the phase changes (max 400 days).
      let guard = 0;
      while (getSave(saveId)!.phase !== target && guard < 400) {
        advanceSim(saveId, "DAY");
        guard++;
        if (getSave(saveId)!.phase === "FREE_AGENCY" && target !== "FREE_AGENCY") break;
      }
      logEvent(saveId, "GOD", `GOD MODE：跳转阶段 → ${target}（推进 ${guard} 天）`, { target }, { godMode: true });
      return { ok: true, days: guard };
    }
    case "setInjuriesDisabled": {
      // The flag already gated injury generation in the sim (loadLeagueState
      // reads it back from phaseState, and it carries across seasons) — this
      // op is the missing setter.
      const disabled = params.disabled !== false;
      const ps = getPhaseState(saveId);
      if (disabled) ps.injuriesDisabled = true;
      else ps.injuriesDisabled = false;
      db.update(saves).set({ phaseState: ps as never, updatedAt: now() }).where(eq(saves.id, saveId)).run();
      logEvent(saveId, "GOD", `GOD MODE：伤病生成已${disabled ? "关闭（本赛季起不再产生新伤病）" : "恢复"}`, { disabled }, { godMode: true });
      return { ok: true, injuriesDisabled: disabled };
    }
    case "setNoInjuries": {
      const enabled = params.enabled !== false;
      const ps = getPhaseState(saveId);
      if (enabled) ps.injuriesDisabled = true;
      else ps.injuriesDisabled = false;
      const hurt = enabled
        ? db.select().from(playersT).where(eq(playersT.saveId, saveId)).all().filter((p) => p.injury || p.status === "INJURED")
        : [];
      db.transaction((tx) => {
        tx.update(saves).set({ phaseState: ps as never, updatedAt: now() }).where(eq(saves.id, saveId)).run();
        for (const p of hurt) {
          tx.update(playersT).set({ injury: null, status: "ACTIVE", stamina: 1 }).where(eq(playersT.id, p.id)).run();
        }
      });
      logEvent(saveId, "GOD", `GOD MODE：无伤病模式已${enabled ? "开启" : "关闭"}${hurt.length ? `，清除 ${hurt.length} 人现有伤病` : ""}`, { enabled, healed: hurt.length }, { godMode: true });
      return { ok: true, injuriesDisabled: enabled, healed: hurt.length };
    }
    case "healAllInjuries": {
      const hurt = db
        .select()
        .from(playersT)
        .where(eq(playersT.saveId, saveId))
        .all()
        .filter((p) => p.injury || p.status === "INJURED");
      db.transaction((tx) => {
        for (const p of hurt) {
          tx.update(playersT).set({ injury: null, status: "ACTIVE", stamina: 1 }).where(eq(playersT.id, p.id)).run();
        }
      });
      logEvent(saveId, "GOD", `GOD MODE：清除全部伤病（${hurt.length} 人伤愈复出）`, { healed: hurt.map((p) => p.name).slice(0, 40) }, { godMode: true });
      return { ok: true, healed: hurt.length };
    }
    case "undo": {
      const latest = db.select().from(godSnapshotsT).where(eq(godSnapshotsT.saveId, saveId)).orderBy(desc(godSnapshotsT.at), desc(sql`rowid`)).get();
      if (!latest) throw new EngineError("NO_SNAPSHOT", "没有可撤销的操作");
      const snap = latest.snapshot as { teams: Record<string, unknown>[]; players: Record<string, unknown>[]; picks: Record<string, unknown>[]; save: Record<string, unknown> };
      db.transaction((tx) => {
        for (const t of snap.teams) tx.update(teamsT).set(t as never).where(eq(teamsT.id, String(t.id))).run();
        for (const p of snap.players) tx.update(playersT).set(p as never).where(eq(playersT.id, String(p.id))).run();
        for (const p of snap.picks) tx.update(picksT).set(p as never).where(eq(picksT.id, String(p.id))).run();
        const saveFields = { ...snap.save };
        delete saveFields.id;
        tx.update(saves).set(saveFields as never).where(eq(saves.id, saveId)).run();
      });
      db.delete(godSnapshotsT).where(eq(godSnapshotsT.id, latest.id)).run();
      logEvent(saveId, "GOD", `GOD MODE：撤销操作「${latest.label}」（快照 ${latest.at}）`, { label: latest.label }, { godMode: true });
      return { ok: true };
    }
    default:
      throw new EngineError("UNKNOWN_OP", `未知的 God 操作：${op}`);
  }
}

// ---------------------------------------------------------------------------
// Assets / league views
// ---------------------------------------------------------------------------

export function getTeamAssets(saveId: string, teamId: string) {
  const db = getDb();
  const roster = db.select().from(playersT).where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, `${saveId}:${teamId}`))).all();
  const picks = db.select().from(picksT).where(and(eq(picksT.saveId, saveId), eq(picksT.holderTeamId, `${saveId}:${teamId}`))).all();
  const snap = capSnapshot(roster, roster.length, deadCapHit(saveId, teamId), getSave(saveId)?.season);
  return {
    cap: snap,
    deadCap: deadCapEntries(saveId, teamId),
    picks: picks.map((p) => ({ id: p.id.split(":").slice(1).join(":"), year: p.year, round: p.round, status: p.status, protection: p.protection, originalTeamId: p.originalTeamId.split(":").slice(1).join(":") })),
    contracts: roster.map((p) => ({ id: p.id.split(":").slice(1).join(":"), name: p.name, contract: p.contract, overall: p.ratings.overall })),
    versions: { cba: CBA_VERSION, rating: RATING_VERSION, chemistry: CHEMISTRY_VERSION, trade: TRADE_RULES_VERSION },
  };
}

export function getLeagueOverview(saveId: string) {
  const db = getDb();
  const save = getSave(saveId)!;
  const short = (tid: string) => tid.split(":").slice(1).join(":");
  const regularRecords = regularSeasonRecords(saveId, save.season);
  const teamRows = db.select().from(teamsT).where(eq(teamsT.saveId, saveId)).all().map((t) => {
    const record = regularRecords.get(t.id) ?? { wins: t.wins, losses: t.losses };
    return { ...t, id: short(t.id), wins: record.wins, losses: record.losses };
  });
  const east = teamRows.filter((t) => t.conference === "EAST").sort((a, b) => b.wins - a.wins || a.abbr.localeCompare(b.abbr));
  const west = teamRows.filter((t) => t.conference === "WEST").sort((a, b) => b.wins - a.wins || a.abbr.localeCompare(b.abbr));
  const statLeaders = db.select().from(playersT).where(eq(playersT.saveId, saveId)).all()
    .filter((p) => (p.seasonStats.find((s) => s.season === save.season)?.g ?? 0) >= 10)
    .map((p) => {
      const s = p.seasonStats.find((x) => x.season === save.season)!;
      return { id: p.id, name: p.name, teamId: p.teamId, g: s.g, ppg: s.pts / s.g, rpg: s.reb / s.g, apg: s.ast / s.g, spg: s.stl / s.g, bpg: s.blk / s.g };
    });
  const awardRows = db.select().from(awardsT).where(eq(awardsT.saveId, saveId)).all();
  return { east, west, leaders: statLeaders.sort((a, b) => b.ppg - a.ppg).slice(0, 20), awards: awardRows };
}

export function getUpcomingGames(saveId: string, limit = 20) {
  const db = getDb();
  return db.select().from(gamesT).where(and(eq(gamesT.saveId, saveId), eq(gamesT.status, "SCHEDULED"))).orderBy(gamesT.date).limit(limit).all();
}

export function getRecentGames(saveId: string, limit = 20) {
  const db = getDb();
  return db.select().from(gamesT).where(and(eq(gamesT.saveId, saveId), eq(gamesT.status, "FINAL"))).orderBy(desc(gamesT.date)).limit(limit).all();
}

export class EngineError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
