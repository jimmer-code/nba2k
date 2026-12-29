import { extensionTerms } from "./freeagency";
import { activeScheme, type LoadMode, type Scheme } from "./coaching";
import { contractEndSeason } from "./salary";
import type { DayReport, LeagueGame, LeaguePlayer, LeagueState } from "./sim/season";
import type { GmTactics } from "./types";

export const goals = {
  CONTENDER: "冲击总冠军，至少打进分区决赛",
  PLAYOFF: "打进分区前八，拿到季后赛席位",
  REBUILD: "培养新核心，24 岁及以下球员常规赛场均合计打满 40 分钟",
};

type DecisionKind = "minutes" | "extension" | "conflict" | "rumor" | "injury" | "stretch" | "playoffs";

interface Outcome {
  trust: number;
  room: number;
  mood?: number;
  minutes?: number;
  salary?: number;
  tactics?: Partial<GmTactics>;
}

interface Choice extends Outcome {
  id: string;
  label: string;
  effect: string;
}

interface Decision {
  id: string;
  date: string;
  kind: DecisionKind;
  playerId?: string;
  title: string;
  body: string;
  choices: Choice[];
}

export interface GmCareer {
  goal: keyof typeof goals;
  trust: number;
  tactics: GmTactics;
  scheme?: Scheme;
  loads?: Record<string, LoadMode>;
  pending: Decision | null;
  seen: DecisionKind[];
  news: string[];
}

export function newCareer(phase: string, previous?: GmCareer): GmCareer {
  return {
    goal: phase === "CONTENDER" || phase === "REBUILD" ? phase : "PLAYOFF",
    trust: previous?.trust ?? 60,
    ...(activeScheme(previous) && { scheme: previous?.scheme }),
    ...(previous?.loads && { loads: { ...previous.loads } }),
    tactics: previous?.tactics ?? { pace: "balanced", defense: "balanced", rotation: "balanced" },
    pending: null,
    seen: [],
    news: [],
  };
}

const pace = { balanced: "均衡节奏", fast: "提速", slow: "压节奏" };
const defense = { balanced: "均衡防守", paint: "保护禁区", perimeter: "紧盯外线" };
const rotation = { balanced: "常规轮换", tight: "缩短轮换", deep: "扩大轮换" };

export function validTactics(value: GmTactics) {
  return value && Object.keys(pace).includes(value.pace) && Object.keys(defense).includes(value.defense) && Object.keys(rotation).includes(value.rotation);
}

export function tacticsText(value: Partial<GmTactics>) {
  return [value.pace && pace[value.pace], value.defense && defense[value.defense], value.rotation && rotation[value.rotation]].filter(Boolean).join("、");
}

export function adjust(score: number, change: number) {
  return Math.max(0, Math.min(100, score + change));
}

function choice(id: string, label: string, outcome: Outcome): Choice {
  const signed = (v: number) => v > 0 ? `+${v}` : String(v);
  const details = [
    outcome.tactics && tacticsText(outcome.tactics),
    outcome.minutes && `目标出场 ${outcome.minutes} 分钟`,
    outcome.mood && `本人满意度 ${signed(outcome.mood)}`,
    outcome.room && `队友满意度 ${signed(outcome.room)}`,
    `老板信任 ${signed(outcome.trust)}`,
  ];
  return { id, label, ...outcome, effect: details.filter(Boolean).join("，") };
}

function open(career: GmCareer, state: LeagueState, kind: DecisionKind, title: string, body: string, choices: Choice[], subject?: LeaguePlayer) {
  career.seen.push(kind);
  career.pending = {
    id: globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 16),
    date: state.currentDate, kind, title, body, choices, playerId: subject?.id,
  };
}

export function beforePlayoffs(career: GmCareer, state: LeagueState, teamId: string) {
  if (career.seen.includes("playoffs") || !state.playoffs) return;
  const firstRound = state.playoffs.series.filter((s) => s.round === "R1");
  if (!firstRound.length || firstRound.some((s) => s.gamesPlayed > 0)) return;
  const series = firstRound.find((s) => s.aTeamId === teamId || s.bTeamId === teamId);
  if (!series) {
    open(career, state, "playoffs", "无缘季后赛", "首轮即将开打。老板要你给出下赛季的用人方向。", [
      choice("develop", "开放轮换席位", { tactics: { rotation: "deep" }, trust: -1, room: 5 }),
      choice("core", "围绕主力备战", { tactics: { rotation: "tight" }, trust: 2, room: -3 }),
    ]);
    return;
  }
  const opponent = series.aTeamId === teamId ? series.bTeamId : series.aTeamId;
  const rival = state.teams.find((t) => t.id === opponent)!;
  open(career, state, "playoffs", "季后赛首轮布置", `对手是${rival.name}（${rival.wins} 胜 ${rival.losses} 负）。教练组在等你拍板。`, [
    choice("inside", "压住禁区", { tactics: { defense: "paint", pace: "slow", rotation: "tight" }, trust: 2, room: -3 }),
    choice("outside", "追防射手", { tactics: { defense: "perimeter", pace: "fast", rotation: "deep" }, trust: -1, room: 4 }),
    choice("keep", "沿用现有战术", { trust: -1, room: 2 }),
  ]);
}

function regularDecision(career: GmCareer, state: LeagueState, teamId: string, played: number) {
  const eligible = (kind: DecisionKind) => !career.seen.includes(kind);
  const roster = state.players.filter((p) => p.teamId === teamId).sort((a, b) => b.ratings.overall - a.ratings.overall);
  const active = roster.filter((p) => p.status === "ACTIVE");
  const hurt = roster.find((p) => p.injury && p.injury.weeksRemaining > 0);
  if (eligible("injury") && hurt?.injury) {
    open(career, state, "injury", "伤病打乱轮换", `${hurt.name} ${hurt.injury.description}，预计缺席约 ${Math.ceil(hurt.injury.weeksRemaining)} 周。谁来分担空出的时间？`, [
      choice("bench", "让替补分担", { tactics: { rotation: "deep" }, trust: -1, room: 5, mood: 6 }),
      choice("star", "主力多扛一阵", { tactics: { rotation: "tight" }, trust: 2, room: -3, mood: -3 }),
    ], hurt);
    return;
  }

  if (eligible("minutes")) {
    const bench = active.slice(5);
    const mpg = (p: LeaguePlayer) => (p.seasonStats[0]?.mp ?? 0) / Math.max(1, p.seasonStats[0]?.g ?? 0);
    const player = bench.find((p) => mpg(p) < 15) ?? active.at(-1);
    if (player) {
      const stats = player.seasonStats[0];
      const sample = stats?.g ? `出战 ${stats.g} 场，场均 ${mpg(player).toFixed(1)} 分钟` : "还在等本季的出场机会";
      open(career, state, "minutes", "出场时间之争", `${player.name} ${sample}。他想在轮换里有个固定位置，教练更看重阵容磨合。`, [
        choice("role", "给他固定时间", { trust: -2, room: -10, mood: 15, minutes: 20 }),
        choice("staff", "支持教练安排", { trust: 2, room: 10, mood: -12 }),
      ], player);
      return;
    }
  }

  if (eligible("conflict") && (played >= 12 || !career.seen.length)) {
    const leader = active[0];
    open(career, state, "conflict", "更衣室矛盾", leader && active[1]
      ? `${leader.name} 和 ${active[1].name} 对末节球权有分歧，教练想统一打法。`
      : "更衣室对末节用人意见不一，教练想统一打法。", [
      choice("lead", "交给核心", { tactics: { rotation: "tight" }, trust: 2, room: -5, mood: 8 }),
      choice("share", "让更多人参与", { tactics: { rotation: "deep" }, trust: -2, room: 6, mood: -6 }),
    ], leader);
    return;
  }

  if (eligible("extension") && played >= 24) {
    const candidates = roster.filter((p) => p.contract.years.length > 0 && p.contract.years.length <= 2);
    const player = candidates.find((p) => {
      const terms = extensionTerms(p, state.season);
      return terms.suggestedSalary <= terms.maxSalary;
    }) ?? candidates[0];
    if (player) {
      const terms = extensionTerms(player, state.season);
      const salary = terms.suggestedSalary;
      const canExtend = salary <= terms.maxSalary;
      const ask = canExtend ? "经纪人愿意现在谈两年续约。" : `要价 ${salary.toFixed(2)}M 超过续约上限 ${terms.maxSalary.toFixed(2)}M。`;
      open(career, state, "extension", "提前续约窗口", `${player.name} 的合同到 ${contractEndSeason(player.contract)} 年。${ask}`, [
        canExtend
          ? choice("sign", `续约 2 年，每年 ${salary.toFixed(2)}M`, { salary, trust: -2, room: 4, mood: 5 })
          : choice("talk", "约定自由市场再谈", { trust: -2, room: 4, mood: 7 }),
        choice("wait", "暂缓谈判", { trust: 2, room: -3, mood: -9 }),
      ], player);
      return;
    }
  }

  if (eligible("rumor") && state.currentDate >= `${state.season}-01-10` && state.currentDate <= `${state.season}-02-06`) {
    const player = roster.find((p) => !p.contract.noTrade);
    if (player) {
      open(career, state, "rumor", "交易流言", `交易截止日临近，记者追问球队是否考虑送走 ${player.name}。你怎么回应？`, [
        choice("back", "公开支持留队", { trust: -2, room: 5, mood: 10 }),
        choice("listen", "愿意听取报价", { trust: 3, room: -4, mood: -12 }),
      ], player);
      return;
    }
  }

  if (eligible("stretch") && played >= 70) {
    const next = state.games.filter((g) => g.status === "SCHEDULED" && (g.homeTeamId === teamId || g.awayTeamId === teamId))
      .sort((a, b) => a.date.localeCompare(b.date))[0];
    if (!next) return;
    const opponent = state.teams.find((t) => t.id === (next.homeTeamId === teamId ? next.awayTeamId : next.homeTeamId))!;
    open(career, state, "stretch", "收官关键战", `${next.date} 将对阵${opponent.name}，教练希望提前敲定冲刺阶段的打法。`, [
      choice("attack", "抢开局", { tactics: { pace: "fast", rotation: "tight" }, trust: 3, room: -4 }),
      choice("rest", "为主力留力", { tactics: { pace: "slow", rotation: "deep" }, trust: -2, room: 5 }),
    ]);
  }
}

export function youngMinutes(game: LeagueGame, teamId: string, young: Set<string>) {
  const lines = game.homeTeamId === teamId ? game.box?.home : game.box?.away;
  return lines?.reduce((sum, line) => sum + (young.has(line.playerId) ? line.mp : 0), 0) ?? 0;
}

/** Grade each team game once, regardless of whether the GM advances by game or by month. */
export function afterGmDay(career: GmCareer, state: LeagueState, teamId: string, report: DayReport, endOfStep: boolean) {
  const team = state.teams.find((t) => t.id === teamId)!;
  const result = report.results.find((g) => g.home === team.abbr || g.away === team.abbr);
  const played = team.wins + team.losses;
  if (result) {
    const won = (result.home === team.abbr) === (result.homeScore > result.awayScore);
    let delta = won ? 1 : -1;
    const game = state.games.find((g) => g.id === result.gameId)!;
    if (game.type === "REGULAR") {
      if (career.goal === "CONTENDER" && played % 5 === 0) delta--;
      if (career.goal === "REBUILD") {
        const young = new Set(state.players.filter((p) => p.age <= 24).map((p) => p.id));
        const development = youngMinutes(game, teamId, young) >= 40 ? 1 : -1;
        delta = played % 3 === 0 ? development : delta;
      }
    }
    career.trust = adjust(career.trust, delta);
  }

  if (state.phase === "REGULAR_SEASON" && (result || endOfStep || career.seen.length)) {
    regularDecision(career, state, teamId, played);
  } else if (state.phase === "PLAYOFFS") {
    beforePlayoffs(career, state, teamId);
  }
}
