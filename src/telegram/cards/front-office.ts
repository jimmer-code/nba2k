import { Board, edge, gain, gold, ink, kit, line, loss, margin, money, mood, muted, paper, slate, width } from "./draw";
import type { FreeAgencyCard, HonorCard, RotationCard } from "./types";

export function renderFreeAgency(card: FreeAgencyCard) {
  const { accent } = kit(card.team);
  const n = card.targets.length;
  const board = new Board(680 + (n ? 88 + n * 116 : 0), "自由市场", card.team + "    " + card.date, accent);
  board.court(88, 216, card.team, 540);
  board.text("总薪资", margin, 146, 37, paper, 250);
  board.text(money(card.salary), margin, 230, 98, paper, 390, "left", "display");
  const space = card.cap - card.salary;
  board.text(space >= 0 ? "薪资空间" : "超出工资帽", edge, 146, 37, muted, 360, "right");
  board.text(money(Math.abs(space)), edge, 230, 98, space >= 0 ? gain : gold, 424, "right", "display");
  const limits = [["工资帽", card.cap], ["奢侈税线", card.tax], ["第一土豪线", card.firstApron], ["第二土豪线", card.secondApron]] as const;
  const scale = 349 / Math.max(card.salary, card.secondApron);
  limits.forEach(([label, value], i) => {
    const y = 352 + i * 66;
    const delta = value - card.salary;
    const color = delta >= 0 ? gain : i < 2 ? gold : loss;
    board.text(label, margin, y, 35, muted, 184);
    board.text(money(value), 412, y, 40, paper, 166, "right");
    board.rect(449, y - 10, 349, 20, line);
    board.rect(449, y - 10, card.salary * scale, 20, color);
    board.rect(447 + value * scale, y - 18, 5, 36, paper);
    board.text((delta >= 0 ? "余 " : "超 ") + money(Math.abs(delta)), edge, y, 36, color, 211, "right");
  });
  board.rect(0, 598, width, 74, slate);
  card.exceptions.forEach((item, i) => {
    const last = i === card.exceptions.length - 1;
    board.text(item, last ? edge : i === 0 ? margin : 540, 635, 34, paper, 311, last ? "right" : i === 0 ? "left" : "center");
  });
  if (n) {
    board.text("重点自由球员", margin, 719, 38, accent, 480);
    board.text("年薪", edge, 719, 34, muted, 145, "right");
  }
  card.targets.forEach((p, i) => {
    const y = 763 + i * 116;
    board.rect(margin, y, edge - margin, 2, line);
    board.text(p.overall, margin, y + 57, 70, accent, 93, "left", "display");
    board.text(p.name, 167, y + 34, 41, paper, 605);
    board.text(p.position + "   /   " + p.status, 167, y + 82, 32, p.leading == null ? muted : p.leading ? gain : gold, 625);
    board.text(money(p.price), edge, y + 57, 54, paper, 223, "right", "display");
  });
  return board.png();
}

export function renderRotation(card: RotationCard) {
  const { accent } = kit(card.team);
  const board = new Board(637 + 84 * card.rotation.length, "轮换与体系", card.team + "    " + card.date, accent);
  board.court(88, 222, card.team, 590);
  board.crest(card.team, 137, 199, 184);
  board.text("攻防体系", 253, 155, 34, paper, 235);
  board.text(card.scheme, 253, 228, 56, paper, 240);
  board.text(card.chemistry, 705, 192, 134, mood(card.chemistry), 195, "center", "display");
  board.text("化学反应", edge, 161, 38, paper, 191, "right");
  board.text("体系 " + (card.bonus > 0 ? "+" : "") + card.bonus, edge, 232, 36, muted, 180, "right");
  board.rect(0, 310, width, 78, slate);
  board.text("出场阵容", margin, 349, 36, paper, 330);
  board.text("负荷", 612, 349, 32, muted, 128, "center");
  board.text("体能", 817, 349, 32, muted, 130, "center");
  board.text("分钟", edge, 349, 32, muted, 106, "right");
  card.rotation.forEach((p, i) => {
    const y = 430 + i * 84;
    board.text(p.position, margin, y, 38, accent, 74, "left", "display");
    board.text(p.name, 141, y, 37, paper, 386);
    board.text(p.mode, 612, y, 32, p.mode === "常规" ? muted : gold, 133, "center");
    board.rect(716, y - 9, 124, 18, line);
    board.rect(716, y - 9, 1.24 * p.stamina, 18, mood(p.stamina));
    board.text(p.stamina + "%", 931, y, 32, paper, 79, "right");
    board.text(p.minutes, edge, y, 51, paper, 76, "right", "display");
    board.rect(margin, y + 41, edge - margin, 2, line);
  });
  const y = 388 + card.rotation.length * 84;
  const total = card.payroll.reduce((sum, p) => sum + p.amount, 0);
  board.rect(0, y, width, 241, slate);
  board.text("薪资结构", margin, y + 49, 37, paper, 260);
  board.text(money(total), edge, y + 49, 53, paper, 384, "right", "display");
  const colors = [accent, gain, gold];
  let x = margin;
  card.payroll.forEach((p, i) => {
    const w = total ? (edge - margin) * p.amount / total : 0;
    board.rect(x, y + 94, Math.max(0, w - (i + 1 < card.payroll.length ? 3 : 0)), 27, colors[i]);
    x += w;
    const center = margin + (edge - margin) * (i + 0.5) / card.payroll.length;
    board.text(p.name, center, y + 156, 31, colors[i], 270, "center");
    board.text(money(p.amount), center, y + 204, 40, paper, 300, "center");
  });
  return board.png();
}

function jersey(board: Board, team: string, x: number, y: number, number: number) {
  const { ctx } = board;
  const { field, accent } = kit(team);
  ctx.save();
  ctx.translate(x, y);
  for (const [scale, color] of [[1, accent], [0.925, field]] as const) {
    ctx.save();
    ctx.scale(scale, scale);
    ctx.beginPath();
    ctx.moveTo(-86, -98);
    ctx.lineTo(-40, -112);
    ctx.bezierCurveTo(-38, -54, 38, -54, 40, -112);
    ctx.lineTo(86, -98);
    ctx.quadraticCurveTo(74, -43, 112, -12);
    ctx.lineTo(103, 111);
    ctx.lineTo(-103, 111);
    ctx.lineTo(-112, -12);
    ctx.quadraticCurveTo(-74, -43, -86, -98);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.restore();
  }
  board.text(team, 0, -33, 35, paper, 124, "center");
  board.text(number, 0, 38, 108, paper, 160, "center", "display");
  ctx.restore();
}

export function renderHonor(card: HonorCard) {
  const { accent } = kit(card.team);
  const banners = Math.ceil(card.titles.length / 5);
  const top = 365 + banners * 214;
  const rows = Math.ceil(card.legends.length / 3);
  const board = new Board(top + rows * 390 + 36, "名宿殿堂", card.team + "    队史荣誉", gold);
  board.court(88, 240, card.team, 621);
  board.crest(card.team, 147, 208, 194);
  board.text(card.name, 261, 209, 68, paper, 256);
  board.text(card.titles.length, 736, 202, 142, gold, 196, "center", "display");
  board.text("总冠军", edge, 209, 47, paper, 162, "right");
  card.titles.forEach((year, i) => {
    const count = Math.min(5, card.titles.length - Math.floor(i / 5) * 5);
    const x = 540 + (i % 5 - (count - 1) / 2) * 198;
    const y = 354 + Math.floor(i / 5) * 214;
    for (const offset of [-67, 67]) board.rect(x + offset - 2, y - 26, 4, 26, line);
    board.rect(x - 85, y, 170, 6, gold);
    board.polygon(gold, x - 82, y + 13, x + 82, y + 13, x + 82, y + 151, x, y + 183, x - 82, y + 151);
    board.text(card.team, x, y + 54, 39, ink, 129, "center");
    board.text(year, x, y + 112, 63, ink, 132, "center", "display");
  });
  card.legends.forEach((p, i) => {
    const count = Math.min(3, card.legends.length - Math.floor(i / 3) * 3);
    const x = 540 + (i % 3 - (count - 1) / 2) * 331;
    const y = top + Math.floor(i / 3) * 390;
    if (i % 3 === 0) board.rect(margin, y, edge - margin, 3, line);
    if (p.retired) {
      for (const offset of [-65, 65]) board.rect(x + offset - 2, y, 4, 55, line);
      jersey(board, card.team, x, y + 148, p.number);
    } else board.crest(card.team, x, y + 149, 200);
    board.text(p.name, x, y + 307, 37, paper, count === 1 ? 800 : 301, "center");
    board.text(p.season + " · " + p.reason, x, y + 352, 29, accent, 307, "center");
  });
  return board.png();
}
