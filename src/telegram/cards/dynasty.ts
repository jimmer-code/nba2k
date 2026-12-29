import { Board, edge, gold, ink, kit, line, margin, muted, paper, slate, width } from "./draw";
import type { DynastyCard } from "./types";

function banners(board: Board, team: string, years: number[], top: number) {
  board.text(team, margin, top + 47, 48, kit(team).accent, 125, "left", "display");
  if (!years.length) {
    board.text("等待首冠", 222, top + 47, 34, muted, 600);
    return;
  }
  years.forEach((year, i) => {
    const x = 220 + (i % 6) * 137;
    const y = top + Math.floor(i / 6) * 118;
    board.polygon(gold, x, y, x + 122, y, x + 122, y + 78, x + 61, y + 101, x, y + 78);
    board.rect(x, y + 6, 122, 4, ink);
    board.text(year, x + 61, y + 48, 43, ink, 110, "center", "display");
  });
}

export function renderDynasty(card: DynastyCard) {
  const champ = card.championTeam;
  const field = champ ?? card.team;
  const wall = champ && champ !== card.team
    ? [{ team: champ, years: card.championTitles }, { team: card.team, years: card.titles }]
    : [{ team: card.team, years: card.titles }];
  const wallY = 823 + card.allNba.length * 68;
  const bandHeight = (years: number[]) => Math.max(1, Math.ceil(years.length / 6)) * 118;
  const height = wallY + 115 + wall.reduce((sum, row) => sum + bandHeight(row.years), 0) + 26;
  const board = new Board(height, "王朝殿堂", `${card.season - 1}–${String(card.season).slice(-2)}    赛季颁奖`, gold);
  board.court(88, 296, field, 775);
  board.text("总冠军", margin, 160, 45, gold, 340);
  board.text(card.champion, margin, 269, 78, paper, 642);
  if (champ) {
    board.polygon(gold, 777, 88, 1032, 88, 1032, 322, 905, 370, 777, 322);
    board.polygon(ink, 785, 88, 1024, 88, 1024, 316, 905, 360, 785, 316);
    board.crest(champ, 905, 191, 168);
    board.text(card.season, 905, 298, 53, gold, 184, "center", "display");
  }
  const awards = [
    ["FMVP", "总决赛最佳", card.fmvp],
    ["MVP", "最有价值球员", card.mvp],
    ["DPOY", "最佳防守球员", card.dpoy],
    ["ROY", "最佳新秀", card.roy],
  ];
  board.rect(0, 384, width, 92, "#2b2314");
  awards.forEach(([abbr, award, name], i) => {
    const y = 430 + 87 * i;
    if (i > 1) board.rect(margin, y - 44, edge - margin, 2, line);
    board.text(abbr, margin, y, 47, gold, 139, "left", "display");
    board.text(award, 212, y, 31, muted, 199);
    board.text(name, edge, y, 43, paper, 594, "right");
  });
  board.rect(0, 743, width, 80, slate);
  board.text("最佳一阵", margin, 783, 36, gold, 280);
  if (!card.allNba.length) board.text("本季未记录", edge, 783, 32, muted, 480, "right");
  card.allNba.forEach((name, i) => {
    const y = 857 + i * 68;
    if (i) board.rect(margin, y - 34, edge - margin, 2, line);
    board.text(name, margin, y, 39, paper, 978);
  });
  board.rect(0, wallY, width, 80, slate);
  board.text("队史冠军旗帜", margin, wallY + 40, 37, gold, 400);
  board.text(`本存档 · 截至 ${card.season} 年`, edge, wallY + 40, 31, muted, 500, "right");
  let top = wallY + 109;
  for (const row of wall) {
    banners(board, row.team, row.years, top);
    top += bandHeight(row.years);
  }
  return board.png();
}
