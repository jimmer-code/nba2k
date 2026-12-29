import { Board, edge, gold, ink, kit, line, lines, margin, mood, muted, paper, slate, width } from "./draw";
import type { PlayerCard } from "./types";

export function renderPlayer(card: PlayerCard) {
  const { accent } = kit(card.team);
  const r = card.ratings;
  const name = lines(card.name, 605, 68, "display");
  const fieldHeight = 240 + 87 * Math.max(name.length - 1, 0);
  const contract = lines(card.contract || "暂无合同", 805, 37);
  const tags: string[] = [];
  for (const tag of card.tags) {
    const previous = tags.at(-1);
    const next = previous ? previous + "   /   " + tag : tag;
    if (previous && lines(next, 820, 37).length === 1) {
      tags[tags.length - 1] = next;
    } else {
      tags.push(...lines(tag, 820, 37));
    }
  }
  const traits = lines(card.personality || "待观察", 495, 37);
  const productionY = 88 + fieldHeight + 45 + 46 * contract.length;
  const statsY = productionY + (card.production?.values ? 193 : card.production ? 76 : 0);
  const footY = statsY + (r.potential == null ? 504 : 579);
  const traitsHeight = Math.max(1, traits.length) * 46 + 55;
  const height = footY + traitsHeight + (tags.length ? 46 * tags.length + 46 : 0) + 8;
  const board = new Board(height, "球探报告", card.team + "    " + card.position + "    " + card.age + " 岁", accent);

  board.court(88, fieldHeight, card.team, 750);
  const firstLine = 88 + fieldHeight / 2 - 38 - (name.length - 1) * 43.5;
  name.forEach((row, i) => board.text(row, margin, firstLine + i * 87, 79, paper, 605, "left", "display"));
  const statusY = 88 + fieldHeight - 55;
  const injured = /伤|缺阵|INJURED/i.test(card.status);
  board.text(card.status, margin, statusY, 39, injured ? "#ffb9b9" : paper, 590);
  const centerY = 88 + fieldHeight / 2;
  board.text(r.overall, 866, centerY - 15, 187, accent, 245, "center", "display");
  board.text("OVR", 866, centerY + 80, 45, paper, 140, "center");

  board.rect(0, 88 + fieldHeight, width, productionY - 88 - fieldHeight, slate);
  board.text("合同", margin, 134 + fieldHeight, 36, muted, 118);
  contract.forEach((row, i) => board.text(row, 206, 134 + fieldHeight + i * 46, 37, paper, 820));

  const stats = card.production;
  if (stats) {
    board.text("场均数据", margin, productionY + 39, 34, paper, 310);
    board.text(stats.label, edge, productionY + 39, 32, muted, 590, "right");
    const labels = ["得分", "篮板", "助攻", "投篮", "三分"];
    stats.values?.forEach((value, i) => {
      const x = margin + (i + 0.5) * (edge - margin) / 5;
      if (i) board.rect(Math.round(x - 99), productionY + 78, 2, 93, line);
      board.text(value, x, productionY + 104, 55, accent, 181, "center", "display");
      board.text(labels[i], x, productionY + 157, 30, muted, 140, "center");
    });
    board.rect(margin, statsY, edge - margin, 2, line);
  }
  const range = r.potentialLow != null && r.potentialHigh != null
    ? "   ( " + r.potentialLow + " – " + r.potentialHigh + " )" : "";
  board.text("能力评估", margin, statsY + 56, 41, paper, 320);
  const ceiling = r.potential == null ? card.stage : "POT   " + r.potential + range;
  if (ceiling) board.text(ceiling, edge, statsY + 56, 43, gold, 600, "right");
  board.rect(margin, statsY + 98, edge - margin, 2, line);

  const skills = [
    ["进攻", Math.round((r.inside + r.finishing + r.shooting) / 3)],
    ["三分", r.threePoint],
    ["组织", r.playmaking],
    ["防守", Math.round((r.perimeterD + r.interiorD) / 2)],
    ["篮板", r.rebounding],
    ["潜力", r.potential],
  ] as const;
  skills.forEach(([label, rating], index) => {
    if (rating == null) return;
    const mid = statsY + 149 + index * 75;
    const color = label === "潜力" ? gold : accent;
    board.text(label, margin, mid, 38, paper, 128);
    board.rect(201, mid - 13, 676, 26, line);
    board.rect(201, mid - 13, 676 * Math.max(0, Math.min(rating / 100, 1)), 26, color);
    for (let i = 1; i < 10; i++) board.rect(Math.round(201 + 67.6 * i), mid - 13, 4, 26, ink);
    board.text(rating, edge, mid, 56, color, 116, "right", "display");
  });

  board.rect(0, footY, width, height - footY - 8, slate);
  board.text("性格", margin, footY + 50, 35, muted, 102);
  traits.forEach((row, i) => board.text(row, 186, footY + 50 + 46 * i, 37, paper, 500));
  board.text("情绪", 774, footY + 50, 35, muted, 102);
  if (card.morale == null) board.text("待评", edge, footY + 50, 35, muted, 132, "right");
  else board.text(card.morale, edge, footY + 50, 57, mood(card.morale), 132, "right", "display");
  if (tags.length) {
    const y = footY + traitsHeight;
    board.rect(margin, y, edge - margin, 2, line);
    board.text("标签", margin, y + 46, 35, muted, 102);
    tags.forEach((row, i) => board.text(row, 186, y + 46 + i * 46, 37, paper, 837));
  }
  return board.png();
}
