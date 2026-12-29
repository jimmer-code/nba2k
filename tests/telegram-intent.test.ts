import { describe, expect, it } from "vitest";
import { deterministicIntent, parseModelJson } from "@/telegram/intent";

describe("standalone Telegram intent", () => {
  it("handles explicit advance scopes without a model call", () => {
    expect(deterministicIntent("推进到交易截止日")).toEqual({ kind: "advance", scope: "DEADLINE" });
    expect(deterministicIntent("打一轮季后赛")).toEqual({ kind: "advance", scope: "PLAYOFF_ROUND" });
    expect(deterministicIntent("继续")).toEqual({ kind: "advance", scope: "AUTO" });
  });

  it("keeps god mode as explicit natural-language switches", () => {
    expect(deterministicIntent("开启上帝模式")).toEqual({ kind: "god", action: "enable" });
    expect(deterministicIntent("关闭上帝模式")).toEqual({ kind: "god", action: "disable" });
    expect(deterministicIntent("恢复伤病")).toEqual({ kind: "god", action: "injuries_off" });
    expect(deterministicIntent("撤销上帝操作")).toEqual({ kind: "god", action: "undo" });
  });

  it("parses a god-mode player rating edit", () => {
    expect(deterministicIntent("把约基奇的三分调到 95")).toEqual({
      kind: "god",
      action: "set_rating",
      player: "约基奇",
      field: "threePoint",
      value: 95,
    });
  });

  it("normalises one model command instead of exposing a tool loop", () => {
    expect(parseModelJson('{"kind":"trade","mode":"preview","partner":"BOS","givePlayers":["A"],"receivePlayers":["B"]}')).toEqual({
      kind: "trade",
      mode: "preview",
      partner: "BOS",
      givePlayers: ["A"],
      givePicks: [],
      receivePlayers: ["B"],
      receivePicks: [],
      force: false,
    });
    expect(parseModelJson('{"kind":"god","action":"set_rating","player":"Jokic","field":"threePoint","value":95}')).toEqual({
      kind: "god",
      action: "set_rating",
      player: "Jokic",
      field: "threePoint",
      value: 95,
    });
  });

  it("fails closed on malformed model output", () => {
    expect(parseModelJson("not json")).toEqual({ kind: "unknown", reason: "模型没有返回明确的 JSON 指令。" });
  });
});
