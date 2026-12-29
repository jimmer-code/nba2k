import { describe, expect, it } from "vitest";
import { schemes, type Scheme } from "@/domain/coaching";
import { newCareer } from "@/domain/gm";
import { rngFor } from "@/domain/rng";
import { advanceDay, forecastMinutes, isoAddDays } from "@/domain/sim/season";
import {
  advanceSim, createSave, getChemistry, getCoaching, getSave, loadLeagueState,
  setGmScheme, setGmTactics, setPlayerLoad, setRotation,
} from "@/server/engine";

const balanced = { pace: "balanced", defense: "balanced", rotation: "balanced" } as const;

async function fixture() {
  const { saveId } = await createSave({ name: "轮换", teamId: "LAL", seed: 410 });
  const state = loadLeagueState(saveId);
  const starters = Object.entries(getCoaching(saveId).minutes).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([id]) => id);
  const game = state.games.find(g => g.homeTeamId === "LAL")!;
  state.games = [game, { ...game, id: "next", date: isoAddDays(game.date, 1) }];
  state.currentDate = game.date;
  return { saveId, state, starters, star: starters[0] };
}

describe("轮换体系与负荷", () => {
  it("旧档预览只读，四套体系和化学反应同步，手动战术退出体系", async () => {
    const { saveId, state, star } = await fixture();
    const before = getSave(saveId);
    const base = getChemistry(saveId, "LAL").overall;
    const other = getChemistry(saveId, "BOS");
    expect(getCoaching(saveId)).toMatchObject({ scheme: null, loads: {}, bonus: 0 });
    expect(getSave(saveId)).toEqual(before);
    expect(() => setPlayerLoad(saveId, state.players.find(p => p.teamId === "BOS")!.id, "push")).toThrow();
    expect(() => setGmScheme(saveId, "constructor" as Scheme)).toThrow();
    const bonuses = new Set<number>();
    for (const scheme of Object.keys(schemes) as Scheme[]) {
      setGmScheme(saveId, scheme);
      const view = getCoaching(saveId);
      bonuses.add(view.bonus);
      expect(view.scheme).toBe(scheme);
      expect(loadLeagueState(saveId).tactics?.LAL).toEqual(schemes[scheme].tactics);
      expect(getChemistry(saveId, "LAL").overall).toBe(base + view.bonus);
      expect(getChemistry(saveId, "BOS")).toEqual(other);
      expect(Object.values(view.minutes).reduce((a, b) => a + b, 0)).toBeCloseTo(240);
      if (scheme === "seven") expect(Object.values(view.minutes).filter(Boolean)).toHaveLength(7);
    }
    expect(bonuses.size).toBeGreaterThan(1);
    setPlayerLoad(saveId, star, "manage");
    const next = newCareer("PLAYOFF", { ...newCareer("PLAYOFF"), scheme: "twin", tactics: schemes.twin.tactics, loads: { [star]: "manage" } });
    expect(next).toMatchObject({ scheme: "twin", loads: { [star]: "manage" } });
    setGmTactics(saveId, balanced);
    expect(getCoaching(saveId)).toMatchObject({ scheme: null, bonus: 0, loads: { [star]: "manage" } });
  });

  it("同种子正常模式复现旧档，负荷影响实际出场和体能，手动分钟优先", async () => {
    const { saveId, state, starters, star } = await fixture();
    function play(mode: "normal" | "push" | "manage") {
      setPlayerLoad(saveId, star, mode);
      const sim = structuredClone(state);
      sim.coaching = loadLeagueState(saveId).coaching;
      const minutes = forecastMinutes(sim, "LAL")[star];
      advanceDay(sim);
      const box = sim.games[0].box!;
      const mp = box.home.find(line => line.playerId === star)!.mp;
      return { minutes, box, mp, stamina: sim.players.find(p => p.id === star)!.stamina };
    }
    const push = play("push");
    const manage = play("manage");
    const normal = play("normal");
    advanceDay(state);
    expect(normal.box).toEqual(state.games[0].box);
    expect(push.minutes).toBeGreaterThan(normal.minutes);
    expect(manage.minutes).toBeLessThan(normal.minutes);
    expect(push.mp).toBeGreaterThan(manage.mp);
    expect(push.stamina).toBeLessThan(manage.stamina);
    setRotation(saveId, "LAL", starters, { [star]: 24 });
    setPlayerLoad(saveId, star, "push");
    expect(getCoaching(saveId).minutes[star]).toBeCloseTo(24, 0);
    expect(loadLeagueState(saveId).injuriesDisabled).toBe(true);
    advanceSim(saveId, "NEXT_GAME");
    expect(loadLeagueState(saveId).coaching!.reserve[star]).toBeLessThan(0);
  });

  it("同批伤病抽签下增加负荷使核心更容易受伤，禁伤开关覆盖负荷", async () => {
    const { state, star } = await fixture();
    state.players = state.players.filter(p => p.teamId === "LAL" || p.teamId === state.games[0].awayTeamId);
    const hits = { push: 0, manage: 0 };
    for (let seed = 0; seed < 300; seed++) {
      if (!rngFor(seed, `injury:${state.games[0].id}`).chance(0.16)) continue;
      for (const mode of ["push", "manage"] as const) {
        const sim = structuredClone(state);
        sim.seed = seed;
        sim.injuriesDisabled = false;
        sim.coaching = { teamId: "LAL", scheme: null, loads: { [star]: mode }, reserve: {} };
        if (advanceDay(sim).injuries.some(injury => injury.playerId === star)) hits[mode]++;
      }
    }
    expect(hits.push).toBeGreaterThan(hits.manage);
    state.coaching = { teamId: "LAL", scheme: null, loads: { [star]: "push" }, reserve: {} };
    expect(advanceDay(state).injuries).toEqual([]);
  });

  it("常规赛背靠背轮休不计出场，季后赛恢复上场并兑现储备", async () => {
    const { state, star } = await fixture();
    state.coaching = { teamId: "LAL", scheme: null, loads: { [star]: "manage" }, reserve: {} };
    advanceDay(state);
    const player = state.players.find(p => p.id === star)!;
    const games = player.seasonStats[0].g;
    expect(forecastMinutes(state, "LAL")[star]).toBe(0);
    const playoffs = structuredClone(state);
    advanceDay(state);
    expect(state.games[1].box!.home.some(line => line.playerId === star)).toBe(false);
    expect(player.seasonStats[0].g).toBe(games);
    expect(state.coaching.reserve[star]).toBeGreaterThan(0);
    const game = playoffs.games[1];
    playoffs.phase = "PLAYOFFS";
    game.type = "PLAYOFF";
    game.seriesId = "r1";
    playoffs.playoffs = { championTeamId: null, series: [{
      id: "r1", round: "R1", aTeamId: "LAL", bTeamId: game.awayTeamId, winsA: 0, winsB: 0,
      gamesPlayed: 0, done: false, winnerId: null, nextGameDate: game.date,
    }] };
    expect(forecastMinutes(playoffs, "LAL")[star]).toBeGreaterThan(0);
    const tired = structuredClone(playoffs);
    tired.coaching!.reserve[star] = -0.1;
    advanceDay(playoffs);
    advanceDay(tired);
    expect(playoffs.players.find(p => p.id === star)!.stamina).toBeGreaterThan(tired.players.find(p => p.id === star)!.stamina);
  });
});
