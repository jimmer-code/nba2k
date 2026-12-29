import { createCanvas, loadImage } from "@napi-rs/canvas";
import { describe, expect, it } from "vitest";
import type { SeriesState } from "../src/domain/sim/season";
import { renderCard, type BroadcastCard } from "../src/telegram/cards";

const team = {
  kind: "team", team: "BOS", name: "凯尔特人", phase: "常规赛", date: "2027-02-06",
  wins: 32, losses: 18, conference: "EAST", rank: 3, trust: 74, chemistry: 59,
  goal: "打进分区决赛", salary: 214.9, cap: 164.96, firstApron: 209.02, secondApron: 221.69,
  form: ["W", "L", "W", "W"],
  starters: [
    { position: "PG", name: "Luka Dončić", overall: 96 },
    { position: "SG", name: "Kentavious Caldwell-Pope", overall: 78 },
    { position: "SF", name: "扬尼斯·阿德托昆博 Giannis Antetokounmpo", overall: 95 },
    { position: "PF", name: "Kristaps Porziņģis", overall: 87 },
    { position: "C", name: "尼古拉·约基奇", overall: 98 },
  ],
} satisfies BroadcastCard;

const decision = {
  kind: "decision", team: "OKC", date: "2027-01-16", trust: 72, chemistry: 56, title: "交易流言",
  body: "交易截止日临近，记者追问球队是否考虑送走 Shai Gilgeous-Alexander。你怎么回应？",
  choices: [
    { label: "公开支持留队", effect: "本人满意度 +10，队友满意度 +5，老板信任 -2" },
    { label: "愿意听取报价", effect: "本人满意度 -12，队友满意度 -4，老板信任 +3" },
  ],
} satisfies BroadcastCard;

const player = {
  kind: "player", team: "MIL", name: "扬尼斯·阿德托昆博 Giannis Antetokounmpo",
  age: 31, position: "PF / C", contract: "剩余 3 年 · 本赛季 58.42M", status: "左膝扭伤，预计缺席 4 周",
  personality: "领袖型", morale: 84, tags: ["转换进攻", "强力终结", "精英护筐"],
  ratings: {
    overall: 96, potential: 97, potentialLow: 95, potentialHigh: 99,
    rebounding: 95, inside: 96, finishing: 99, shooting: 80, threePoint: 66, playmaking: 82,
    perimeterD: 84, interiorD: 92, freeThrow: 71, usageTendency: 0.32, confidence: 1, ratingVersion: "test",
  },
} satisfies BroadcastCard;

const trade = {
  kind: "trade", legal: false, matched: false,
  left: { team: "LAL", assets: [{ name: "Nickeil Alexander-Walker", detail: "SG · 78 OVR · 28 岁 · 31.4M" }, "2029 年首轮签（前三保护）"], outgoing: 31.4, incoming: 42, powerDelta: 1.25 },
  right: { team: "BOS", assets: ["Jaylen Brown"], outgoing: 42, incoming: 31.4, powerDelta: -0.5 },
  risk: "湖人将越过第二土豪线", feedback: "我们需要能立即进入轮换的侧翼球员。",
} satisfies BroadcastCard;

const clutch = {
  kind: "clutch", stage: "首轮 G7 · 抢七", series: "OKC 4 – 3 PHX", date: "2027-04-29",
  home: { team: "OKC", score: 121, leaders: [{ name: "Chet Holmgren", value: 27 }, { name: "Thomas Sorber", value: 13 }, { name: "Ajay Mitchell", value: 9 }] },
  away: { team: "PHX", score: 84, leaders: [{ name: "Miles Bridges", value: 20 }, { name: "Mark Williams", value: 13 }, { name: "Devin Booker", value: 4 }] },
  plays: [{ clock: "Q4 0:00", team: "OKC", name: "Shai Gilgeous-Alexander", action: "三分命中", score: "121–84", swing: "" }],
} satisfies BroadcastCard;

const dynasty = {
  kind: "dynasty", team: "OKC", champion: "休斯敦 火箭", championTeam: "HOU", season: 2027,
  mvp: "Nikola Jokić", dpoy: "Tyrese Haliburton", roy: "Cooper Flagg", fmvp: "Fred VanVleet",
  allNba: ["Nikola Jokić", "Tyrese Haliburton", "Scottie Barnes", "Domantas Sabonis", "Jalen Johnson"],
  titles: [], championTitles: [2027],
} satisfies BroadcastCard;

function series(round: SeriesState["round"], conference: SeriesState["conference"], index: number,
                aTeamId: string, bTeamId: string): SeriesState {
  return {
    id: [round, conference, index].join("-"), round, conference, aTeamId, bTeamId,
    winsA: 4, winsB: 2, gamesPlayed: 6, done: true, winnerId: aTeamId, nextGameDate: "2027-05-20",
  };
}

const bracket = {
  kind: "bracket", season: 2027, team: "LAL",
  series: [
    series("R1", "EAST", 1, "BOS", "ATL"), series("R1", "EAST", 2, "CLE", "NYK"),
    series("R1", "EAST", 3, "DET", "TOR"), series("R1", "EAST", 4, "ORL", "PHI"),
    series("R1", "WEST", 1, "LAL", "DEN"), series("R1", "WEST", 2, "PHX", "HOU"),
    series("R1", "WEST", 3, "OKC", "LAC"), series("R1", "WEST", 4, "SAS", "MIN"),
    series("CONF_SEMI", "EAST", 1, "BOS", "CLE"), series("CONF_SEMI", "EAST", 2, "DET", "ORL"),
    series("CONF_SEMI", "WEST", 1, "LAL", "PHX"), series("CONF_SEMI", "WEST", 2, "OKC", "SAS"),
    series("CONF_FINAL", "EAST", 1, "BOS", "DET"), series("CONF_FINAL", "WEST", 1, "LAL", "OKC"),
    series("FINALS", null, 1, "LAL", "BOS"),
  ],
} satisfies BroadcastCard;

const lottery = {
  kind: "lottery", team: "SAS", year: 2027, revealed: 6,
  order: ["SAS", "CHA", "WAS", "IND", "ORL", "BKN", "LAC", "ATL", "CHI", "DET", "GSW", "PHX", "TOR", "MIL", "CLE"]
    .map((holderTeamId, i) => ({ pickNumber: i + 1, holderTeamId, originalTeamId: i === 8 ? "UTA" : holderTeamId })),
} satisfies BroadcastCard;

describe("Telegram broadcast PNG rendering", () => {
  it("encodes and decodes all eight full-size cards", async () => {
    for (const card of [team, player, trade, bracket, lottery, decision, clutch, dynasty]) {
      const png = renderCard(card);
      const image = await loadImage(png);
      expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(image.width).toBe(1080);
      expect(image.height).toBeGreaterThan(900);
      expect(image.height).toBeLessThan(2000);
    }
  });

  it("wraps long championship histories and handles games with no play-by-play", () => {
    const flags = Array.from({ length: 14 }, (_, i) => 2014 + i);
    const expanded = renderCard({ ...dynasty, championTitles: flags });
    expect(expanded.readUInt32BE(20)).toBeGreaterThan(renderCard(dynasty).readUInt32BE(20));
    const regular = renderCard({ ...clutch, stage: "常规赛", series: "", plays: [] });
    expect(regular.readUInt32BE(20)).toBeLessThan(renderCard(clutch).readUInt32BE(20));
  });

  it("renders distinct Chinese glyphs and the tail of a wrapped name with unknown potential", () => {
    const unknown = { ...player.ratings, potential: null, potentialLow: null, potentialHigh: null };
    const input = { ...player, ratings: unknown };
    const normal = renderCard(input);
    expect(renderCard({ ...input, name: input.name.replace("扬", "李") }).equals(normal)).toBe(false);
    expect(renderCard({ ...input, name: input.name + " Jr." }).equals(normal)).toBe(false);
    expect(renderCard(player).equals(normal)).toBe(false);
    expect(normal.readUInt32BE(20)).toBe(renderCard(player).readUInt32BE(20) - 75);
    const waiting = renderCard({ ...input, stage: "巅峰期", production: { label: "待开赛" } });
    const active = renderCard({ ...input, stage: "巅峰期", production: { label: "本赛季 · 1 场", values: ["32.0", "7.0", "4.0", "50.0%", "—"] } });
    expect(active.readUInt32BE(20)).toBeGreaterThan(waiting.readUInt32BE(20));
  });

  it("keeps earlier PNGs immutable across redraws, cache hits and caller mutations", () => {
    const original = renderCard(team);
    const expected = Buffer.from(original);
    original.fill(0);
    const copy = renderCard(team);
    expect(copy.equals(expected)).toBe(true);
    copy.fill(0);
    expect(renderCard(team).equals(expected)).toBe(true);
    for (let wins = 0; wins < 10; wins++) {
      expect(renderCard({ ...team, wins }).equals(expected)).toBe(false);
    }
    expect(renderCard(team).equals(expected)).toBe(true);
  });

  it("redraws salary and legality independently and expands for longer offers", () => {
    const blocked = renderCard(trade);
    expect(renderCard({ ...trade, matched: true }).equals(blocked)).toBe(false);
    expect(renderCard({ ...trade, legal: true }).equals(blocked)).toBe(false);
    const expanded = renderCard({ ...trade, feedback: trade.feedback.repeat(8) });
    expect(expanded.readUInt32BE(20)).toBeGreaterThan(blocked.readUInt32BE(20));
  });

  it("connects winners to the same branches when home court flips and preserves pending rounds", () => {
    const flipped = bracket.series.map(s => s.round === "R1" ? s : {
      ...s, aTeamId: s.bTeamId, bTeamId: s.aTeamId, winsA: s.winsB, winsB: s.winsA,
    });
    const final = renderCard(bracket);
    expect(renderCard({ ...bracket, series: flipped.reverse() }).equals(final)).toBe(true);
    const firstRound = renderCard({ ...bracket, series: bracket.series.slice(0, 8) });
    expect(firstRound.equals(final)).toBe(false);
    expect(firstRound.equals(renderCard({ ...bracket, series: [] }))).toBe(false);
  });

  it("keeps both conference connectors inside the same 48 pixel outer margins", async () => {
    const frame = await loadImage(renderCard(bracket));
    const ctx = createCanvas(frame.width, frame.height).getContext("2d");
    ctx.drawImage(frame, 0, 0);
    for (const y of [439, 1267]) {
      const row = ctx.getImageData(0, y, frame.width, 1).data;
      const background = row.slice(0, 4);
      const pixel = (x: number) => row.slice(4 * x, 4 * x + 4);
      for (let i = 0; i < 48; i++) {
        expect(pixel(i)).toEqual(background);
        expect(pixel(frame.width - 1 - i)).toEqual(background);
      }
      expect(pixel(frame.width - 49)).not.toEqual(background);
    }
  });

  it("reveals 14 down to 1 by pick number, including traded origins, without leaking hidden slots", () => {
    expect(() => renderCard({ ...lottery, revealed: 0 })).toThrow(RangeError);
    const order = [...lottery.order].reverse();
    for (const revealed of [1, 6, 13, 14]) {
      const visible = 15 - revealed;
      const frame = renderCard({ ...lottery, order, revealed });
      const redacted = order.filter(pick => pick.pickNumber >= visible && pick.pickNumber <= 14);
      expect(renderCard({ ...lottery, order: redacted.reverse(), revealed }).equals(frame)).toBe(true);
      const changed = order.map(pick => pick.pickNumber === visible ? { ...pick, holderTeamId: "BOS" } : pick);
      expect(renderCard({ ...lottery, order: changed, revealed }).equals(frame)).toBe(false);
    }
    const withoutOrigin = order.map(({ holderTeamId, pickNumber }) => ({ holderTeamId, pickNumber }));
    expect(renderCard({ ...lottery, order: withoutOrigin }).equals(renderCard(lottery))).toBe(false);
  });
});
