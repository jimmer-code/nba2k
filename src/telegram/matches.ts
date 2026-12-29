import { and, desc, eq, lte, or } from "drizzle-orm";
import { getDb } from "../db";
import { games, type GameRow } from "../db/schema";
import { describePlay, rounds } from "../domain/gmSeason";
import type { BoxPlayerLine, BoxScoreJson } from "../domain/types";
import type { ClutchCard } from "./cards/types";
import type { TelegramSnapshot } from "./game";
import { shortId } from "./players";

function seriesScore(game: GameRow) {
  if (!game.seriesId || !game.gameNo) return "";
  const rows = getDb().select({
    home: games.homeTeamId, away: games.awayTeamId, a: games.homeScore, b: games.awayScore,
  }).from(games).where(and(
    eq(games.saveId, game.saveId), eq(games.season, game.season), eq(games.seriesId, game.seriesId),
    eq(games.status, "FINAL"), lte(games.gameNo, game.gameNo),
  )).all();
  const wins = rows.filter((row) => (row.a! > row.b! ? row.home : row.away) === game.homeTeamId).length;
  return `${shortId(game.homeTeamId)}   ${wins} – ${rows.length - wins}   ${shortId(game.awayTeamId)}`;
}

function side(team: string, score: number, players: BoxPlayerLine[]) {
  const leaders = (["pts", "reb", "ast"] as const).map((stat) => {
    const best = players.reduce((a, b) => b[stat] > a[stat] ? b : a);
    return { name: best.name, value: best[stat] };
  });
  return { team: shortId(team), score, leaders };
}

function finalPlays(plays: NonNullable<BoxScoreJson["clutch"]>) {
  const fourth = plays.filter((p) => p.period === "第四节");
  const overtime = plays.slice(fourth.length).slice(-3);
  const selected = [...fourth.slice(-(5 - overtime.length)), ...overtime];
  return selected.map((p) => {
    const { clock, swing } = describePlay(p, plays[plays.indexOf(p) - 1]);
    const period = p.period === "第四节" ? "Q4" : "OT" + (p.period.match(/\d+/)?.[0] ?? "");
    return {
      clock: `${period} ${clock}`, team: p.teamId, name: p.name, action: p.action,
      score: `${p.homeScore}–${p.awayScore}`, swing,
    };
  });
}

export function matchReport(s: TelegramSnapshot, gameId?: string) {
  const team = `${s.saveId}:${s.team.abbr}`;
  const game = getDb().select().from(games).where(and(
    eq(games.saveId, s.saveId), eq(games.status, "FINAL"),
    gameId ? eq(games.id, `${s.saveId}:${gameId}`) : or(eq(games.homeTeamId, team), eq(games.awayTeamId, team)),
  )).orderBy(desc(games.date)).limit(1).get();
  const box = game?.box;
  if (!game || !box?.home.length || !box.away.length || game.homeScore == null || game.awayScore == null) return;
  const stage = game.round ? `${rounds[game.round] ?? "季后赛"} G${game.gameNo}${game.gameNo === 7 ? " · 抢七" : ""}` : "常规赛";
  const card: ClutchCard = {
    kind: "clutch", date: game.date, stage, series: seriesScore(game),
    home: side(game.homeTeamId, game.homeScore, box.home),
    away: side(game.awayTeamId, game.awayScore, box.away),
    plays: finalPlays(box.clutch ?? []),
  };
  const head = `${game.date} · ${stage}\n${card.home.team} ${game.homeScore}–${game.awayScore} ${card.away.team}`;
  const title = card.series ? head + "\n系列赛 " + card.series : head;
  const summaries = [card.home, card.away].map(({ team, leaders }) =>
    `${team} · ` + leaders.map((p, i) => `${p.name} ${p.value}${["分", "篮板", "助攻"][i]}`).join(" / "));
  const events = card.plays.map((p) => `${p.clock} · ${p.name} ${p.action} ${p.score} ${p.swing}`.trim());
  const teamLines = (abbr: string, players: BoxPlayerLine[]) => [
    `${abbr}  分 / 篮板 / 助攻 · 投篮 · 三分`,
    ...players.map((p) => `${p.name}  ${p.pts}/${p.reb}/${p.ast} · ${p.fgm}/${p.fga} · ${p.tpm}/${p.tpa}`),
  ].join("\n");
  return {
    card, title, recap: [title, ...summaries, ...events].join("\n"),
    box: [title, teamLines(card.home.team, box.home), teamLines(card.away.team, box.away)].join("\n\n"),
  };
}
