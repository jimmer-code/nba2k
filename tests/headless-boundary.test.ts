import { afterEach, describe, expect, it } from "vitest";
import { createGameService } from "@/core";

const service = createGameService();
const created: string[] = [];

afterEach(() => {
  while (created.length) service.deleteSave(created.pop()!);
});

describe("headless game boundary", () => {
  it("routes a real-data save lifecycle without importing the web app", async () => {
    const save = await service.createSave({ name: "headless boundary", teamId: "LAL", seed: 20261023 });
    created.push(save.saveId);
    expect(service.getSave(save.saveId)?.dataStatus).toBe("IMPORTED");
    expect(service.listSaves().some((item) => item.id === save.saveId)).toBe(true);
    expect(service.getPhaseState(save.saveId).userTeamId).toBe(save.teamId);
  });
});
