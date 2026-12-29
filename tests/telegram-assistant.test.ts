import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TelegramAssistant } from "@/telegram/assistant";
import { TelegramGame } from "@/telegram/game";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "nba2k-assistant-test-"));
const keyFile = path.join(temp, "key.json");
fs.writeFileSync(keyFile, JSON.stringify({ api_key: "test-key" }));

describe("Telegram assistant", () => {
  it("routes conversational GM requests locally with and without a key", async () => {
    const game = new TelegramGame({ statePath: path.join(temp, "phrases.json"), seed: 42 });
    const s = await game.createSave("OKC");
    const request = vi.fn();
    for (const file of [keyFile, path.join(temp, "missing")]) {
      const assistant = new TelegramAssistant({ keyFile: file, fetchImpl: request });
      const parse = (text: string) => assistant.interpret(text, s);
      expect(await parse("让库里背靠背轮休")).toEqual({ kind: "load", player: "库里", mode: "manage" });
      expect(await parse("切到五小跑轰")).toEqual({ kind: "scheme", scheme: "seven" });
      expect(await parse("查薪资空间")).toEqual({ kind: "read", query: "cap" });
      expect(await parse("签下库里")).toEqual({ kind: "sign", mode: "execute", player: "库里" });
      expect(await parse("加价")).toEqual({ kind: "bid", action: "raise" });
      expect(await parse("给球员选项")).toEqual({ kind: "bid", action: "option" });
      expect(await parse("承诺战术核心")).toEqual({ kind: "bid", action: "core" });
      expect(await parse("退出竞价")).toEqual({ kind: "bid", action: "withdraw" });
      expect(await parse("我想摆烂")).toEqual({ kind: "plan", goal: "REBUILD" });
      expect(await parse("看王朝荣誉")).toEqual({ kind: "read", query: "history" });
      expect(await parse("看刚才那场数据")).toEqual({ kind: "recap" });
      expect(game.play(await parse("看上场比赛数据"), s).text).toContain("还没有完场比赛");
      const trade = game.play(await parse("谁最值得交易？"), s);
      expect(trade.text).toContain("年薪");
      expect(trade.rows[0][0][1]).toMatchObject({ kind: "find" });
      const wings = game.play(await parse("帮我找个3D侧翼"), s);
      expect(wings.text).toMatch(/三分 \d+ \/ 外防 \d+/);
      expect(wings.text).toContain("3D 侧翼");
      for (const row of wings.rows) {
        const target = row[0][1];
        if (target.kind === "read" || target.kind === "plan") continue;
        const id = target.kind === "trade" ? target.receivePlayers?.[0] : "player" in target ? target.player : null;
        const player = [...s.league, ...s.freeAgents].find((p) => p.id === id)!;
        expect(player.teamId).not.toBe(s.team.abbr);
        expect([player.position, player.secondPosition].some((pos) => pos === "SG" || pos === "SF")).toBe(true);
        expect(Math.min(player.ratings.threePoint, player.ratings.perimeterD)).toBeGreaterThanOrEqual(70);
        if ("mode" in target) expect(target.mode).toBe("preview");
      }
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("remembers the plan per save and offers local actions without model requests", async () => {
    const game = new TelegramGame({ statePath: path.join(temp, "chat.json"), seed: 42 });
    const first = await game.createSave("OKC");
    game.play({ kind: "plan", goal: "REBUILD" });
    const saved = new TelegramGame({ statePath: game.statePath }).snapshot();
    expect(saved.plan).toBe("REBUILD");
    expect(saved.gm.goal).toBe(first.gm.goal);
    const request = vi.fn();
    const assistant = new TelegramAssistant({ keyFile, fetchImpl: request });
    expect(await assistant.interpret("推进一个月", saved)).toEqual({ kind: "advance", scope: "MONTH" });
    const contract = await assistant.interpret("切特值得续约吗？", saved);
    expect(contract).toMatchObject({ kind: "advice", answer: expect.stringMatching(/Chet Holmgren[\s\S]+140%/) });
    const shooting = await assistant.interpret("怎样补强三分？", saved);
    expect(shooting).toMatchObject({ kind: "advice", answer: expect.stringContaining("队内三分最强") });
    const advice = await assistant.interpret("帮我分析交易方向", saved);
    expect(advice.kind).toBe("advice");
    if (advice.kind !== "advice") throw new Error("缺少副总建议");
    expect(advice.answer).toContain("年轻化重建");
    expect(advice.answer).toContain("健康球员");
    expect(advice.answer).toContain("第二土豪线");
    const preview = advice.actions?.find(([, intent]) => intent.kind === "trade");
    expect(preview).toBeDefined();
    expect(game.play(preview![1]).card?.kind).toBe("trade");
    expect(game.snapshot().roster).toEqual(saved.roster);
    const second = await game.createSave("LAL");
    expect(second.plan).toBe(second.gm.goal);
    expect(game.snapshot(first.saveId).plan).toBe("REBUILD");
    expect(request).not.toHaveBeenCalled();
  });

  it("limits model output to a single safe action and falls back on missing keys or transport failures", async () => {
    const game = new TelegramGame({ statePath: path.join(temp, "second.json"), seed: 42 });
    const snapshot = await game.createSave("LAL");
    const request = vi.fn<typeof fetch>(async () => Response.json({
      choices: [{ message: { content: '{"kind":"trade","mode":"execute","givePlayers":["A"],"receivePlayers":["B"],"force":true}' } }],
    }));
    const assistant = new TelegramAssistant({ keyFile, fetchImpl: request });
    const text = "掘金会怎样评价我的这组筹码";
    expect(await assistant.interpret(text, snapshot)).toMatchObject({ kind: "trade", mode: "preview", force: false });
    expect(request).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(request.mock.calls[0][1]?.body));
    expect(body.messages[1].content).toContain(snapshot.gm.goalText);
    expect(body.tools).toBeUndefined();
    request.mockRejectedValueOnce(new Error("offline"));
    expect(await assistant.interpret(text, snapshot)).toMatchObject({ kind: "advice" });
    const offline = new TelegramAssistant({ keyFile: path.join(temp, "missing"), fetchImpl: request });
    expect(await offline.interpret(text, snapshot)).toMatchObject({ kind: "advice" });
    expect(request).toHaveBeenCalledTimes(2);
  });
});
