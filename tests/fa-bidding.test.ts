import { describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { games, players, saves, teams } from "@/db/schema";
import { seasonMoney } from "@/domain/salary";
import {
  advanceSim, createSave, getFaMarket, getPhaseState, listOfferSheets, openFaBid, previewFaOffer,
  respondFaBid, respondOfferSheet, startNewSeason, submitFaOffer,
} from "@/server/engine";

async function market(total = 176) {
  const db = getDb();
  const { saveId, teamId } = await createSave({ name: "竞价", seed: 12346 });
  // A July save has no schedule for the upcoming season yet.
  db.delete(games).where(eq(games.saveId, saveId)).run();
  db.update(saves).set({ phase: "FREE_AGENCY", season: 2027, currentDate: "2026-07-01" }).where(eq(saves.id, saveId)).run();
  const roster = db.select().from(players).where(and(eq(players.saveId, saveId), eq(players.teamId, teamId))).all();
  const [target, ...rest] = roster;
  const playerId = target.id.slice(saveId.length + 1);
  db.update(players).set({
    status: "FREE_AGENT", teamId: null, lastTeamId: null, age: 33, yearsPro: 10,
    ratings: { ...target.ratings, overall: 72 },
    contract: { ...target.contract, type: "VETERAN", option: null, years: [] },
  }).where(eq(players.id, target.id)).run();
  for (const p of rest) {
    db.update(players).set({
      status: "ACTIVE", injury: null,
      contract: { ...p.contract, years: [{ season: 2027, salary: total / rest.length }] },
    }).where(eq(players.id, p.id)).run();
  }
  const read = () => db.select().from(players).where(eq(players.id, target.id)).get()!;
  return { db, saveId, teamId, playerId, read };
}

describe("自由市场竞价", () => {
  it("实际对手逐轮加价，低价落败后签约且同一轮无法重放", async () => {
    const { db, saveId, playerId, teamId, read } = await market();
    const bid = openFaBid(saveId, playerId, 2, 2, null).bid!;
    expect(bid.rival).toBeTruthy();
    expect(openFaBid(saveId, playerId, 2, 5).bid).toEqual(bid);
    expect(submitFaOffer(saveId, playerId, 2, 10).accepted).toBe(false);
    const next = respondFaBid(saveId, bid.id, 1, "hold").bid!;
    expect(next.rivalSalary).toBeGreaterThan(bid.rivalSalary);
    expect(respondFaBid(saveId, bid.id, 1, "withdraw").bid).toBeUndefined();
    expect(getFaMarket(saveId).bids).toEqual([next]);
    expect(respondFaBid(saveId, bid.id, 2, "hold").message).toContain("截胡");
    const signed = read();
    expect(signed.status).toBe("ACTIVE");
    expect(signed.teamId).not.toBe(teamId);
    expect(db.select().from(teams).where(eq(teams.id, signed.teamId!)).get()).toBeDefined();
    expect(signed.contract.years[0].salary).toBeGreaterThanOrEqual(next.rivalSalary);
    expect(respondFaBid(saveId, bid.id, 2, "raise").message).toMatch(/过期/);
    expect(read()).toEqual(signed);
    expect(getFaMarket(saveId).bae).toBeGreaterThan(0);
  });

  it("兑现首发与球员选项，预演不扣特例，双年隔一季恢复", async () => {
    const { db, saveId, playerId, teamId, read } = await market(187);
    const initial = getFaMarket(saveId);
    expect(initial.bae).toEqual(seasonMoney().biAnnualException);
    expect(previewFaOffer(saveId, playerId, 2, 5, "TO")).toMatchObject({ accepted: true, mechanism: "BAE" });
    const bid = openFaBid(saveId, playerId, 2, 5, "TO").bid!;
    expect(getFaMarket(saveId).bae).toBe(initial.bae);
    expect(respondFaBid(saveId, bid.id, 1, "option").bid?.playerOption).toBe(true);
    expect(respondFaBid(saveId, bid.id, 2, "core").message).toContain("签约成功");
    expect(read().teamId).toBe(teamId);
    expect(read().contract.option).toBe("PO");
    const rotation = getPhaseState(saveId).rotation as Record<string, { starters: string[]; minutes: Record<string, number> }>;
    expect(rotation[teamId.slice(saveId.length + 1)].starters).toContain(playerId);
    expect(rotation[teamId.slice(saveId.length + 1)].minutes[playerId]).toBe(36);
    expect(rotation[teamId.slice(saveId.length + 1)]).toMatchObject({ coreIds: [playerId] });
    expect(getFaMarket(saveId)).toEqual({ mle: initial.mle, bae: 0, bids: [] });
    startNewSeason(saveId);
    expect(getFaMarket(saveId).bids).toHaveLength(0);
    for (const season of [2028, 2029]) {
      db.update(saves).set({ phase: "FREE_AGENCY", season }).where(eq(saves.id, saveId)).run();
      expect(getFaMarket(saveId).bae).toBe(season === 2028 ? 0 : seasonMoney(season).biAnnualException);
    }
  });

  it("旧档中产记录与死钱生效，超土豪线可用鸟权", async () => {
    const { db, saveId, playerId, teamId, read } = await market();
    const phaseState = { ...getPhaseState(saveId), "mleUsed:2027": true };
    db.update(saves).set({ phaseState }).where(eq(saves.id, saveId)).run();
    expect(getFaMarket(saveId).mle).toBe(0);
    expect(openFaBid(saveId, playerId, 2, 8).bid).toBeUndefined();
    const deadCap = { [teamId.slice(saveId.length + 1)]: [{ season: 2027, salary: 60 }] };
    db.update(saves).set({ phaseState: { ...phaseState, deadCap } }).where(eq(saves.id, saveId)).run();
    expect(getFaMarket(saveId).bae).toBe(0);
    db.update(players).set({ lastTeamId: teamId }).where(eq(players.id, read().id)).run();
    expect(submitFaOffer(saveId, playerId, 2, 8).accepted).toBe(true);
    expect(read().contract.birdRights).toBe(true);
  });

  it("竞争中加价与撤回均不扣款，正常签约才消耗中产", async () => {
    const { saveId, playerId } = await market();
    const first = openFaBid(saveId, playerId, 3, 7).bid!;
    const next = respondFaBid(saveId, first.id, 1, "raise").bid!;
    expect(next.salary).toBeGreaterThan(7);
    respondFaBid(saveId, first.id, 2, "withdraw");
    expect(getFaMarket(saveId).mle).toBe(seasonMoney().midLevelException);
    const second = openFaBid(saveId, playerId, 3, 7).bid!;
    expect(submitFaOffer(saveId, playerId, 3, 7).accepted).toBe(false);
    respondFaBid(saveId, second.id, 1, "hold");
    expect(respondFaBid(saveId, second.id, 2, "hold").message).toContain("签约成功");
    expect(getFaMarket(saveId).mle).toBe(0);
    expect(getFaMarket(saveId).bae).toBeGreaterThan(0);
  });

  it("跨日自动过期，重放不触发签约", async () => {
    const { saveId, playerId, read } = await market();
    const bid = openFaBid(saveId, playerId, 3, 7).bid!;
    advanceSim(saveId, "WEEK");
    expect(getFaMarket(saveId).bids).toEqual([]);
    const before = read();
    expect(respondFaBid(saveId, bid.id, 1, "hold").message).toContain("过期");
    expect(read()).toEqual(before);
  });

  it("并行竞价结算时重新校验可用特例与第一土豪线", async () => {
    const { db, saveId, teamId, playerId, read } = await market(198);
    expect(getFaMarket(saveId).mle).toBe(11.02);
    expect(previewFaOffer(saveId, playerId, 3, 12).mechanism).toBeUndefined();
    expect(openFaBid(saveId, playerId, 3, 12).bid).toBeUndefined();
    const first = openFaBid(saveId, playerId, 3, 8).bid!;
    const second = db.select().from(players).where(and(eq(players.saveId, saveId), eq(players.status, "ACTIVE")))
      .all().find(p => p.teamId !== teamId)!;
    const target = read();
    db.update(players).set({
      status: "FREE_AGENT", lastTeamId: null, teamId: null, age: 33, yearsPro: 10, ratings: target.ratings, contract: target.contract,
    }).where(eq(players.id, second.id)).run();
    const otherId = second.id.slice(saveId.length + 1);
    const other = openFaBid(saveId, otherId, 3, 8).bid!;
    respondFaBid(saveId, first.id, 1, "hold");
    respondFaBid(saveId, first.id, 2, "hold");
    expect(read().teamId).toBe(teamId);
    expect(respondFaBid(saveId, other.id, 1, "hold").bid).toBeUndefined();
    expect(getFaMarket(saveId)).toEqual({ mle: 0, bae: 3.02, bids: [] });
    expect(db.select().from(players).where(eq(players.id, second.id)).get()?.teamId).toBeNull();
  });

  it("受限报价单在存档到期日自动签约，不滞留在合同待办", async () => {
    const { db, saveId, playerId, teamId, read } = await market();
    db.update(players).set({ lastTeamId: teamId, contract: { ...read().contract, type: "ROOKIE" } })
      .where(eq(players.id, read().id)).run();
    const bid = openFaBid(saveId, playerId, 2, 2).bid!;
    respondFaBid(saveId, bid.id, 1, "hold");
    respondFaBid(saveId, bid.id, 2, "hold");
    const [sheet] = listOfferSheets(saveId);
    expect(sheet.expiresOn).toBe("2026-07-04");
    advanceSim(saveId, "DAY");
    advanceSim(saveId, "DAY");
    expect(listOfferSheets(saveId)).toContainEqual(sheet);
    advanceSim(saveId, "DAY");
    expect(listOfferSheets(saveId)).not.toContainEqual(sheet);
    expect(read().teamId).toBe(sheet.fromTeamId);
  });

  it("母队竞价落后时保留受限球员匹配权，报价单只可处理一次", async () => {
    const { db, saveId, playerId, teamId, read } = await market();
    db.update(players).set({ lastTeamId: teamId, contract: { ...read().contract, type: "ROOKIE" } })
      .where(eq(players.id, read().id)).run();
    const bid = openFaBid(saveId, playerId, 2, 2).bid!;
    respondFaBid(saveId, bid.id, 1, "hold");
    expect(respondFaBid(saveId, bid.id, 2, "hold").message).toContain("匹配");
    const [sheet] = listOfferSheets(saveId);
    expect(read().status).toBe("FREE_AGENT");
    expect(openFaBid(saveId, playerId, 2, 5).bid).toBeUndefined();
    respondOfferSheet(saveId, sheet.id, true);
    expect(read().teamId).toBe(teamId);
    expect(read().contract.years[0].salary).toBe(sheet.salary);
    expect(() => respondOfferSheet(saveId, sheet.id, false)).toThrow();
    expect(getFaMarket(saveId).bae).toBe(seasonMoney().biAnnualException);
  });
});
