import { Board, edge, gold, kit, lines, margin, mood, muted, paper, slate } from "./draw";
import type { DecisionCard } from "./types";

export function renderDecision(card: DecisionCard) {
  const { accent } = kit(card.team);
  const body = lines(card.body, 971, 43);
  const choices = card.choices.map(({ label, effect }) => ({
    label, details: effect.split("，").reduce<string[]>((rows, part) => {
      const last = rows.at(-1);
      const combined = last + "，" + part;
      if (last && lines(combined, 884, 35).length === 1) rows[rows.length - 1] = combined;
      else rows.push(...lines(part, 884, 35));
      return rows;
    }, []),
  }));
  const choiceTop = 412 + body.length * 60;
  const end = choiceTop + choices.reduce((sum, choice) => sum + 127 + choice.details.length * 51, 0);
  const board = new Board(end + 30, "总经理决策", card.date, gold);
  board.court(88, 244, card.team, 770);
  board.crest(card.team, 885, 210, 180);
  board.text(card.title, margin, 175, 68, paper, 606);
  board.text("老板信任", margin, 270, 33, muted, 148);
  board.text(card.trust, 214, 270, 52, mood(card.trust), 88, "left", "display");
  board.text("化学反应", 352, 270, 33, muted, 148);
  board.text(card.chemistry, 518, 270, 52, mood(card.chemistry), 88, "left", "display");
  body.forEach((row, i) => board.text(row, margin, 401 + i * 60, 43, paper, 984));

  let y = choiceTop;
  for (const { label, details } of choices) {
    board.rect(margin, y, edge - margin, 108 + details.length * 51, slate);
    board.rect(margin, y, 7, 108 + details.length * 51, accent);
    board.text(label, 91, y + 49, 44, accent, 892);
    details.forEach((row, i) => board.text(row, 91, y + 111 + i * 51, 35, paper, 900));
    y += 127 + details.length * 51;
  }
  return board.png();
}
