import { renderBracket } from "./bracket";
import { renderClutch } from "./clutch";
import { renderDecision } from "./decision";
import { renderDynasty } from "./dynasty";
import { renderFreeAgency, renderHonor, renderRotation } from "./front-office";
import { renderLottery } from "./lottery";
import { renderPlayer } from "./player";
import { renderTeam } from "./team";
import { renderTrade } from "./trade";
import type { BroadcastCard } from "./types";

export type { BroadcastCard } from "./types";

function draw(card: BroadcastCard) {
  switch (card.kind) {
    case "free_agency": return renderFreeAgency(card);
    case "rotation_chemistry": return renderRotation(card);
    case "ring_of_honor": return renderHonor(card);
    case "team": return renderTeam(card);
    case "decision": return renderDecision(card);
    case "player": return renderPlayer(card);
    case "trade": return renderTrade(card);
    case "bracket": return renderBracket(card);
    case "clutch": return renderClutch(card);
    case "dynasty": return renderDynasty(card);
    case "lottery": return renderLottery(card);
  }
}

// Retain at most eight compressed frames for repeated menu navigation. Never
// cache canvas surfaces, hidden lottery results or a caller's mutable Buffer.
const frames = new Map<string, Buffer>();

export function renderCard(card: BroadcastCard): Buffer {
  if (card.kind === "lottery") {
    const { revealed } = card;
    if (!Number.isInteger(revealed) || revealed < 1 || revealed > 14) {
      throw new RangeError("乐透已揭晓签位数应为 1 到 14 的整数");
    }
    const order = card.order.filter(pick => pick.pickNumber >= 15 - revealed && pick.pickNumber <= 14);
    card = { ...card, order };
  }
  const key = JSON.stringify(card);
  const cached = frames.get(key);
  if (cached) return Buffer.from(cached);

  const png = draw(card);
  if (key.length <= 32768 && png.length <= 512 * 1024) {
    if (frames.size >= 8) frames.delete(frames.keys().next().value!);
    frames.set(key, Buffer.from(png));
  }
  return png;
}
