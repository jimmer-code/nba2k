import { Board, edge, gold, ink, kit, line, margin, muted, paper, slate, width } from "./draw";
import type { ClutchCard } from "./types";

export function renderClutch(card: ClutchCard) {
  const { home, away, plays } = card;
  const winner = home.score > away.score ? home : away;
  const accent = kit(winner.team).accent;
  const statsY = card.series ? 447 : 368;
  const rowHeight = 130;
  const timelineY = statsY + 80 + rowHeight * 3;
  const height = timelineY + (plays.length ? 96 + 103 * plays.length : 0) + 18;
  const board = new Board(height, plays.length ? "决胜时刻" : "全场战报", card.stage + "    " + card.date, accent);
  board.rect(0, 88, width, 260, kit(away.team).field);
  board.polygon(kit(home.team).field, 0, 88, 564, 88, 506, 348, 0, 348);
  board.polygon(ink, 540, 88, 586, 88, 528, 348, 482, 348);
  board.polygon(gold, 556, 88, 566, 88, 508, 348, 498, 348);

  const labels = ["得分", "篮板", "助攻"];
  [home, away].forEach((side, column) => {
    const left = column === 0;
    const color = kit(side.team).accent;
    const x = left ? 268 : 812;
    board.crest(side.team, left ? 140 : 940, 218, 163);
    const scoreX = left ? 354 : 726;
    board.text(side.score, scoreX, 228, 148, paper, 230, "center", "display");
    board.text((left ? "主场" : "客场") + (side === winner ? "  ·  胜" : ""), scoreX, 131, 31, side === winner ? gold : paper, 200, "center");
    board.rect(column * 540, 348, 540, 6, color);
    board.text(side.team, x, statsY + 42, 46, color, 220, "center", "display");
    side.leaders.forEach((leader, i) => {
      const y = statsY + 122 + rowHeight * i;
      board.text(leader.value, x, y, 56, color, 160, "center", "display");
      board.text(leader.name, x, y + 52, 34, paper, 429, "center");
    });
  });
  if (card.series) {
    board.rect(0, 354, width, 84, slate);
    board.text("系列赛", margin, 396, 34, muted, 200);
    board.text(card.series, 540, 396, 46, gold, 530, "center");
    board.text("终场", edge, 396, 34, paper, 140, "right");
  }
  board.text("数据王", 540, statsY + 42, 34, muted, 134, "center");
  labels.forEach((label, i) => {
    const y = statsY + 80 + rowHeight * i;
    board.rect(margin, y, edge - margin, 2, line);
    board.text(["PTS", "REB", "AST"][i], 540, y + 42, 34, muted, 100, "center");
    board.text(label, 540, y + 94, 28, muted, 92, "center");
  });
  if (plays.length) {
    board.rect(0, timelineY, width, 80, slate);
    board.text("关键回合", margin, timelineY + 40, 37, gold, 340);
    board.text(home.team + " – " + away.team, edge, timelineY + 40, 34, muted, 280, "right");
    plays.forEach((play, i) => {
      const y = timelineY + 143 + i * 103;
      const color = kit(play.team).accent;
      if (i) board.rect(margin, y - 51, edge - margin, 2, line);
      board.text(play.clock, margin, y, 36, muted, 151);
      board.text(play.team, 222, y, 38, color, 87);
      board.text(play.name, 334, y - 21, 35, paper, 473);
      board.text(play.action + (play.swing ? "  ·  " + play.swing : ""), 334, y + 23, 30, play.swing ? gold : muted, 465);
      board.text(play.score, edge, y, 50, play.swing ? gold : paper, 196, "right", "display");
    });
  }
  return board.png();
}
