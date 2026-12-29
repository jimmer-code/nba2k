import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { advanceGm, createGameService, getGmState, loadLeagueState, resolveGmDecision, setGmTactics, startGmCareer } from "@/core";
import { getDb } from "@/db";
import { games, players, teams } from "@/db/schema";
import { advanceDay, production } from "@/domain/sim/season";

const service = createGameService();

describe("总经理生涯", () => {
  it("旧档只读预览、首次推进初始化、重复及过期回调安全，手动分钟真正进入轮换", async () => {
    const { saveId } = await service.createSave({ name: "旧档", teamId: "LAL", seed: 410 });
    const original = service.getSave(saveId);
    expect(getGmState(saveId)).toMatchObject({ pending: null, history: [], trust: 60 });
    expect(service.getSave(saveId)).toEqual(original);
    expect(service.getPhaseState(saveId).gm).toBeUndefined();

    const first = service.advanceGm(saveId, "NEXT_GAME");
    expect(first.userGames).toHaveLength(1);
    expect(service.getPhaseState(saveId).injuriesDisabled).toBe(true);
    const before = service.getGmState(saveId);
    const pending = before.pending!;
    expect(pending.title).toContain("出场时间");
    expect(before.news.join(" ")).toContain("MVP");
    expect(before.news.join(" ")).toContain("交易截止日");
    const paused = service.getSave(saveId);
    expect(advanceGm(saveId, "SEASON")).toMatchObject({ days: 0, gamesPlayed: 0 });
    expect(resolveGmDecision(saveId, pending.id, "missing")).toContain("无效");
    expect(resolveGmDecision(saveId, "older", pending.choices[0].id)).toContain("过期");
    expect(service.getSave(saveId)).toEqual(paused);

    service.resolveGmDecision(saveId, pending.id, "role");
    const after = getGmState(saveId);
    expect(after.pending).toBeNull();
    expect(after.trust).toBe(before.trust - 2);
    expect(after.chemistry).toBe(service.getChemistry(saveId, "LAL").overall);
    expect(after.chemistry).toBeLessThan(before.chemistry);
    const state = loadLeagueState(saveId);
    const [playerId, minutes] = Object.entries(state.rotation!.LAL.minutes!)[0];
    expect(minutes).toBe(20);
    expect(pending.body).toContain(state.players.find((p) => p.id === playerId)!.name);
    expect(resolveGmDecision(saveId, pending.id, "role")).toContain("过期");
    expect(getGmState(saveId)).toEqual(after);
    expect(service.advanceSim(saveId, "DAY").days).toBe(1);
  });

  it("新档开放伤病，上帝模式默认关闭，伤愈后不能复用旧决定", async () => {
    const { saveId, teamId } = await service.createSave({ name: "伤停", teamId: "LAL", seed: 900 });
    startGmCareer(saveId);
    expect(service.getSave(saveId)?.godMode).toBe(false);
    expect(service.getPhaseState(saveId).injuriesDisabled).toBe(false);
    const db = getDb();
    const player = db.select().from(players).where(eq(players.teamId, teamId)).get()!;
    db.update(players).set({ status: "INJURED", injury: { description: "背部痉挛", weeksRemaining: 3, severity: "MODERATE" } })
      .where(eq(players.id, player.id)).run();
    advanceGm(saveId, "DAY");
    const injury = getGmState(saveId).pending!;
    expect(injury.title).toContain("伤病");
    expect(injury.body).toContain(player.name);
    service.setGodMode(saveId, true);
    service.godOp(saveId, "setNoInjuries", { enabled: true });
    expect(resolveGmDecision(saveId, injury.id, injury.choices[0].id)).toContain("过期");
    expect(getGmState(saveId).pending).toBeNull();
    service.startGmCareer(saveId);
    expect(service.getPhaseState(saveId).injuriesDisabled).toBe(true);
    expect(advanceGm(saveId, "NEXT_GAME").days).toBeGreaterThan(0);
  });

  it("完整赛季按事件暂停，单场及整轮播报引用实战回合，奖项、旗帜与球队历史跨季保留", async () => {
    const { saveId } = await service.createSave({ name: "王朝", teamId: "OKC", seed: 90909 });
    service.startGmCareer(saveId);
    const titles: string[] = [];
    const news: string[] = [];
    for (let turn = 0; turn < 12 && service.getSave(saveId)!.phase === "REGULAR_SEASON"; turn++) {
      const result = advanceGm(saveId, "SEASON");
      expect(result.days).toBeGreaterThan(0);
      const state = getGmState(saveId);
      news.push(...state.news);
      const pending = state.pending!;
      titles.push(pending.title);
      expect(state.trust).toBeGreaterThanOrEqual(0);
      expect(state.trust).toBeLessThanOrEqual(100);
      if (service.getSave(saveId)!.phase === "PLAYOFFS") break;
      resolveGmDecision(saveId, pending.id, pending.choices[0].id);
      if (pending.choices[0].id === "sign") {
        const extended = service.getPhaseState(saveId)["extended:2027"] as string[];
        expect(extended).toHaveLength(1);
        const player = getDb().select().from(players).where(eq(players.id, extended[0])).get()!;
        expect(pending.body).toContain(player.name);
        expect(player.contract.years.length).toBeGreaterThan(2);
      }
    }
    expect(titles).toEqual(expect.arrayContaining(["出场时间之争", "提前续约窗口", "更衣室矛盾", "伤病打乱轮换", "交易流言", "收官关键战"]));
    expect(news.join(" ")).toMatch(/连胜|连败/);
    expect(news.join(" ")).toContain("新增伤病");
    const opening = getGmState(saveId).pending!;
    expect(advanceGm(saveId, "PLAYOFF_ROUND").days).toBe(0);
    expect(loadLeagueState(saveId).playoffs!.series.every((s) => s.gamesPlayed === 0)).toBe(true);
    resolveGmDecision(saveId, opening.id, opening.choices[0].id);
    const single = service.advanceGm(saveId, "NEXT_GAME");
    expect(single.clutch?.join(" ")).toContain("第四节");
    expect(loadLeagueState(saveId).playoffs!.series.every((s) => s.gamesPlayed === 1)).toBe(true);
    const round = advanceGm(saveId, "PLAYOFF_ROUND");
    expect(round.clutch?.join(" ")).toMatch(/系列赛收官|抢七/);
    expect(loadLeagueState(saveId).playoffs!.series.some((s) => s.round === "CONF_SEMI" && !s.done)).toBe(true);
    const finish = advanceGm(saveId, "PLAYOFFS");
    expect(finish.champion).toBeTruthy();
    expect(finish.clutch?.join(" ")).toContain("总决赛");
    const state = getGmState(saveId);
    expect(service.getSave(saveId)?.phase).toBe("DRAFT");
    expect(state.history).toHaveLength(1);
    const history = state.history[0];
    expect(history.season).toBe(2027);
    expect(history.allNba).toHaveLength(5);
    expect(history.allNba[0]).toBe(history.mvp);
    expect(history.steals).toEqual([]);
    expect(history.milestones.join(" ")).toContain("超值合同");
    expect(history.milestones.join(" ")).toContain("冠军旗帜");
    expect(history.milestones.join(" ")).toContain("老板信任");
    expect(history.milestones.join(" ")).toContain("单场");
    expect([history.mvp, history.roy, history.dpoy, history.fmvp].join(" ")).not.toMatch(/未记录|未评出/);
    const winner = getDb().select().from(teams).where(eq(teams.id, `${saveId}:${finish.champion}`)).get()!;
    expect(winner.championships).toBe(1);
    expect(history.champion).toContain(winner.name);
    const finals = getDb().select().from(games).where(and(eq(games.saveId, saveId), eq(games.round, "FINALS"))).all();
    const scores = new Map<string, number>();
    for (const game of finals) {
      for (const line of [...game.box!.home, ...game.box!.away]) {
        if (line.teamId === finish.champion) scores.set(line.name, (scores.get(line.name) ?? 0) + production(line));
      }
    }
    expect([...scores].sort((a, b) => b[1] - a[1])[0][0]).toBe(history.fmvp);
    const call = finish.clutch!.find((text) => text.includes("总决赛"))!;
    expect(finals.some((game) => game.box?.clutch?.some((play) =>
      call.includes(`${play.name} ${play.action}，${play.homeScore}-${play.awayScore}`)))).toBe(true);

    service.makeDraftPick(saveId, { simulateAll: true });
    service.startNewSeason(saveId);
    expect(service.getGmState(saveId)).toMatchObject({ history: state.history, trust: state.trust, tactics: state.tactics, pending: null });
    expect(service.getPhaseState(saveId).injuriesDisabled).toBe(false);
    advanceGm(saveId, "DAY");
    expect(service.getGmState(saveId).pending).toBeTruthy();
    service.advanceSim(saveId, "REGULAR_SEASON");
    expect(getGmState(saveId).pending).toBeNull();
    expect(advanceGm(saveId, "PLAYOFFS").days).toBe(0);
    const secondOpening = getGmState(saveId).pending!;
    expect(secondOpening.id).not.toBe(opening.id);
    expect(resolveGmDecision(saveId, opening.id, opening.choices[0].id)).toContain("过期");
    expect(getGmState(saveId).pending).toEqual(secondOpening);
    resolveGmDecision(saveId, secondOpening.id, secondOpening.choices[0].id);
    advanceGm(saveId, "PLAYOFFS");
    const secondYear = getGmState(saveId).history;
    expect(secondYear.map((entry) => entry.season)).toEqual([2028, 2027]);
    expect(secondYear[0].steals.length).toBeGreaterThan(0);
    for (const steal of secondYear[0].steals) {
      expect(steal).toMatch(/首轮第 (1[5-9]|2\d|30) 顺位|次轮第 \d+ 顺位/);
    }
    expect(secondYear[1]).toEqual(history);
  }, 180_000);

  it("真实赛程中节奏、防守和自动轮换独立影响比赛，非法战术无效", async () => {
    const { saveId } = await service.createSave({ name: "战术", teamId: "BOS", seed: 560 });
    const balanced = getGmState(saveId).tactics;
    expect(() => setGmTactics(saveId, { ...balanced, pace: "invalid" as never })).toThrow();
    expect(service.getPhaseState(saveId).gm).toBeUndefined();
    const simulate = (choice: Partial<typeof balanced>) => {
      service.setGmTactics(saveId, { ...balanced, ...choice });
      const state = loadLeagueState(saveId);
      for (let i = 0; i < 24; i++) advanceDay(state);
      const played = state.games.filter((g) => g.box && (g.homeTeamId === "BOS" || g.awayTeamId === "BOS"));
      return played.map((g) => ({
        us: g.homeTeamId === "BOS" ? g.box!.home : g.box!.away,
        them: g.homeTeamId === "BOS" ? g.box!.away : g.box!.home,
      }));
    };
    const shots = (pace: "fast" | "slow") => simulate({ pace }).flatMap((g) => g.us).reduce((sum, p) => sum + p.fga, 0);
    expect(shots("fast")).toBeGreaterThan(shots("slow"));
    const minutes = (rotation: "tight" | "deep") => simulate({ rotation }).flatMap((g) => g.us.slice(0, 5)).reduce((sum, p) => sum + p.mp, 0);
    expect(minutes("tight")).toBeGreaterThan(minutes("deep"));
    expect(simulate({ defense: "paint" }).map((g) => g.them)).not.toEqual(simulate({ defense: "perimeter" }).map((g) => g.them));
    expect(getGmState(saveId).tactics.defense).toBe("perimeter");
  });
});
