// Regression tests for the issues found in the 5-year Kings playthrough:
// SEASON-mode champion recording, waivers/dead money, the generated draft
// class for real-data saves, and AI roster-fill fairness in free agency.
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { players as playersT, awards as awardsT, teams as teamsT, saves, draftPicks } from "@/db/schema";
import {
  advanceSim,
  createSave,
  deadCapHit,
  getDraftBoard,
  getDraftClassInfo,
  getEvents,
  getSave,
  makeDraftPick,
  startNewSeason,
  setDraftClassTier,
  waivePlayer,
} from "@/server/engine";
import { generateDraftClass, resolveDraftClassProfile } from "@/domain/draft";
import { CBA, capSnapshot, seasonMoney } from "@/domain/salary";

let saveId: string;
let userShort: string;

beforeAll(async () => {
  const s = await createSave({ name: "赛季修复回归", seed: 42424 });
  saveId = s.saveId;
  userShort = s.teamId.split(":").pop()!;
}, 120_000);

describe("generated draft class (domain)", () => {
  it("is deterministic and well-formed", () => {
    const a = generateDraftClass(42424, 2028);
    const b = generateDraftClass(42424, 2028);
    expect(a).toHaveLength(60);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const c = generateDraftClass(42424, 2029);
    expect(JSON.stringify(c)).not.toBe(JSON.stringify(a));
    for (const p of a) {
      expect(p.ratings.overall).toBeGreaterThanOrEqual(40);
      expect(p.ratings.overall).toBeLessThanOrEqual(90);
      expect(p.ratings.potential ?? 0).toBeGreaterThanOrEqual(p.ratings.overall);
      expect(p.ratings.potentialLow! <= p.ratings.potentialHigh!).toBe(true);
      expect(["PG", "SG", "SF", "PF", "C"]).toContain(p.position);
      expect(p.age).toBeGreaterThanOrEqual(19);
      expect(p.age).toBeLessThanOrEqual(22);
    }
  });

  it("supports realistic class tiers and late hidden upside", () => {
    const strong = generateDraftClass(42424, 2028, 60, { tier: "STRONG" });
    const weak = generateDraftClass(42424, 2028, 60, { tier: "WEAK" });
    expect(strong.reduce((sum, p) => sum + p.ratings.overall, 0)).toBeGreaterThan(weak.reduce((sum, p) => sum + p.ratings.overall, 0));
    expect(strong.every((p) => p.development.profile.ceiling >= p.ratings.overall)).toBe(true);
    expect(resolveDraftClassProfile(42424, 2028, "AUTO")).toEqual(resolveDraftClassProfile(42424, 2028, "AUTO"));
  });
});

describe("draft class direction", () => {
  it("allows a future class to be set before it is generated", async () => {
    const s = await createSave({ name: "draft direction", seed: 42425 });
    const year = getSave(s.saveId)!.season + 1;
    const info = setDraftClassTier(s.saveId, "大年", year);
    expect(info.override).toBe("STRONG");
    expect(info.label).toBe("大年");
    expect(getDraftClassInfo(s.saveId, year).tier).toBe("STRONG");
  });

  it.each([
    ["REGULAR_SEASON", 2028, 2028],
    ["PLAYOFFS", 2028, 2028],
    ["DRAFT", 2029, 2028],
    ["FREE_AGENCY", 2029, 2029],
    ["OFFSEASON", 2029, 2029],
  ] as const)("uses the calendar draft year in %s", async (phase, season, draftYear) => {
    const s = await createSave({ name: "calendar draft year", seed: 42426 });
    getDb().update(saves).set({ phase, season }).where(eq(saves.id, s.saveId)).run();
    expect(getDraftClassInfo(s.saveId).draftYear).toBe(draftYear);
    expect(setDraftClassTier(s.saveId, "大年").draftYear).toBe(draftYear);
    expect(getDraftClassInfo(s.saveId, draftYear).override).toBe("STRONG");
    expect(() => setDraftClassTier(s.saveId, "小年", draftYear - 1)).toThrow("不能修改已经结束");
  });

  it("applies each configured class to its actual draft and retains future settings across seasons", async () => {
    const seed = 42427;
    const s = await createSave({ name: "draft year rollover", seed });
    setDraftClassTier(s.saveId, "普通年", 2027);
    setDraftClassTier(s.saveId, "大年", 2028);

    advanceSim(s.saveId, "SEASON");
    expect(getSave(s.saveId)!.currentDate).toBe("2027-06-25");
    expect(getDraftClassInfo(s.saveId)).toMatchObject({ draftYear: 2027, override: "NORMAL" });
    expect(getDraftBoard(s.saveId).map((p) => ({ name: p.name, ratings: p.ratings })))
      .toEqual(generateDraftClass(seed, 2028, 60, { tier: "NORMAL" }).map((p) => ({ name: p.name, ratings: p.ratings })));

    makeDraftPick(s.saveId, { simulateAll: true });
    startNewSeason(s.saveId);
    expect(getDraftClassInfo(s.saveId)).toMatchObject({ draftYear: 2028, override: "STRONG" });
    advanceSim(s.saveId, "SEASON");

    expect(getSave(s.saveId)!.currentDate).toBe("2028-06-25");
    expect(getDraftClassInfo(s.saveId)).toMatchObject({ draftYear: 2028, override: "STRONG" });
    expect(getDraftBoard(s.saveId).map((p) => ({ name: p.name, ratings: p.ratings })))
      .toEqual(generateDraftClass(seed, 2029, 60, { tier: "STRONG" }).map((p) => ({ name: p.name, ratings: p.ratings })));
    expect(getEvents(s.saveId, 10).some((e) => e.message.includes("乐透抽签完成（2028 届）"))).toBe(true);
  }, 300_000);

  it("regenerates only the unstarted current class and locks it after a pick", async () => {
    const s = await createSave({ name: "legacy draft class", seed: 42428 });
    getDb().update(saves).set({ season: 2029, phase: "DRAFT", currentDate: "2028-06-25" })
      .where(eq(saves.id, s.saveId)).run();
    const before = getDraftBoard(s.saveId);
    const originalPlayers = getDb().select().from(playersT).where(and(eq(playersT.saveId, s.saveId), eq(playersT.status, "ACTIVE"))).all();
    expect(setDraftClassTier(s.saveId, "大年", 2028)).toMatchObject({ draftYear: 2028, override: "STRONG" });
    const after = getDraftBoard(s.saveId);
    expect(after).toHaveLength(60);
    expect(after.map((p) => p.id)).toEqual(before.map((p) => p.id));
    expect(after.map((p) => ({ name: p.name, ratings: p.ratings })))
      .toEqual(generateDraftClass(42428, 2029, 60, { tier: "STRONG" }).map((p) => ({ name: p.name, ratings: p.ratings })));
    expect(getDraftClassInfo(s.saveId, 2029).override).toBe("AUTO");
    expect(getDb().select().from(playersT).where(and(eq(playersT.saveId, s.saveId), eq(playersT.status, "ACTIVE"))).all())
      .toEqual(originalPlayers);

    const pick = getDb().select().from(draftPicks).where(and(eq(draftPicks.saveId, s.saveId), eq(draftPicks.year, 2028))).get()!;
    getDb().update(draftPicks).set({ status: "EXERCISED" }).where(eq(draftPicks.id, pick.id)).run();
    expect(() => setDraftClassTier(s.saveId, "小年", 2028)).toThrow("不能再修改档位");
    expect(getDraftBoard(s.saveId)).toEqual(after);
    expect(getDraftClassInfo(s.saveId).override).toBe("STRONG");
  });
});

describe("SEASON-mode champion recording", () => {
  it("advanceSim SEASON records champion + awards + draft class", () => {
    const r = advanceSim(saveId, "SEASON");
    expect(r.champion).toBeTruthy();
    expect(r.awards.some((a) => a.type === "CHAMPION")).toBe(true);
    const save = getSave(saveId)!;
    expect(save.phase).toBe("DRAFT");
    const champRow = getDb()
      .select()
      .from(awardsT)
      .where(and(eq(awardsT.saveId, saveId), eq(awardsT.season, save.season - 1), eq(awardsT.type, "CHAMPION")))
      .get();
    expect(champRow).toBeTruthy();
    // 60-man synthetic class generated for the upcoming draft
    expect(getDraftBoard(saveId)).toHaveLength(60);
  }, 300_000);
});

describe("free agency fairness + roster fill", () => {
  it("draft resolves real rookies; quality FAs survive the auto-fill pass", () => {
    const picked = makeDraftPick(saveId, { simulateAll: true });
    expect(picked.length).toBe(60);
    expect(picked.every((p) => p.prospect !== null)).toBe(true);
    expect(getSave(saveId)!.phase).toBe("FREE_AGENCY");

    const db = getDb();
    const save = getSave(saveId)!;
    const fas = db
      .select()
      .from(playersT)
      .where(and(eq(playersT.saveId, saveId), eq(playersT.status, "FREE_AGENT")))
      .all()
      .filter((p) => p.teamId === null);
    // Filler pass signs only <72 overall: at least one quality FA remains.
    expect(fas.some((p) => p.ratings.overall >= 72)).toBe(true);
    void save;
  }, 120_000);

  it("waive frees a roster spot but leaves honest dead money on the cap", () => {
    const db = getDb();
    // The live market may have churned the pool dry during the season — the
    // waive test only needs one warm body, so place a min-contract player
    // directly instead of negotiating the open market.
    const cur = db
      .select()
      .from(playersT)
      .where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, `${saveId}:${userShort}`)))
      .all();
    if (cur.length <= CBA.minRosterSize) {
      const fa = db
        .select()
        .from(playersT)
        .where(and(eq(playersT.saveId, saveId), eq(playersT.status, "FREE_AGENT")))
        .all()
        .filter((p) => p.teamId === null)
        .sort((a, b) => a.ratings.overall - b.ratings.overall)[0];
      const season = getSave(saveId)!.season;
      if (fa) {
        db.update(playersT)
          .set({
            teamId: `${saveId}:${userShort}`,
            lastTeamId: `${saveId}:${userShort}`,
            status: "ACTIVE",
            role: "BENCH",
            contract: { type: "MINIMUM", years: [{ season, salary: seasonMoney(season).minimumSalary }], birdRights: false, noTrade: false, option: null, signedSeason: season },
          })
          .where(eq(playersT.id, fa.id))
          .run();
      }
    }
    const roster = db
      .select()
      .from(playersT)
      .where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, `${saveId}:${userShort}`)))
      .all()
      .sort((a, b) => (b.contract.years[0]?.salary ?? 0) - (a.contract.years[0]?.salary ?? 0));
    expect(roster.length).toBeGreaterThan(CBA.minRosterSize);
    const victim = roster[0];
    const salary = victim.contract.years[0]?.salary ?? 0;
    const before = capSnapshot(roster, roster.length);

    const r = waivePlayer(saveId, victim.id.split(":").slice(1).join(":"));
    expect(r.waived).toBe(victim.name);
    expect(r.total).toBeGreaterThan(0);
    expect(deadCapHit(saveId, userShort)).toBeCloseTo(salary, 1);

    const after = db.select().from(playersT).where(eq(playersT.id, victim.id)).get()!;
    expect(after.status).toBe("FREE_AGENT");
    expect(after.teamId).toBeNull();

    const newRoster = db
      .select()
      .from(playersT)
      .where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, `${saveId}:${userShort}`)))
      .all();
    const snapAfter = capSnapshot(newRoster, newRoster.length, deadCapHit(saveId, userShort));
    // Dead money keeps the total unchanged: the books stay honest.
    expect(snapAfter.totalSalary).toBeCloseTo(before.totalSalary, 1);
  });

  it("startNewSeason fills AI rosters to 15 at market value", () => {
    startNewSeason(saveId);
    expect(getSave(saveId)!.phase).toBe("REGULAR_SEASON");
    const db = getDb();
    const teams = db.select().from(teamsT).where(eq(teamsT.saveId, saveId)).all();
    const sizes = teams
      .filter((t) => t.id !== `${saveId}:${userShort}`)
      .map((t) => db.select().from(playersT).where(and(eq(playersT.saveId, saveId), eq(playersT.teamId, t.id))).all().length);
    const at15 = sizes.filter((n) => n >= 15).length;
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(CBA.minRosterSize);
    expect(at15).toBeGreaterThanOrEqual(20);
  }, 120_000);
});
