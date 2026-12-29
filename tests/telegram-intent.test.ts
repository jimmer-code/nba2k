import { describe, expect, it } from "vitest";
import { deterministicIntent, parseModelJson } from "@/telegram/intent";

describe("standalone Telegram intent", () => {
  it("handles explicit advance scopes without a model call", () => {
    expect(deterministicIntent("推进到交易截止日")).toEqual({ kind: "advance", scope: "DEADLINE" });
    expect(deterministicIntent("打一轮季后赛")).toEqual({ kind: "advance", scope: "PLAYOFF_ROUND" });
    expect(deterministicIntent("继续")).toEqual({ kind: "advance", scope: "AUTO" });
  });

  it("parses named players, draft assets and salary offers offline without advancing on a question", () => {
    expect(deterministicIntent("看看约基奇")).toMatchObject({ kind: "player", player: "约基奇" });
    expect(deterministicIntent("如果送出 2029 OKC 首轮能换到什么")).toEqual({ kind: "find", pick: "2029 OKC 首轮" });
    expect(deterministicIntent("预演把 A + 2029 OKC 首轮换成 B")).toMatchObject({
      kind: "trade", mode: "preview", givePlayers: ["A"], givePicks: ["2029 OKC 首轮"], receivePlayers: ["B"],
    });
    expect(deterministicIntent("直接签下 A，3 年 25M")).toMatchObject({ kind: "sign", mode: "execute", player: "A", years: 3, avgSalary: 25 });
    expect(deterministicIntent("到截止日怎么办？")).toBeNull();
    expect(deterministicIntent("选秀有什么建议")).toBeNull();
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
