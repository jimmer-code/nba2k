import { adjust, youngMinutes, type GmCareer } from "./gm";
import { seasonMoney } from "./salary";
import { production, type DayReport, type LeagueGame, type LeaguePlayer, type LeagueState } from "./sim/season";

interface Performance {
  player: LeaguePlayer;
  teamId: string;
  games: number;
  points: number;
  minutes: number;
  production: number;
  defense: number;
  mvp: number;
}

function performances(state: LeagueState, finalsTeam?: string) {
  const players = new Map(state.players.map((p) => [p.id, p]));
  const teams = new Map(state.teams.map((t) => [t.id, t]));
  const stats = new Map<string, Performance>();
  for (const game of state.games) {
    if (game.status !== "FINAL" || !game.box) continue;
    if (finalsTeam ? game.round !== "FINALS" : game.type !== "REGULAR") continue;
    for (const line of [...game.box.home, ...game.box.away]) {
      if (finalsTeam && line.teamId !== finalsTeam) continue;
      const player = players.get(line.playerId);
      if (!player) continue;
      const stat = stats.get(player.id) ?? {
        player, teamId: line.teamId, games: 0, points: 0, minutes: 0, production: 0, defense: 0, mvp: 0,
      };
      stat.teamId = line.teamId;
      stat.games++;
      stat.points += line.pts;
      stat.minutes += line.mp;
      stat.production += production(line);
      stat.defense += line.blk * 2 + line.stl * 1.5;
      stats.set(player.id, stat);
    }
  }
  for (const stat of stats.values()) {
    const team = teams.get(stat.teamId)!;
    stat.mvp = stat.production / stat.games * team.wins / Math.max(1, team.wins + team.losses);
    stat.defense = stat.defense / stat.games + 0.1 * (stat.player.ratings.interiorD + stat.player.ratings.perimeterD);
  }
  return [...stats.values()];
}

function mvpRace(state: LeagueState) {
  const minimum = Math.min(40, Math.max(1, Math.floor(Math.max(...state.teams.map((t) => t.wins + t.losses)) / 2)));
  return performances(state).filter((s) => s.games >= minimum).sort((a, b) => b.mvp - a.mvp || b.production - a.production);
}

function teamName(state: LeagueState, id: string) {
  return state.teams.find((t) => t.id === id)?.name ?? id;
}

function streaks(state: LeagueState, user: string) {
  const runs = new Map<string, number>();
  const games = state.games.filter((g) => g.status === "FINAL").sort((a, b) => a.date.localeCompare(b.date));
  const add = (id: string, win: boolean) => {
    const last = runs.get(id) ?? 0;
    runs.set(id, win ? Math.max(0, last) + 1 : Math.min(0, last) - 1);
  };
  for (const game of games) {
    const homeWin = game.homeScore! > game.awayScore!;
    add(game.homeTeamId, homeWin);
    add(game.awayTeamId, !homeWin);
  }
  const sorted = [...runs].sort((a, b) => b[1] - a[1]);
  const leaders = new Set([user, sorted[0]?.[0], sorted.at(-1)?.[0]]);
  return [...leaders].flatMap((id) => {
    if (!id) return [];
    const run = runs.get(id) ?? 0;
    return Math.abs(run) >= 2 ? [`${teamName(state, id)} ${Math.abs(run)} 连${run > 0 ? "胜" : "败"}`] : [];
  });
}

const lineText = (p: Performance) => `${p.player.name} 场均 ${(p.points / p.games).toFixed(1)} 分`;

export function leagueNews(state: LeagueState, teamId: string, injuries: DayReport["injuries"]) {
  const news: string[] = [];
  if (state.playoffs?.championTeamId) news.push(`${teamName(state, state.playoffs.championTeamId)} 夺得 ${state.season} 年总冠军`);
  const deadline = `${state.season}-02-06`;
  if (state.phase === "REGULAR_SEASON") {
    const days = Math.round((Date.parse(deadline) - Date.parse(state.currentDate)) / 86400000);
    news.push(days < 0 ? `交易截止日 ${deadline} 已过` : days ? `距交易截止日 ${deadline} 还有 ${days} 天` : "今天是交易截止日，仍可完成交易");
  }
  const streak = streaks(state, teamId);
  if (streak.length) news.push(streak.join("，"));
  const leaders = mvpRace(state).slice(0, 3);
  if (leaders.length) news.push(`常规赛 MVP 榜 · ${leaders.map(lineText).join("，")}`);
  const mine = new Set(state.players.filter((p) => p.teamId === teamId).map((p) => p.id));
  const reports = [...injuries].reverse().sort((a, b) => Number(mine.has(b.playerId)) - Number(mine.has(a.playerId)));
  if (reports.length) {
    const headlines = reports.slice(0, 3).map((i) => `${mine.has(i.playerId) ? "本队 " : ""}${i.name} ${i.description}（预计 ${i.weeks} 周）`);
    news.splice(mine.has(reports[0].playerId) ? 0 : 2, 0, `本次新增伤病 ${reports.length} 人次 · ${headlines.join("，")}`);
  }
  return news;
}

export interface SeasonHonor {
  type: "CHAMPION" | "MVP" | "DPOY" | "ROY" | "ALL_NBA" | "FMVP" | "MILESTONE" | "STEAL";
  player?: LeaguePlayer;
  teamId?: string;
  detail?: string;
}

export function seasonHonors(state: LeagueState, champion: string | null, user: string | null, review?: string): SeasonHonor[] {
  const honors: SeasonHonor[] = [];
  const award = (type: SeasonHonor["type"], performance?: Performance, detail?: string) => {
    if (performance) honors.push({ type, player: performance.player, teamId: performance.teamId, detail });
  };
  if (champion) {
    const t = state.teams.find((t) => t.id === champion)!;
    honors.push({ type: "CHAMPION", teamId: champion, detail: `${t.city} ${t.name}` });
    const finals = performances(state, champion).sort((a, b) => b.production - a.production);
    award("FMVP", finals[0], finals[0] && `总决赛 ${finals[0].games} 场，${lineText(finals[0])}`);
  }
  const qualified = mvpRace(state);
  award("MVP", qualified[0], qualified[0] && `赛季评分 ${qualified[0].mvp.toFixed(1)}`);
  award("DPOY", [...qualified].sort((a, b) => b.defense - a.defense)[0]);
  const productionOrder = [...qualified].sort((a, b) => b.production / b.games - a.production / a.games);
  award("ROY", productionOrder.find((s) => s.player.yearsPro === 0));
  for (const p of qualified.slice(0, 5)) award("ALL_NBA", p);
  const team = state.teams.find((t) => t.id === user);
  if (team) {
    const wins = state.playoffs?.series.filter((s) => s.winnerId === user).length ?? 0;
    const made = state.playoffs?.series.some((s) => s.aTeamId === user || s.bTeamId === user);
    const finish = made ? ["首轮止步", "分区半决赛", "分区决赛", "总决赛", "夺冠"][wins] : "无缘季后赛";
    honors.push({ type: "MILESTONE", teamId: team.id, detail: `${team.name} ${team.wins} 胜 ${team.losses} 负，${finish}` });
    if (review) honors.push({ type: "MILESTONE", teamId: team.id, detail: review });
    let best = 0;
    let highlight = "";
    for (const game of state.games) {
      if (!game.box || (game.homeTeamId !== user && game.awayTeamId !== user)) continue;
      const lines = game.homeTeamId === user ? game.box.home : game.box.away;
      for (const line of lines) {
        if (line.pts <= best) continue;
        best = line.pts;
        highlight = `${game.date} · ${line.name} 单场 ${best} 分，刷新本季队内纪录`;
      }
    }
    if (highlight) honors.push({ type: "MILESTONE", teamId: team.id, detail: highlight });
  }
  const leader = [...qualified].sort((a, b) => b.points - a.points)[0];
  if (leader) award("MILESTONE", leader, `常规赛总得分榜首 · ${leader.player.name} ${leader.points} 分`);
  const rotation = productionOrder.filter((p) => p.minutes / p.games >= 15);
  const latePicks = rotation.filter(({ player: p }) =>
    p.draftPick && (p.draftRound === 2 || (p.draftRound === 1 && p.draftPick > 14))
  ).sort((a, b) => Number(b.teamId === user) - Number(a.teamId === user));
  for (const p of latePicks.slice(0, 3)) {
    const round = p.player.draftRound === 2 ? "次轮" : "首轮";
    award("STEAL", p, `${teamName(state, p.teamId)} · ${round}第 ${p.player.draftPick} 顺位，${lineText(p)}`);
  }
  // Imported rosters can lack draft history. Salary alone only supports a contract highlight.
  const budget = seasonMoney(state.season).salaryCap * 0.05;
  for (const p of rotation) {
    if (p.teamId !== user) continue;
    const salary = p.player.contract.years.find((year) => year.season === state.season)?.salary;
    if (salary && salary < budget) {
      award("MILESTONE", p, `超值合同 · 年薪 ${salary.toFixed(1)}M，${lineText(p)}`);
      break;
    }
  }
  return honors;
}

export function seasonReview(career: GmCareer, state: LeagueState, user: string) {
  const series = state.playoffs?.series.filter((s) => s.aTeamId === user || s.bTeamId === user) ?? [];
  let met = career.goal === "CONTENDER" ? series.length >= 3 : series.length >= 1;
  let detail = "";
  if (career.goal === "REBUILD") {
    const young = new Set(state.players.filter((p) => p.age <= 24).map((p) => p.id));
    const games = state.games.filter((g) => g.type === "REGULAR" && g.status === "FINAL" && (g.homeTeamId === user || g.awayTeamId === user));
    const minutes = games.reduce((sum, g) => sum + youngMinutes(g, user, young), 0) / Math.max(1, games.length);
    met = minutes >= 40;
    detail = `，年轻球员场均合计 ${minutes.toFixed(1)} 分钟`;
  }
  const before = career.trust;
  career.trust = adjust(before, state.playoffs?.championTeamId === user ? 15 : met ? 8 : -8);
  return `赛季目标${met ? "达成" : "未达成"}${detail}，老板信任 ${before} → ${career.trust}`;
}

export const rounds: Record<string, string> = { R1: "首轮", CONF_SEMI: "分区半决赛", CONF_FINAL: "分区决赛", FINALS: "总决赛" };

type Play = NonNullable<NonNullable<LeagueGame["box"]>["clutch"]>[number];

export function describePlay(p: Play, prior?: Play) {
  const clock = p.secondsLeft == null ? "" : `${Math.floor(p.secondsLeft / 60)}:${String(p.secondsLeft % 60).padStart(2, "0")}`;
  const margin = p.homeScore - p.awayScore;
  const previous = prior ? prior.homeScore - prior.awayScore : 0;
  const swing = margin === 0 ? "追平" : margin * previous < 0 ? "反超" : "";
  return { clock, swing };
}

export function clutchRecap(state: LeagueState, games: LeagueGame[], user: string | null) {
  const highlights = games.filter((g) => g.type === "PLAYOFF" && g.box?.clutch?.length).map((g) => {
    const series = state.playoffs?.series.find((s) => s.id === g.seriesId);
    const clincher = series?.done && g.gameNo === series.gamesPlayed;
    const mine = g.homeTeamId === user || g.awayTeamId === user;
    // Keep the title game even if our team was eliminated in a previous round.
    const titleGame = g.round === "FINALS" && clincher;
    const priority = (titleGame ? 32 : 0) + (mine ? 16 : 0) + (clincher ? 8 : 0)
      + (g.gameNo === 7 ? 4 : 0) + (g.round === "FINALS" ? 2 : 0) + (Math.abs(g.homeScore! - g.awayScore!) <= 5 ? 1 : 0);
    return { g, clincher, priority };
  });
  return highlights.sort((a, b) => b.priority - a.priority || b.g.date.localeCompare(a.g.date)).slice(0, 3)
    .sort((a, b) => a.g.date.localeCompare(b.g.date)).map(({ g, clincher }) => {
      const plays = g.box!.clutch!;
      const fourth = plays.filter((p) => p.period === "第四节");
      const overtime = plays.filter((p) => p.period !== "第四节");
      const close = fourth.filter((p) => p.close);
      const selected = [...(close.length ? close : fourth).slice(-2), ...overtime.slice(-1)];
      const call = selected.map((p) => {
        const { clock, swing } = describePlay(p, plays[plays.indexOf(p) - 1]);
        return `${p.period}${clock ? " " + clock : ""} · ${teamName(state, p.teamId)} ${p.name} ${p.action}，${p.homeScore}-${p.awayScore}${swing ? "，" + swing + "！" : ""}`;
      });
      const stage = g.gameNo === 7 ? " 抢七" : clincher ? " 系列赛收官" : "";
      return `${rounds[g.round ?? ""] ?? "季后赛"} G${g.gameNo}${stage} · ${teamName(state, g.homeTeamId)} ${g.homeScore}-${g.awayScore} ${teamName(state, g.awayTeamId)}\n${call.join("\n")}`;
    });
}
