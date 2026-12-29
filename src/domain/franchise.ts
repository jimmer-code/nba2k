import { hashSeed } from "./rng";
import type { LeaguePlayer } from "./sim/season";

export interface Legend {
  id: string;
  name: string;
  number: number;
  season: number;
  reason: string;
  decision: "pending" | "retired" | "honored";
}

export interface Franchise {
  service: Record<string, number>;
  legends: Legend[];
}

export function nominate(book: Franchise, player: { id: string; name: string }, season: number, reason: string) {
  if (book.legends.some(entry => entry.id === player.id)) return;
  // Imported NBA identities end in their original number. Generated rookies
  // get a stable franchise number that never reuses one already in the rafters.
  const imported = /^nba-.*-(\d{1,2})$/.exec(player.id);
  let number = imported ? Number(imported[1]) : hashSeed(player.id) % 100;
  const taken = new Set(book.legends.map(entry => entry.number));
  if (taken.size >= 100) return;
  while (taken.has(number)) number = (number + 1) % 100;
  book.legends.push({ id: player.id, name: player.name, number, season, reason, decision: "pending" });
}

export function finishFranchiseSeason(book: Franchise, roster: LeaguePlayer[], season: number, title: boolean) {
  const leader = title && roster.slice().sort((a, b) => (b.seasonStats[0]?.pts ?? 0) - (a.seasonStats[0]?.pts ?? 0))[0];
  for (const p of roster) {
    const years = (book.service[p.id] ?? 0) + 1;
    book.service[p.id] = years;
    if (p === leader) nominate(book, p, season, "冠军得分王");
    else if (p.status === "RETIRED" && (years >= 3 || p.yearsPro >= 10)) nominate(book, p, season, "功勋老将退役");
    else if (years >= 5) nominate(book, p, season, "效力满 5 季");
  }
  return book;
}
