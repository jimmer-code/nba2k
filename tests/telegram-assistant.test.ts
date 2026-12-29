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
