import type { TradeParty } from "./types";
import type { TradePick } from "./trade";

interface Slot {
  round: number;
  holderTeamId: string;
  originalTeamId?: string;
}

export interface DraftPackage {
  id: string;
  clock: number;
  partner: string;
  direction: "up" | "down";
  give: string;
  receive: string;
  parties: TradeParty[];
}

// The on-clock pick can only move down. A second package can move a later
// pick up, or buy another live pick using future capital.
export function draftPackages(order: Slot[], picks: TradePick[], year: number, user: string, clock: number) {
  const live = order.flatMap((slot, index) => {
    if (index + 1 < clock) return [];
    const pick = picks.find(p => p.year === year && p.status === "OWNED" && p.round === slot.round
      && p.originalTeamId === (slot.originalTeamId ?? slot.holderTeamId) && p.holderTeamId === slot.holderTeamId);
    return pick ? [{ ...pick, rank: index + 1 }] : [];
  });
  const future = picks.filter(p => p.status === "OWNED" && p.year > year && p.year <= year + 7)
    .sort((a, b) => a.year - b.year || a.id.localeCompare(b.id));
  const extra = (team: string, round: number) => future.find(p => p.holderTeamId === team && p.round === round);
  const label = (p: TradePick & { rank?: number }) => p.rank ? "#" + p.rank
    : p.year + " " + p.originalTeamId + (p.round === 1 ? " 首轮" : " 次轮")
      + (p.protection?.type === "LOTTERY_TOP_X" ? " 前" + p.protection.x + "保护" : "");
  const packages: DraftPackage[] = [];
  function quote(partner: string, direction: DraftPackage["direction"], out: TradePick[], incoming: TradePick[]) {
    const assets = (list: TradePick[]) => list.map(p => ({ kind: "PICK" as const, id: p.id }));
    const gives = assets(out);
    const receives = assets(incoming);
    packages.push({
      id: JSON.stringify([year, clock, partner, gives, receives]), clock, partner, direction,
      give: out.map(label).join(" + "), receive: incoming.map(label).join(" + "),
      parties: [{ teamId: user, gives, receives }, { teamId: partner, gives: receives, receives: gives }],
    });
  }
  const current = live.find(p => p.rank === clock && p.holderTeamId === user);
  if (current) {
    for (const lower of live) {
      const gap = lower.rank - clock;
      if (lower.holderTeamId === user || gap < 2 || gap > 12) continue;
      const premium = extra(lower.holderTeamId, clock <= 5 || (clock <= 30 && lower.rank > 30) ? 1 : 2);
      if (!premium) continue;
      quote(lower.holderTeamId, "down", [current], [lower, premium]);
      break;
    }
  }
  const next = live.find(p => p.holderTeamId === user && p.rank > clock);
  const second = extra(user, 2);
  const first = extra(user, 1);
  if (next) {
    for (const higher of live.slice().reverse()) {
      const gap = next.rank - higher.rank;
      if (higher.holderTeamId === user || gap < 2 || gap > 12) continue;
      const cost = higher.rank <= 5 || (higher.rank <= 30 && next.rank > 30) ? first : second;
      if (!cost) continue;
      quote(higher.holderTeamId, "up", [next, cost], [higher]);
      break;
    }
  }
  if (!packages.some(p => p.direction === "up") && first && second) {
    const target = live.find(p => p.holderTeamId !== user && p.rank >= 10 && p.rank <= 30);
    if (target) quote(target.holderTeamId, "up", [first, second], [target]);
  }
  if (!packages.some(p => p.direction === "up") && second) {
    const extraSecond = future.find(p => p.holderTeamId === user && p.round === 2 && p.id !== second.id);
    const target = live.find(p => p.holderTeamId !== user && p.rank > 30);
    if (target && extraSecond) quote(target.holderTeamId, "up", [second, extraSecond], [target]);
  }
  return packages;
}
