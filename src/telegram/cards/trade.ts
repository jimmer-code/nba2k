import { Board, edge, gain, gold, ink, kit, line, lines, loss, margin, money, muted, paper, slate, width } from "./draw";
import type { TradeCard } from "./types";

function assets(side: TradeCard["left"]) {
  return side.assets.map(asset => {
    const name = typeof asset === "string" ? asset : asset.name;
    const rows = lines(name, 444, 36);
    const title = rows.length > 1 && lines(name, 444, 32).length === 1 ? [name] : rows;
    const detail = typeof asset === "string" ? "" : asset.detail;
    return { title, detail, height: title.length * 46 + (detail ? 47 : 0) };
  });
}

export function renderTrade(card: TradeCard) {
  const sides = [card.left, card.right];
  const lists = sides.map(assets);
  const count = Math.max(lists[0].length, lists[1].length, 1);
  const rows = Array.from({ length: count }, (_, i) =>
    30 + Math.max(lists[0][i]?.height ?? 0, lists[1][i]?.height ?? 0, 46));
  const salaryY = 293 + rows.reduce((sum, height) => sum + height, 0);
  const risk = lines(card.risk, 974, 37);
  const feedback = lines(card.feedback, 974, 37);
  const riskY = salaryY + 348;
  const feedbackY = riskY + (risk.length ? 104 + 50 * risk.length : 0);
  const height = feedbackY + (feedback.length ? 104 + 50 * feedback.length : 0) + 8;
  const status = card.legal ? gain : loss;
  const board = new Board(height, "交易预演", card.matched ? "薪资已配平" : "薪资未配平", status, card.matched ? gain : loss);

  board.rect(0, 88, width, 180, kit(card.right.team).field);
  board.polygon(kit(card.left.team).field, 0, 88, 566, 88, 514, 268, 0, 268);
  board.polygon(ink, 498, 88, 633, 88, 581, 268, 446, 268);
  board.polygon(paper, 506, 154, 559, 154, 559, 140, 586, 163, 559, 185, 559, 171, 501, 171);
  board.polygon(paper, 574, 202, 521, 202, 521, 216, 494, 193, 521, 171, 521, 185, 579, 185);
  board.rect(539, 268, 2, salaryY - 268, line);
  board.rect(0, salaryY, width, 248, slate);

  sides.forEach((side, column) => {
    const left = column === 0;
    const center = left ? 268 : 812;
    const accent = kit(side.team).accent;
    board.crest(side.team, left ? 150 : 930, 178, 170);
    board.text("送出", left ? 334 : 746, 177, 49, paper, 154, "center");
    let y = 280;
    rows.forEach((height, i) => {
      if (i) board.rect(center - 222, y, 444, 2, line);
      const entry = lists[column][i];
      if (!i && !entry) board.text("无", center, y + height / 2, 35, muted, 444, "center");
      if (entry) {
        const top = y + (height - entry.height) / 2;
        entry.title.forEach((row, n) => board.text(row, center, top + 23 + 46 * n, 36, paper, 444, "center"));
        if (entry.detail) board.text(entry.detail, center, top + entry.height - 22, 31, accent, 452, "center");
      }
      y += height;
    });

    board.text(money(side.outgoing), center, salaryY + 46, 47, paper, 342, "center");
    board.text(money(side.incoming), center, salaryY + 115, 47, paper, 342, "center");
    const delta = (side.powerDelta > 0 ? "+" : "") + side.powerDelta.toFixed(2);
    const color = side.powerDelta > 0 ? gain : side.powerDelta < 0 ? loss : muted;
    board.text(delta, center, salaryY + 199, 71, color, 280, "center", "display");
    board.rect(column * 540, 267, 540, 5, accent);
  });
  board.text("送出薪资", 540, salaryY + 46, 34, muted, 175, "center");
  board.text("接收薪资", 540, salaryY + 115, 34, muted, 175, "center");
  board.rect(margin, salaryY + 154, edge - margin, 2, line);
  board.text("前八人平均 OVR", 540, salaryY + 199, 33, muted, 246, "center");
  board.text("规则校验", margin, salaryY + 297, 38, paper, 230);
  board.text(card.legal ? "通过" : "未通过", edge, salaryY + 297, 42, status, 310, "right");

  if (risk.length) {
    board.rect(0, riskY, width, feedbackY - riskY, "#2a211a");
    board.text("薪资与风险", margin, riskY + 43, 36, gold, 420);
    risk.forEach((row, i) => board.text(row, margin, riskY + 99 + 50 * i, 37, paper, 984));
  }
  if (feedback.length) {
    board.text("对方经理评估", margin, feedbackY + 43, 36, muted, 420);
    feedback.forEach((row, i) => board.text(row, margin, feedbackY + 99 + 50 * i, 37, paper, 984));
  }
  return board.png();
}
