import type { SeriesState } from "../../domain/sim/season";
import type { Conference } from "../../domain/types";
import { abbr, Board, edge, gold, ink, margin, muted, paper, slate, width } from "./draw";
import type { BracketCard } from "./types";

function pair(series: SeriesState | undefined, top?: string | null, bottom?: string | null) {
  if (!series) return [{ id: top, score: null }, { id: bottom, score: null }];
  const rows = [{ id: series.aTeamId, score: series.winsA }, { id: series.bTeamId, score: series.winsB }];
  // Home-court order can differ from the two feeding branches.
  return series.bTeamId === top || series.aTeamId === bottom ? rows.reverse() : rows;
}

function conferenceTree(board: Board, card: BracketCard, conf: Conference, start: number) {
  const series = card.series.filter(s => s.conference === conf);
  const color = conf === "EAST" ? "#74bdff" : "#ff8d78";
  const centers = [179, 525, 871];
  const columnNames = [conf === "EAST" ? "东部首轮" : "西部首轮", "分区半决赛", "分区决赛"];
  const rounds = ["R1", "CONF_SEMI", "CONF_FINAL"] as const;
  let previous: (SeriesState | undefined)[] = [];
  for (const [column, round] of rounds.entries()) {
    const center = centers[column];
    const spacing = 138 * 2 ** column;
    const candidates = series.filter(s => s.round === round);
    if (round === "R1") candidates.sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
    const current: (SeriesState | undefined)[] = [];
    board.text(columnNames[column], center, start - 99, 35, color, 251, "center");
    for (let slot = 0; slot < 4 / 2 ** column; slot++) {
      const top = previous[slot * 2]?.winnerId;
      const bottom = previous[slot * 2 + 1]?.winnerId;
      const game = top || bottom
        ? candidates.find(s => [s.aTeamId, s.bTeamId].some(id => id === top || id === bottom))
        : candidates[slot];
      current.push(game);
      const middle = start + spacing * (slot + 0.5) - 69;
      if (column) {
        const rise = spacing / 4;
        const left = centers[column - 1] + 131;
        const joint = (centers[column - 1] + center) / 2;
        board.rect(left, middle - rise - 2, joint + 2 - left, 4, color);
        board.rect(left, middle + rise - 2, joint + 2 - left, 4, color);
        board.rect(joint - 2, middle - rise, 4, rise * 2, color);
        board.rect(joint - 2, middle - 2, center - 131 - joint + 2, 4, color);
      }
      pair(game, top, bottom).forEach(({ id, score }, row) => {
        const team = id && abbr(id);
        const won = id && game?.winnerId === id;
        const ours = team === card.team;
        const y = middle + (row ? 30 : -30);
        board.rect(center - 131, y - 29, 262, 58, won ? color : slate);
        if (ours) board.polygon(won ? ink : gold, center - 116, y - 10, center - 100, y, center - 116, y + 10);
        const foreground = won ? ink : team ? paper : muted;
        board.text(team || "待定", center - 85, y, team ? 46 : 32, foreground, 132);
        if (score != null) board.text(score, center + 100, y, 49, foreground, 50, "right", "display");
      });
    }
    previous = current;
  }

  const y = start + 207;
  const right = centers[2] + 131;
  board.rect(right, y - 2, edge - right, 4, color);
  const target = conf === "EAST" ? 724 : 914;
  board.rect(edge - 4, Math.min(y, target), 4, Math.abs(target - y), color);
  return previous[0]?.winnerId;
}

export function renderBracket(card: BracketCard) {
  const board = new Board(1560, "季后赛对阵", card.season + "    " + card.team, gold);
  const east = conferenceTree(board, card, "EAST", 232);
  const west = conferenceTree(board, card, "WEST", 1060);
  const finals = card.series.find(s => s.round === "FINALS");
  const champion = finals?.winnerId;
  board.rect(0, 724, width, 190, "#282318");
  board.rect(0, 724, width, 4, gold);
  board.rect(0, 910, width, 4, gold);
  board.text(champion ? "总冠军   " + abbr(champion) : "总决赛", 540, 767, 38, gold, 490, "center");
  const teams = pair(finals, east, west);
  teams.forEach(({ id, score }, i) => {
    const team = id && abbr(id);
    const left = i === 0;
    board.text(left ? "东部" : "西部", left ? margin : edge, 848, 34, muted, 90, left ? "left" : "right");
    board.text(team || "待定", left ? 267 : 813, 848, team ? 86 : 45,
      champion && champion === id ? gold : paper, 185, "center", "display");
    if (score != null) board.text(score, left ? 449 : 631, 848, 96, paper, 80, "center", "display");
  });
  board.text(finals ? "–" : "VS", 540, 848, 50, gold, 86, "center", "display");
  return board.png();
}
