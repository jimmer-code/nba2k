import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TelegramAssistant } from "@/telegram/assistant";
import type { TelegramSnapshot } from "@/telegram/game";

const snapshot = {
  team: { abbr: "LAL", name: "湖人", city: "洛杉矶", wins: 0, losses: 0 },
  date: "2026-10-21",
  season: 2027,
  phase: "REGULAR_SEASON",
  godMode: false,
  injuriesDisabled: true,
  cap: { totalSalary: 160, capSpace: 4, overCap: false, overTax: false, overFirstApron: false, overSecondApron: false, taxBill: 0, rosterCount: 15 },
  roster: [], picks: [], freeAgents: [], prospects: [], offers: [], events: [], teams: [], draft: null,
  saveId: "save",
} as TelegramSnapshot;

describe("Telegram assistant", () => {
  it("makes one JSON intent request without exposing a tool loop", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "nba2k-assistant-test-"));
    const keyFile = path.join(temp, "key.json");
    fs.writeFileSync(keyFile, JSON.stringify({ api_key: "test-key" }));
    let calls = 0;
    const assistant = new TelegramAssistant({
      keyFile,
      fetchImpl: async (_url, init) => {
        calls++;
        const body = JSON.parse(String(init?.body)) as { messages?: Array<{ role: string; content: string }> };
        expect(body.messages?.some((message) => message.content.includes("当前盘面"))).toBe(true);
        return new Response(JSON.stringify({ choices: [{ message: { content: '{"kind":"advance","scope":"MONTH"}' } }] }), { status: 200 });
      },
    });
    await expect(assistant.interpret("推进一个月", snapshot)).resolves.toEqual({ kind: "advance", scope: "MONTH" });
    expect(calls).toBe(0);
    await expect(assistant.interpret("帮我分析交易方向", snapshot)).resolves.toEqual({ kind: "advance", scope: "MONTH" });
    expect(calls).toBe(1);
  });
});
