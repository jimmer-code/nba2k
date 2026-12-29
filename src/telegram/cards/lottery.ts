import { abbr, Board, edge, gold, ink, kit, line, margin, muted, paper, slate } from "./draw";
import type { LotteryCard } from "./types";

function source(pick: LotteryCard["order"][number]) {
  const original = pick.originalTeamId && abbr(pick.originalTeamId);
  return original && original !== abbr(pick.holderTeamId) ? "来自 " + original : "";
}

export function renderLottery(card: LotteryCard) {
  const first = 15 - card.revealed;
  const current = card.order.find(pick => pick.pickNumber === first);
  const team = current && abbr(current.holderTeamId);
  const board = new Board(1254, card.year + " 乐透抽签", "已揭晓   " + card.revealed + " / 14", gold);
  board.court(88, 292, team || "", 431);
  const { ctx } = board;
  ctx.beginPath();
  ctx.arc(193, 234, 111, 0, Math.PI * 2);
  ctx.fillStyle = gold;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(193, 234, 98, 0, Math.PI * 2);
  ctx.strokeStyle = ink;
  ctx.lineWidth = 4;
  ctx.stroke();
  board.text(first, 193, 234, 153, ink, 148, "center", "display");
  board.text(first === 1 ? "状元签" : "第 " + first + " 顺位", 473, 155, 43, gold, 330);
  board.text(team || "待揭晓", 473, 256, 125, paper, 322, "left", "display");
  if (current && team) {
    board.crest(team, 909, 234, 198);
    board.text(source(current), 473, 344, 35, muted, 337);
  }

  board.text("首轮签归属", margin, 437, 39, paper, 420);
  board.text("我的球队    " + card.team, edge, 437, 34, kit(card.team).accent, 470, "right");
  for (let number = 1; number <= 14; number++) {
    const pick = card.order.find(item => item.pickNumber === number);
    const holder = pick && abbr(pick.holderTeamId);
    const x = number <= 7 ? margin : 560;
    const y = 534 + ((number - 1) % 7) * 102;
    const fresh = number === first;
    const ours = holder === card.team;
    const color = fresh ? ink : ours ? kit(card.team).accent : paper;
    board.rect(x, y - 45, 472, 90, fresh ? gold : slate);
    board.text(String(number).padStart(2, "0"), x + 57, y, 49, fresh ? ink : muted, 82, "center", "display");
    board.rect(x + 112, y - 27, 3, 54, fresh ? "#a57925" : line);
    if (pick && holder) {
      board.text(holder, x + 141, y, 55, color, 137);
      board.text(source(pick), x + 449, y, 31, fresh ? ink : muted, 158, "right");
      if (ours) board.polygon(color, x + 472, y - 45, x + 472, y - 18, x + 445, y - 45);
    } else {
      board.text("待揭晓", x + 141, y, 33, muted, 220);
    }
  }
  return board.png();
}
