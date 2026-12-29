import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { gameService as gm, loadLeagueState } from "@/core";
import { getDb } from "@/db";
import { awards, saves } from "@/db/schema";
import { finishFranchiseSeason, type Franchise } from "@/domain/franchise";

it("每届五次试训，同一球员重读不扣点，未知球员没有真实评分或模板", async () => {
  const { saveId } = await gm.createSave({ name: "球探", teamId: "SAS", seed: 42 });
  const original = gm.getSave(saveId);
  const board = gm.getScoutingBoard(saveId);
  expect(gm.getSave(saveId)).toEqual(original);
  expect(board.remaining).toBe(5);
  expect(board.prospects).toHaveLength(60);
  for (const p of board.prospects) {
    expect(p).not.toHaveProperty("ratings");
    expect(p).not.toHaveProperty("scouting");
    expect(p.ceiling).toBeGreaterThan(p.floor);
    expect(p.style).toBeTruthy();
  }
  for (const p of board.prospects.slice(0, 5)) gm.scoutProspect(saveId, p.id);
  const viewed = gm.getScoutingBoard(saveId);
  expect(viewed.remaining).toBe(0);
  const raw = gm.scoutUpcomingClass(saveId);
  for (const p of viewed.prospects.slice(0, 5)) {
    const truePlayer = raw.find(item => item.id === p.id)!;
    expect(p).toMatchObject({ scouted: true, ratings: truePlayer.ratings, scouting: { comparison: truePlayer.scouting.comparison } });
    expect(p).not.toHaveProperty("development");
  }
  gm.scoutProspect(saveId, board.prospects[0].id);
  expect(() => gm.scoutProspect(saveId, board.prospects[5].id)).toThrow(/用完/);
  expect(gm.getScoutingBoard(saveId)).toEqual(viewed);
  expect(gm.getEvents(saveId, 10, "DRAFT")).toHaveLength(5);
});

it("旧档从历史 FMVP 恢复提名，保留原始上帝开关和战术设置，入选与号码退役独立", async () => {
  const { saveId, teamId } = await gm.createSave({ name: "旧档", teamId: "GSW", seed: 12 });
  const curry = gm.getTeamAssets(saveId, "GSW").contracts.find(p => p.name === "Stephen Curry")!;
  gm.setGodMode(saveId, true);
  gm.setGmTactics(saveId, { pace: "slow", defense: "paint", rotation: "deep" });
  const before = gm.getSave(saveId)!;
  getDb().insert(awards).values({
    id: crypto.randomUUID(), saveId, teamId, playerId: saveId + ":" + curry.id, season: 2026, type: "FMVP",
  }).run();
  expect(gm.getRingOfHonor(saveId)).toMatchObject([{ id: curry.id, number: 30, decision: "pending" }]);
  expect(gm.getCoaching(saveId)).toMatchObject({ scheme: null, loads: {} });
  expect(gm.getFaMarket(saveId).bids).toEqual([]);
  expect(gm.getSave(saveId)).toEqual(before);
  gm.honorPlayer(saveId, curry.id, false);
  expect(gm.getRingOfHonor(saveId)).toMatchObject([{ id: curry.id, decision: "honored" }]);
  expect(() => gm.honorPlayer(saveId, curry.id, true)).toThrow(/已处理/);
  expect(getDb().select().from(saves).where(eq(saves.id, saveId)).get()).toMatchObject({
    phaseState: before.phaseState, godMode: true,
  });
});

it("同一球员多次达标仅提名一次，效力年数与退役号码归属球队", async () => {
  const { saveId } = await gm.createSave({ name: "队史", teamId: "GSW", seed: 1 });
  const [veteran, rookie] = loadLeagueState(saveId).players.filter(p => p.teamId === "GSW");
  const book: Franchise = { service: {}, legends: [] };
  veteran.yearsPro = 12;
  veteran.status = "RETIRED";
  veteran.id = "nba-first-9";
  rookie.id = "nba-second-9";
  finishFranchiseSeason(book, [veteran, rookie], 2027, false);
  expect(book.legends).toMatchObject([{ id: veteran.id, reason: "功勋老将退役", number: 9 }]);
  for (let year = 2028; year <= 2032; year++) finishFranchiseSeason(book, [rookie], year, false);
  expect(book.legends).toHaveLength(2);
  expect(book.legends[1]).toMatchObject({ id: rookie.id, reason: "效力满 5 季", season: 2031 });
  expect(book.legends[1].number).not.toBe(9);
});
