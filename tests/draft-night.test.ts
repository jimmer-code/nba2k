import { expect, it } from "vitest";
import { gameService as gm } from "@/core";

it("scouts the same class before June, stops at a second-round pick and conveys it live", async () => {
  const { saveId } = await gm.createSave({ name: "draft night", seed: 42, teamId: "OKC" });
  const board = gm.scoutUpcomingClass(saveId);
  expect(board).toHaveLength(60);
  expect(board[0]).not.toHaveProperty("development");
  for (const p of board) {
    const template = p.position === "C" || p.position === "PF" ? /内线$/ : p.position === "SF" ? /前锋|侧翼/ : /后卫$/;
    expect(p.scouting.comparison).toMatch(template);
  }
  gm.advanceSim(saveId, "SEASON");
  expect(gm.scoutUpcomingClass(saveId)[0]).toMatchObject(board[0]);
  const order = gm.getDraftOrder(saveId);
  const before = gm.makeDraftPick(saveId, { untilUser: true });
  const slot = order[before.length];
  expect(before.every((p) => p.teamId !== "OKC")).toBe(true);
  expect(slot).toMatchObject({ round: 2, holderTeamId: "OKC" });
  expect(gm.makeDraftPick(saveId, { untilUser: true })).toEqual([]);
  const pick = gm.getTeamAssets(saveId, "OKC").picks.find((p) =>
    p.round === slot.round && p.year === 2027 && p.originalTeamId === slot.originalTeamId)!;
  const offers = gm.requestTradeOffers(saveId, [{ kind: "PICK", id: pick.id }]).offers;
  const swap = offers.find((o) => o.gives.every((a) => a.kind === "PICK"))!;
  expect(gm.acceptTradeNegotiation(saveId, swap.negotiationId!).accepted).toBe(true);
  expect(gm.getDraftOrder(saveId)[before.length].holderTeamId).toBe(swap.teamId);
  expect(gm.makeDraftPick(saveId, { untilUser: true })[0].teamId).toBe(swap.teamId);
  expect(() => gm.makeDraftPick(saveId, { prospectId: "unknown" })).toThrow("新秀");
  const player = gm.getDraftBoard(saveId)[0];
  expect(gm.makeDraftPick(saveId, { prospectId: player.id })[0]).toMatchObject({ teamId: "OKC", prospect: player.name });
});
