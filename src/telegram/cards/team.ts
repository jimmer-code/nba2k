import { Board, edge, gain, gold, ink, kit, line, lines, loss, margin, money, mood, muted, paper, slate, width } from "./draw";
import type { TeamCard } from "./types";

function gauge(board: Board, x: number, y: number, title: string, value: number) {
  const { ctx } = board;
  const color = mood(value);
  const end = Math.PI * (1 + Math.max(0, Math.min(100, value)) / 100);
  ctx.lineWidth = 18;
  for (const [angle, stroke] of [[2 * Math.PI, line], [end, color]] as const) {
    ctx.beginPath();
    ctx.arc(x, y, 89, Math.PI, angle);
    ctx.strokeStyle = stroke;
    ctx.stroke();
  }
  ctx.lineWidth = 3;
  ctx.strokeStyle = ink;
  for (let i = 1; i < 10; i++) {
    const angle = Math.PI * (1 + i / 10);
    ctx.beginPath();
    ctx.moveTo(x + 79 * Math.cos(angle), y + 79 * Math.sin(angle));
    ctx.lineTo(x + 99 * Math.cos(angle), y + 99 * Math.sin(angle));
    ctx.stroke();
  }
  board.text(Math.round(value), x, y - 25, 66, paper, 105, "center", "display");
  board.text(title, x + 128, y - 44, 39, muted, 222);
}

function payroll(board: Board, card: TeamCard, y: number) {
  const { salary, cap, firstApron, secondApron } = card;
  const limits = [["工资帽", cap], ["第一土豪线", firstApron], ["第二土豪线", secondApron]] as const;
  board.rect(0, y, width, 284, slate);
  board.text("总薪资", margin, y + 46, 39, paper, 302);
  board.text(money(salary), edge, y + 46, 62, paper, 548, "right", "display");
  limits.forEach(([label, limit], i) => {
    const middle = y + 114 + i * 63;
    const over = salary > limit;
    const color = over ? (i === 2 ? loss : gold) : gain;
    const progress = Math.max(0, Math.min(salary / Math.max(limit, 1), 1));
    board.text(label, margin, middle, 34, muted, 182);
    board.text(money(limit), 405, middle, 39, paper, 164, "right");
    board.rect(436, middle - 9, 328, 18, "#37465c");
    board.rect(436, middle - 9, 328 * progress, 18, color);
    board.rect(760, middle - 15, 4, 30, paper);
    board.text((over ? "超 " : "余 ") + money(Math.abs(salary - limit)), edge, middle, 36, color, 238, "right");
  });
}

export function renderTeam(card: TeamCard) {
  const { accent } = kit(card.team);
  const goal = lines(card.goal || "待定", 768, 37);
  const starters = card.starters.map(player => ({ ...player, rows: lines(player.name, 730, 40) }));
  const starterHeight = starters.reduce((total, player) => total + 25 + 46 * player.rows.length, 0);
  const gaugeY = 460 + 49 * goal.length;
  const rosterY = gaugeY + 448;
  const height = rosterY + (starters.length ? starterHeight + 116 : 8);
  const board = new Board(height, "球队战报", card.phase + "    " + card.date, accent);

  board.court(88, 242, card.team, 502);
  board.crest(card.team, 136, 208, 188);
  board.text(card.name, 250, 206, card.name.length >= 4 ? 51 : 73, paper, 176);
  board.text(card.wins, 617, 175, 149, paper, 144, "center", "display");
  board.text("胜", 709, 207, 39, accent, 46);
  board.text(card.losses, 855, 175, 149, paper, 144, "center", "display");
  board.text("负", 948, 207, 39, muted, 46);
  const games = card.wins + card.losses;
  const conference = card.conference === "EAST" ? "东部" : "西部";
  board.text(conference + (card.rank > 0 ? "第 " + card.rank + " 名" : "待排名"), 543, 277, 37, accent, 210);
  if (games) board.text("胜率 " + (100 * card.wins / games).toFixed(1) + "%", 992, 277, 37, muted, 217, "right");

  const form = card.form.slice(-10);
  board.rect(0, 330, width, 96, slate);
  board.text(form.length ? "近 " + form.length + " 场" : "近期战绩", margin, 378, 35, paper, 164);
  if (!form.length) board.text("尚未出赛", edge, 378, 34, muted, 380, "right");
  form.forEach((result, i) => {
    const x = 886 - (form.length - 1 - i) * 72;
    board.polygon(result === "W" ? gain : loss, x - 22, 352, x + 34, 352, x + 22, 404, x - 34, 404);
    board.text(result, x, 378, 46, ink, 40, "center", "display");
  });
  if (form.length) board.text("最新", edge, 378, 33, muted, 90, "right");

  board.text("老板目标", margin, 467, 35, accent, 170);
  goal.forEach((row, i) => board.text(row, 253, 467 + 49 * i, 37, paper, 774));
  board.rect(margin, gaugeY, width - 2 * margin, 2, line);
  gauge(board, 154, gaugeY + 130, "老板信任度", card.trust);
  board.rect(539, gaugeY + 35, 2, 94, line);
  gauge(board, 708, gaugeY + 130, "化学反应", card.chemistry);
  payroll(board, card, gaugeY + 164);

  if (starters.length) {
    board.text(starters.length === 5 ? "首发五虎" : "首发阵容", margin, rosterY + 47, 39, paper, 360);
    board.text("OVR", edge, rosterY + 47, 41, muted, 128, "right");
    let y = rosterY + 84;
    for (const player of starters) {
      const rowHeight = 25 + 46 * player.rows.length;
      board.rect(margin, y, width - 2 * margin, 2, line);
      board.text(player.position, margin, y + rowHeight / 2, 40, accent, 80, "left", "display");
      player.rows.forEach((row, i) => board.text(row, 164, y + 36 + 46 * i, 40, paper, 732));
      board.text(player.overall, edge, y + rowHeight / 2, 55, accent, 105, "right", "display");
      y += rowHeight;
    }
  }
  return board.png();
}
